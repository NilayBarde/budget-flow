import { supabase } from '../db/supabase.js';
import { cleanMerchantName } from './categorizer.js';
import { scaleSplits, type SplitInput } from './split-scaling.js';
import { createHash } from 'node:crypto';

// Plaid issues a pending authorization and, when it clears, a separate posted
// transaction with a NEW transaction_id and a `pending_transaction_id` pointing
// back at the pending one. Without linking them, the pending row lingers
// (double-counting, e.g. a restaurant charge that posts higher once a tip is
// added) and any user edits made on the pending auth (split, category, notes)
// are lost when the posted row arrives fresh.

interface PendingRow {
  id: string;
  amount: number;
  category_id: string | null;
  notes: string | null;
  merchant_display_name: string | null;
  merchant_name: string;
  is_split: boolean;
  needs_review: boolean;
  split_dismissed: boolean | null;
  splits: (SplitInput & { id: string })[] | null;
  transaction_type?: string | null;
  type_manually_set?: boolean | null;
  type_source?: string | null;
  date?: string | null;
  date_manually_set?: boolean | null;
  is_recurring?: boolean | null;
  possible_duplicate_dismissed?: boolean | null;
  is_venmo_settlement?: boolean | null;
  pre_settlement_type?: string | null;
  venmo_settlement_dismissed?: boolean | null;
  paired_transaction_id?: string | null;
}

/**
 * The id a pending split gets when it is copied onto the posted row. Derived from both ids rather
 * than random, so a sync retried after the copy (which then skips copying) still knows which new
 * split each old one became, and can move its repayments there.
 */
export const postedSplitId = (postedLocalId: string, pendingSplitId: string): string => {
  const hex = createHash('sha256').update(`posted-split:${postedLocalId}:${pendingSplitId}`).digest('hex');
  // Shaped as a version 4 UUID so the uuid column accepts it.
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

// When a posted transaction supersedes a pending one, migrate the user's edits
// from the pending row onto the just-inserted posted row, then delete the
// pending row. Returns true if a pending predecessor was found and reconciled.
export async function reconcilePendingTransaction(
  postedLocalId: string,
  postedAmount: number,
  pendingPlaidTxId: string | null | undefined,
): Promise<boolean> {
  if (!pendingPlaidTxId) return false;

  const { data: pending, error: lookupError } = await supabase
    .from('transactions')
    .select('id, amount, category_id, notes, merchant_display_name, merchant_name, is_split, needs_review, split_dismissed, transaction_type, type_manually_set, type_source, date, date_manually_set, is_recurring, possible_duplicate_dismissed, is_venmo_settlement, pre_settlement_type, venmo_settlement_dismissed, paired_transaction_id, splits:transaction_splits(id, amount, description, is_my_share)')
    .eq('plaid_transaction_id', pendingPlaidTxId)
    .maybeSingle();

  // A failed lookup must not read as "no pending row": the sync would count it a success and move
  // on, leaving the pending row to count twice with none of the user's edits on the posted row.
  if (lookupError) throw lookupError;
  if (!pending) return false;
  const p = pending as unknown as PendingRow;

  // 1) Carry user-intent fields onto the posted row. A retry after a failure further down applies
  // these again, so an edit made to the posted row in that window is replaced by the pending
  // row's. That is accepted: it is one category or note, and the alternative is a pending row that
  // is never reconciled.
  const updates: Record<string, unknown> = {};
  if (p.category_id) {
    updates.category_id = p.category_id;
    updates.needs_review = p.needs_review ?? false; // preserve a user-cleared review state
  }
  if (p.notes && p.notes.trim()) updates.notes = p.notes;
  // "This should stay whole" is a decision about the purchase, not about which row carries it.
  if (p.split_dismissed) updates.split_dismissed = true;
  // Only copy a display name the user actually customized (differs from the
  // auto-cleaned form), so we don't clobber the posted row's own clean name.
  if (p.merchant_display_name && p.merchant_display_name !== cleanMerchantName(p.merchant_name)) {
    updates.merchant_display_name = p.merchant_display_name;
  }
  // A type the user set (or a payback link set) is a decision about the purchase, like its category.
  if (p.type_manually_set) {
    updates.transaction_type = p.transaction_type;
    updates.type_manually_set = true;
    updates.type_source = p.type_source ?? 'user';
  }
  // A date the user moved (a charge counted in another month) stays moved.
  if (p.date_manually_set && p.date) {
    updates.date = p.date;
    updates.date_manually_set = true;
  }
  if (p.is_recurring) updates.is_recurring = true;
  if (p.possible_duplicate_dismissed) updates.possible_duplicate_dismissed = true;
  if (p.venmo_settlement_dismissed) updates.venmo_settlement_dismissed = true;
  // A payment linked as a payback while pending: the posted row takes over the link (its settlement
  // rows move below). A trigger sets type_source to payback when is_venmo_settlement turns on.
  if (p.is_venmo_settlement) {
    updates.is_venmo_settlement = true;
    updates.transaction_type = p.transaction_type;
    updates.pre_settlement_type = p.pre_settlement_type ?? null;
    updates.category_id = null;
  }
  // Every write below throws on failure. The pending row is deleted last, and with it the only copy
  // of the user's splits and tags, so nothing may fail quietly before that point. A thrown error
  // leaves the pending row in place for the sync's retry to finish.
  if (Object.keys(updates).length) {
    const { error } = await supabase.from('transactions').update(updates).eq('id', postedLocalId);
    if (error) throw error;
  }

  // 2) Recreate splits (scaled to the posted total) on the posted row. A sync that was interrupted
  // after this step but before the pending row was deleted is retried, so skip the copy when the
  // posted row already has splits; otherwise the retry would double them.
  const splits = p.splits || [];
  const { count: existingSplitCount, error: countError } = await supabase
    .from('transaction_splits')
    .select('id', { count: 'exact', head: true })
    .eq('parent_transaction_id', postedLocalId);
  // If the count is unknown, do not guess "none": a wrong guess doubles the splits.
  if (countError) throw countError;

  // Repayments recorded against the pending splits (Venmo, Zelle or cash). They point at split ids,
  // and those splits are deleted with the pending row, so they must move to the new splits first or
  // every link on a charge made while it was pending is silently lost when it posts.
  const pendingSplitIds = splits.map(s => s.id);
  let repaidSplitIds = new Set<string>();
  if (pendingSplitIds.length) {
    const { data: settlementRows, error: settlementsError } = await supabase
      .from('transaction_split_settlements')
      .select('split_id')
      .in('split_id', pendingSplitIds);
    if (settlementsError) throw settlementsError;
    repaidSplitIds = new Set(((settlementRows ?? []) as { split_id: string }[]).map(r => r.split_id));
  }

  // Splits on the pending row mean it was split, whatever its flag says; copying on the flag alone
  // would delete those splits, and any repayments on them, with the pending row.
  if (splits.length && !existingSplitCount) {
    // A repaid split was sized by the payment, so it keeps its amount; the rest absorb any tip.
    const scaled = scaleSplits(splits, postedAmount, splits.map(s => repaidSplitIds.has(s.id)));
    const { error: markError } = await supabase.from('transactions').update({ is_split: true }).eq('id', postedLocalId);
    if (markError) throw markError;

    const { error: splitError } = await supabase.from('transaction_splits').insert(
      scaled.map((s, i) => ({
        id: postedSplitId(postedLocalId, splits[i].id),
        parent_transaction_id: postedLocalId,
        amount: s.amount,
        description: s.description,
        is_my_share: s.is_my_share,
        created_at: new Date().toISOString(),
      }))
    );
    if (splitError) throw splitError;
  }

  // Move each repayment, and the record of which own share absorbed a difference, to the matching
  // new split. Runs on a retry too: the new ids are derived, so the mapping is the same. A retry of
  // an attempt made before ids were derived finds random ids instead, so it matches on label and
  // whose share it is. A split with no match keeps its repayments where they are: they go with the
  // pending row, and the sync's cleanup returns the payment to the review list rather than leaving
  // a link that points at no split.
  if (splits.length) {
    const { data: postedRows, error: postedError } = await supabase
      .from('transaction_splits')
      .select('id, description, is_my_share')
      .eq('parent_transaction_id', postedLocalId);
    if (postedError) throw postedError;
    const posted = (postedRows ?? []) as { id: string; description: string; is_my_share: boolean }[];
    const claimed = new Set<string>();
    const targetFor = (pendingSplit: (typeof splits)[number]): string | null => {
      const derived = postedSplitId(postedLocalId, pendingSplit.id);
      const match =
        posted.find((s) => s.id === derived && !claimed.has(s.id)) ??
        posted.find(
          (s) => !claimed.has(s.id) && s.description === pendingSplit.description && s.is_my_share === pendingSplit.is_my_share,
        );
      if (!match) return null;
      claimed.add(match.id);
      return match.id;
    };

    for (const pendingSplit of splits) {
      const newId = targetFor(pendingSplit);
      if (!newId) {
        if (repaidSplitIds.has(pendingSplit.id)) {
          console.warn(`Pending split ${pendingSplit.id} has no match on posted row ${postedLocalId}; its repayments return to review`);
        }
        continue;
      }
      if (repaidSplitIds.has(pendingSplit.id)) {
        const { error } = await supabase
          .from('transaction_split_settlements')
          .update({ split_id: newId })
          .eq('split_id', pendingSplit.id);
        if (error) throw error;
      }
      const { error: myShareError } = await supabase
        .from('transaction_split_settlements')
        .update({ my_share_split_id: newId })
        .eq('my_share_split_id', pendingSplit.id);
      if (myShareError) throw myShareError;
    }
  }

  // 3) Carry tags over.
  const { data: tags, error: tagsError } = await supabase
    .from('transaction_tags')
    .select('tag_id')
    .eq('transaction_id', p.id);
  if (tagsError) throw tagsError;
  if (tags && tags.length) {
    const { error } = await supabase
      .from('transaction_tags')
      .upsert(tags.map(t => ({ transaction_id: postedLocalId, tag_id: t.tag_id })));
    if (error) throw error;
  }

  // 4) Rows that point at the pending row by id would be deleted with it (payback links and the extra
  // income or netted expense rows they added) or lose their link (a transfer partner), so they move
  // to the posted row first. Each move is keyed on the pending id, so a retry repeats it harmlessly.
  if (p.is_venmo_settlement) {
    const { error: linkError } = await supabase
      .from('transaction_split_settlements')
      .update({ venmo_transaction_id: postedLocalId })
      .eq('venmo_transaction_id', p.id);
    if (linkError) throw linkError;
    const { error: extraError } = await supabase
      .from('transactions')
      .update({ settlement_extra_of: postedLocalId })
      .eq('settlement_extra_of', p.id);
    if (extraError) throw extraError;
  }
  if (p.paired_transaction_id) {
    const { error: pairError } = await supabase
      .from('transactions')
      .update({ paired_transaction_id: p.paired_transaction_id })
      .eq('id', postedLocalId);
    if (pairError) throw pairError;
    const { error: backError } = await supabase
      .from('transactions')
      .update({ paired_transaction_id: postedLocalId })
      .eq('id', p.paired_transaction_id)
      .eq('paired_transaction_id', p.id);
    if (backError) throw backError;
  }

  // 5) Remove the superseded pending row (its splits/tags cascade via FK; its repayments moved above).
  const { error: deleteError } = await supabase.from('transactions').delete().eq('id', p.id);
  if (deleteError) throw deleteError;
  return true;
}
