import { supabase } from '../db/supabase.js';
import { fetchAllRows } from '../utils/paginate.js';
import { getCategoryIdForType } from './category-lookup.js';
import { detectTransactionType, isCreditCardAccount, isVenmoAccount } from './transaction-type.js';
import type { PlaidPFC } from './categorizer.js';
import {
  AMOUNT_TOLERANCE,
  SUGGESTION_WINDOW_DAYS,
  VenmoSettlementValidationError,
  parseVenmoSender,
  planSettlementLink,
  rankSettlementSuggestions,
  type LinkAllocation,
  type PlanSplit,
  type RankedSuggestion,
  type SettlementPlan,
} from './venmo-settlement-plan.js';

// Split repayments are recorded by hand only. A wrong automatic link silently moves money out of
// the totals, and the same friends often send several payments days apart for different things,
// so nothing here ever links on its own: it lists what needs review, suggests, and applies exactly
// what the user chose. See venmo-settlement-plan.ts for how a link resizes splits.

export { VenmoSettlementValidationError };

export interface UnsettledSplit {
  splitId: string;
  transactionId: string;
  /** The split's own label ("Matt V", "Other"). */
  splitDescription: string | null;
  date: string;
  remainingAmount: number;
}

const DEFAULT_LOOKBACK_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;
// Keeps the generated `.in(...)` query URL bounded, same as merchant-mappings' ID_BATCH_SIZE.
const ID_BATCH_SIZE = 200;

/** Runs `query` over `ids` in batches and concatenates the rows. */
const selectInBatches = async <T>(
  ids: string[],
  query: (batch: string[]) => PromiseLike<{ data: unknown; error: unknown }>,
): Promise<T[]> => {
  const rows: T[] = [];
  for (let i = 0; i < ids.length; i += ID_BATCH_SIZE) {
    const { data, error } = await query(ids.slice(i, i + ID_BATCH_SIZE));
    if (error) throw error;
    rows.push(...((data ?? []) as T[]));
  }
  return rows;
};

/** The Venmo transaction does not exist. The route maps this to 404. */
export class VenmoTransactionNotFoundError extends Error {
  constructor() {
    super('Venmo transaction not found');
    this.name = 'VenmoTransactionNotFoundError';
  }
}

/** The cash repayment does not exist. The route maps this to 404. */
export class CashSettlementNotFoundError extends Error {
  constructor() {
    super('Cash repayment not found');
    this.name = 'CashSettlementNotFoundError';
  }
}

interface VenmoTransactionRow {
  id: string;
  amount: number;
  date: string;
  is_venmo_settlement: boolean | null;
  merchant_name: string | null;
  original_description: string | null;
  plaid_category: PlaidPFC | null;
  pre_settlement_type: string | null;
}

const VENMO_TRANSACTION_COLUMNS =
  'id, amount, date, is_venmo_settlement, merchant_name, original_description, plaid_category, pre_settlement_type';

const loadVenmoTransaction = async (venmoTransactionId: string): Promise<VenmoTransactionRow> => {
  const { data, error } = await supabase.from('transactions').select(VENMO_TRANSACTION_COLUMNS).eq('id', venmoTransactionId);
  if (error) throw error;
  const txn = (data as VenmoTransactionRow[] | null)?.[0];
  if (!txn) throw new VenmoTransactionNotFoundError();
  return txn;
};

/**
 * The type a payment goes back to when it settles nothing: the type it had before it was linked.
 * A link made before that was recorded falls back to re-detection with isVenmo: true, since those
 * were all Venmo payments; without it, Plaid's TRANSFER_IN PFC would make the reverted payment a
 * `transfer` again instead of falling through to amount sign.
 */
const typeWithoutSettlement = (txn: VenmoTransactionRow) =>
  (txn.pre_settlement_type as ReturnType<typeof detectTransactionType> | null) ??
  detectTransactionType(txn.amount, [txn.merchant_name ?? '', txn.original_description ?? ''], txn.plaid_category, undefined, true);

/**
 * Undo a settlement's type flip for a payment whose settlement rows are already gone. The link
 * cleared the category and what it was before is not recorded, so the row is flagged for review
 * instead of silently staying uncategorized.
 */
const revertSettlementType = async (txn: VenmoTransactionRow): Promise<void> => {
  // Extra paid beyond the bill was only income because the link said so; it goes with the link.
  const { error: deleteError } = await supabase.from('transactions').delete().eq('settlement_extra_of', txn.id);
  if (deleteError) throw deleteError;
  const { error } = await supabase
    .from('transactions')
    .update({ transaction_type: typeWithoutSettlement(txn), pre_settlement_type: null, is_venmo_settlement: false, needs_review: true })
    .eq('id', txn.id);
  if (error) throw error;
};

interface SplitRow {
  id: string;
  parent_transaction_id: string;
  amount: number;
  description: string | null;
  is_my_share: boolean;
}

interface TransactionDateRow {
  id: string;
  date: string;
}

const daysAgo = (days: number): string => new Date(Date.now() - days * DAY_MS).toISOString().slice(0, 10);
const shiftDate = (date: string, days: number): string =>
  new Date(Date.parse(date) + days * DAY_MS).toISOString().slice(0, 10);

/** What earlier repayments (Venmo and cash) already covered, per split. */
const loadSettledAmounts = async (splitIds: string[]): Promise<Map<string, number>> => {
  const rows = await selectInBatches<{ split_id: string; amount: number }>(splitIds, (ids) =>
    supabase.from('transaction_split_settlements').select('split_id, amount').in('split_id', ids),
  );
  const settled = new Map<string, number>();
  for (const row of rows) settled.set(row.split_id, (settled.get(row.split_id) ?? 0) + Number(row.amount));
  return settled;
};

/**
 * Unsettled "others owe me" splits, with their derived remaining amount, newest first. Only
 * splits whose parent transaction is on or after `sinceDate` are returned (default: the last
 * DEFAULT_LOOKBACK_DAYS days; null means all history) — an old split was most likely repaid some
 * other way and should not sit in the pending list forever. Read-only.
 */
export const loadUnsettledSplits = async (
  sinceDate: string | null = daysAgo(DEFAULT_LOOKBACK_DAYS),
): Promise<UnsettledSplit[]> => {
  const allSplits = await fetchAllRows<SplitRow>(
    (from, to) =>
      supabase
        .from('transaction_splits')
        .select('id, parent_transaction_id, amount, description, is_my_share')
        .eq('is_my_share', false)
        .order('id')
        .range(from, to),
    { keyOf: (s) => s.id },
  );
  if (allSplits.length === 0) return [];

  const parentIds = [...new Set(allSplits.map((s) => s.parent_transaction_id))];
  const parentRows = await selectInBatches<TransactionDateRow>(parentIds, (ids) => {
    const query = supabase.from('transactions').select('id, date').in('id', ids);
    return sinceDate ? query.gte('date', sinceDate) : query;
  });
  // A parent outside the window is not returned, which drops its splits.
  const datesByTransactionId = new Map(parentRows.map((t) => [t.id, t.date]));
  const splits = allSplits.filter((s) => datesByTransactionId.has(s.parent_transaction_id));
  if (splits.length === 0) return [];

  const settledBySplitId = await loadSettledAmounts(splits.map((s) => s.id));

  return splits
    .map((s) => ({
      splitId: s.id,
      transactionId: s.parent_transaction_id,
      splitDescription: s.description,
      date: datesByTransactionId.get(s.parent_transaction_id)!,
      remainingAmount: Math.abs(s.amount) - (settledBySplitId.get(s.id) ?? 0),
    }))
    .filter((s) => s.remainingAmount > AMOUNT_TOLERANCE)
    // Newest first; split id breaks ties so the order is stable between calls.
    .sort((a, b) => (a.date !== b.date ? (a.date < b.date ? 1 : -1) : a.splitId < b.splitId ? -1 : 1));
};

interface AccountKinds {
  venmoIds: Set<string>;
  /** Credit card accounts: a friend never pays the user back onto a card, so credits there are refunds. */
  creditIds: Set<string>;
}

const loadAccountKinds = async (): Promise<AccountKinds> => {
  const { data, error } = await supabase.from('accounts').select('id, institution_name, account_name, account_type');
  if (error) throw error;
  const accounts = (data ?? []) as { id: string; institution_name: string | null; account_name: string | null; account_type: string | null }[];
  return {
    venmoIds: new Set(accounts.filter((a) => isVenmoAccount(a.institution_name, a.account_name)).map((a) => a.id)),
    creditIds: new Set(accounts.filter((a) => isCreditCardAccount(a.account_type)).map((a) => a.id)),
  };
};

/** app_settings key holding the senders the user said never pay anything back (JSON array of names). */
export const IGNORED_SENDERS_KEY = 'payback_ignored_senders';

const normalizeSender = (name: string): string => name.trim().replace(/\s+/g, ' ').toLowerCase();

/** Senders whose payments never need matching (an HSA reimbursement, fantasy league payouts), as stored. */
export const loadIgnoredSenders = async (): Promise<string[]> => {
  const { data, error } = await supabase.from('app_settings').select('value').eq('key', IGNORED_SENDERS_KEY);
  if (error) throw error;
  const raw = (data as { value: string }[] | null)?.[0]?.value;
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((n): n is string => typeof n === 'string') : [];
  } catch {
    // A hand-edited value that is not JSON ignores nobody rather than breaking the inbox.
    return [];
  }
};

/** Adds or removes a sender from the ignore list. Names compare without case or extra spaces. */
export const setSenderIgnored = async (sender: string, ignored: boolean): Promise<string[]> => {
  const name = sender.trim().replace(/\s+/g, ' ');
  if (!name) throw new VenmoSettlementValidationError('A sender name is required');
  const current = await loadIgnoredSenders();
  const others = current.filter((n) => normalizeSender(n) !== normalizeSender(name));
  const next = ignored ? [...others, name] : others;
  const { error } = await supabase
    .from('app_settings')
    .upsert({ key: IGNORED_SENDERS_KEY, value: JSON.stringify(next) }, { onConflict: 'key' });
  if (error) throw error;
  return next;
};

/**
 * A Venmo transaction flagged as a settlement whose settlement rows are all gone. That happens when
 * the split it settled is deleted ("Remove All Splits", or pending reconciliation recreating a
 * pending row's splits under new ids) — the rows cascade away with the split. Left alone, the
 * payment would stay a transfer settling nothing. Each orphan gets its own type back.
 */
const healOrphanedSettlements = async (): Promise<void> => {
  const flagged = await fetchAllRows<VenmoTransactionRow>(
    (from, to) =>
      supabase
        .from('transactions')
        .select(VENMO_TRANSACTION_COLUMNS)
        .eq('is_venmo_settlement', true)
        .order('id')
        .range(from, to),
    { keyOf: (t) => t.id },
  );
  if (flagged.length === 0) return;

  const linkedRows = await selectInBatches<{ venmo_transaction_id: string }>(
    flagged.map((t) => t.id),
    (ids) => supabase.from('transaction_split_settlements').select('venmo_transaction_id').in('venmo_transaction_id', ids),
  );
  const linkedIds = new Set(linkedRows.map((r) => r.venmo_transaction_id));
  const orphans = flagged.filter((t) => !linkedIds.has(t.id));
  for (const orphan of orphans) await revertSettlementType(orphan);
};

/**
 * The call the sync pipeline makes once a sync's transactions are saved. It never links anything:
 * it only resets payments whose splits were deleted. A failure here must never fail the sync.
 */
export const healVenmoSettlementsAfterSync = async (): Promise<void> => {
  try {
    await healOrphanedSettlements();
  } catch (error) {
    console.error('Venmo settlement cleanup failed:', error instanceof Error ? error.message : error);
  }
};

export interface UnreviewedVenmoPayment {
  id: string;
  date: string;
  /** Plaid sign: negative = money in. */
  amount: number;
  merchantName: string;
  sender: string | null;
}

interface IncomingPaymentRow {
  id: string;
  account_id: string;
  date: string;
  amount: number;
  merchant_name: string;
  transaction_type: string | null;
  plaid_category: PlaidPFC | null;
}

/**
 * Whether an incoming transaction looks like a person paying the user back: anything in a Venmo
 * account, or a payment Plaid calls TRANSFER_IN (a Zelle into a bank account carries no other
 * sign; "MARISSA PARAGANO" is all Plaid gives). Never on a credit card: money arriving there is a
 * refund or a card credit (the Amex Resy credit carries TRANSFER_IN), not a friend paying back.
 */
const looksLikePersonToPerson = (row: IncomingPaymentRow, kinds: AccountKinds): boolean =>
  !kinds.creditIds.has(row.account_id) &&
  (kinds.venmoIds.has(row.account_id) || row.plaid_category?.primary === 'TRANSFER_IN');

/**
 * Incoming payments that might repay a split and that the user has not dealt with, plus the open
 * splits they were checked against (so a caller ranking guesses does not load them again). See
 * loadUnreviewedVenmoPayments for what counts. Every query runs at once: none depends on another.
 */
const loadUnreviewedWithSplits = async (
  sinceDate: string,
): Promise<{ payments: UnreviewedVenmoPayment[]; unsettled: UnsettledSplit[] }> => {
  const [kinds, ignored, unsettled, rows] = await Promise.all([
    loadAccountKinds(),
    loadIgnoredSenders(),
    loadUnsettledSplits(shiftDate(sinceDate, -SUGGESTION_WINDOW_DAYS)),
    fetchAllRows<IncomingPaymentRow>(
      (from, to) =>
        supabase
          .from('transactions')
          .select('id, account_id, date, amount, merchant_name, transaction_type, plaid_category')
          .lt('amount', 0)
          .in('transaction_type', ['return', 'income'])
          .eq('is_venmo_settlement', false)
          .eq('venmo_settlement_dismissed', false)
          // An income row a link made from money beyond the bill is part of that link, not a payment.
          .is('settlement_extra_of', null)
          .gte('date', sinceDate)
          // id breaks date ties so pages never skip or repeat a row
          .order('date', { ascending: false })
          .order('id')
          .range(from, to),
      { keyOf: (t) => t.id },
    ),
  ]);
  if (unsettled.length === 0) return { payments: [], unsettled };

  const ignoredNames = new Set(ignored.map(normalizeSender));
  const splitDays = unsettled.map((s) => Date.parse(s.date));
  const payments = rows
    .filter((p) => looksLikePersonToPerson(p, kinds))
    .map((p) => ({
      id: p.id,
      date: p.date,
      amount: Number(p.amount),
      merchantName: p.merchant_name,
      sender: parseVenmoSender(p.merchant_name),
    }))
    .filter((p) => !ignoredNames.has(normalizeSender(p.sender ?? p.merchantName)))
    .filter((p) => splitDays.some((d) => Math.abs(d - Date.parse(p.date)) <= SUGGESTION_WINDOW_DAYS * DAY_MS));
  return { payments, unsettled };
};

/**
 * Incoming payments that might repay a split and that the user has not dealt with: person to
 * person (see above), still counted as a return or income (a `transfer` such as a bank top-up
 * never lowers spending, so it cannot double count), not linked, not dismissed as "not a
 * repayment", not from a sender the user always ignores, and with an unsettled split within the
 * suggestion window. Each one still lowers spending until reviewed, so this list is how nothing
 * slips through unnoticed. Computed on read; nothing is flagged in the data.
 */
export const loadUnreviewedVenmoPayments = async (
  sinceDate: string = daysAgo(DEFAULT_LOOKBACK_DAYS),
): Promise<UnreviewedVenmoPayment[]> => (await loadUnreviewedWithSplits(sinceDate)).payments;

export interface SettlementSuggestion {
  splitId: string;
  transactionId: string;
  /** The purchase's merchant_display_name/merchant_name. */
  purchaseDescription: string;
  splitDescription: string | null;
  date: string;
  remainingAmount: number;
  /** The user's own share of the purchase, or null when it has no "Your portion" split. */
  myShareAmount: number | null;
  namesSender: boolean;
  exactAmount: boolean;
  withinWindow: boolean;
}

/** Every unsettled split this payment could repay, best guess first. Read-only. */
export const getSettlementSuggestions = async (venmoTransactionId: string): Promise<SettlementSuggestion[]> => {
  const txn = await loadVenmoTransaction(venmoTransactionId);
  if (txn.is_venmo_settlement) throw new VenmoSettlementValidationError('This payment is already linked; unlink it first');
  if (txn.amount >= 0) throw new VenmoSettlementValidationError('Only an incoming Venmo payment can settle a split');

  const unsettled = await loadUnsettledSplits(shiftDate(txn.date, -DEFAULT_LOOKBACK_DAYS));
  if (unsettled.length === 0) return [];

  const parentIds = [...new Set(unsettled.map((s) => s.transactionId))];
  const [parents, myShares] = await Promise.all([
    selectInBatches<{ id: string; merchant_display_name: string | null; merchant_name: string }>(parentIds, (ids) =>
      supabase.from('transactions').select('id, merchant_display_name, merchant_name').in('id', ids),
    ),
    selectInBatches<{ parent_transaction_id: string; amount: number }>(parentIds, (ids) =>
      supabase.from('transaction_splits').select('parent_transaction_id, amount').eq('is_my_share', true).in('parent_transaction_id', ids),
    ),
  ]);
  const descriptionById = new Map(parents.map((p) => [p.id, p.merchant_display_name || p.merchant_name]));
  const myShareCount = new Map<string, number>();
  const myShareById = new Map<string, number>();
  for (const share of myShares) {
    myShareCount.set(share.parent_transaction_id, (myShareCount.get(share.parent_transaction_id) ?? 0) + 1);
    myShareById.set(share.parent_transaction_id, Math.abs(Number(share.amount)));
  }

  return rankSettlementSuggestions({ amount: txn.amount, date: txn.date, merchantName: txn.merchant_name }, unsettled).map(
    ({ split, namesSender, exactAmount, withinWindow }) => ({
      splitId: split.splitId,
      transactionId: split.transactionId,
      purchaseDescription: descriptionById.get(split.transactionId) ?? '',
      splitDescription: split.splitDescription,
      date: split.date,
      remainingAmount: split.remainingAmount,
      // Only one own-share split can absorb a difference; with several, linking a different amount is refused.
      myShareAmount: myShareCount.get(split.transactionId) === 1 ? myShareById.get(split.transactionId)! : null,
      namesSender,
      exactAmount,
      withinWindow,
    }),
  );
};

/**
 * Loads what planSettlementLink needs for the chosen splits: each one, every split on the same
 * purchases (to find the user's own share), and what earlier repayments already covered.
 */
const loadPlanSplits = async (splitIds: string[]): Promise<PlanSplit[]> => {
  const chosen = await selectInBatches<SplitRow>(splitIds, (ids) =>
    supabase.from('transaction_splits').select('id, parent_transaction_id, amount, description, is_my_share').in('id', ids),
  );
  if (chosen.length !== new Set(splitIds).size) throw new VenmoSettlementValidationError('One or more splits not found');

  const parentIds = [...new Set(chosen.map((s) => s.parent_transaction_id))];
  const siblings = await selectInBatches<SplitRow>(parentIds, (ids) =>
    supabase.from('transaction_splits').select('id, parent_transaction_id, amount, description, is_my_share').in('parent_transaction_id', ids),
  );
  const byId = new Map([...siblings, ...chosen].map((s) => [s.id, s]));
  const settled = await loadSettledAmounts([...byId.keys()]);

  return [...byId.values()].map((s) => ({
    id: s.id,
    parentTransactionId: s.parent_transaction_id,
    amount: Number(s.amount),
    isMyShare: s.is_my_share,
    settledAmount: settled.get(s.id) ?? 0,
  }));
};

/** What the user owed the payer and netted out of the payment, and the category it was spent on. */
export interface OwedToPayer {
  amount: number;
  categoryId: string | null;
}

const assertCategoryExists = async (categoryId: string | null): Promise<void> => {
  if (!categoryId) return;
  const { data, error } = await supabase.from('categories').select('id').eq('id', categoryId);
  if (error) throw error;
  if (!(data as unknown[] | null)?.length) throw new VenmoSettlementValidationError('That category does not exist');
};

const recordSettlement = async (
  venmoTransactionId: string | null,
  plan: SettlementPlan,
  owedCategoryId: string | null = null,
): Promise<void> => {
  const { error } = await supabase.rpc('record_split_settlement', {
    p_venmo_transaction_id: venmoTransactionId,
    p_settlements: plan.settlements,
    p_extra_income: plan.extraIncome,
    p_income_category_id: plan.extraIncome > 0 ? await getCategoryIdForType('income') : null,
    p_owed_amount: plan.owedToPayer,
    p_owed_category_id: plan.owedToPayer > 0 ? owedCategoryId : null,
  });
  if (error) throw error;
};

/**
 * Plans a link without writing anything, so the dialog can show exactly which splits change
 * before the user confirms.
 */
export const previewVenmoSettlement = async (
  venmoTransactionId: string,
  allocations: LinkAllocation[],
  owed?: OwedToPayer,
): Promise<SettlementPlan> => {
  const txn = await loadVenmoTransaction(venmoTransactionId);
  if (txn.is_venmo_settlement) throw new VenmoSettlementValidationError('This payment is already linked; unlink it first');
  if (owed && owed.amount > 0) await assertCategoryExists(owed.categoryId);
  // Money beyond the whole purchase becomes income in the payment's account, and what the user owed
  // the payer becomes an expense there (see planSettlementLink).
  return planSettlementLink(txn.amount, allocations, await loadPlanSplits(allocations.map((a) => a.splitId)), {
    allowExtraIncome: true,
    owedToPayer: owed?.amount ?? 0,
  });
};

/**
 * Links one incoming Venmo payment to the splits the user chose. Each split closes at what the
 * payment gave it (unless they still owe the rest), the user's own share absorbs any difference,
 * and the payment becomes a transfer so it no longer counts as a return. Anything paid beyond the
 * whole purchase becomes a separate income row. All in one database transaction.
 */
export const linkVenmoSettlement = async (
  venmoTransactionId: string,
  allocations: LinkAllocation[],
  owed?: OwedToPayer,
): Promise<SettlementPlan> => {
  const plan = await previewVenmoSettlement(venmoTransactionId, allocations, owed);
  await recordSettlement(venmoTransactionId, plan, owed?.categoryId ?? null);
  return plan;
};

/** Plans a cash repayment on one split without writing anything. */
export const previewCashSettlement = async (allocation: LinkAllocation): Promise<SettlementPlan> =>
  planSettlementLink(-Math.abs(allocation.amount), [allocation], await loadPlanSplits([allocation.splitId]));

/**
 * Records money someone handed over in cash for their split. Cash never shows up in a synced
 * account, so this is the only record of it. Works exactly like a Venmo link otherwise.
 */
export const recordCashSettlement = async (allocation: LinkAllocation): Promise<SettlementPlan> => {
  const plan = await previewCashSettlement(allocation);
  await recordSettlement(null, plan);
  return plan;
};

/** Removes a cash repayment and puts back any split it resized. */
export const removeCashSettlement = async (settlementId: string): Promise<void> => {
  const { data, error } = await supabase
    .from('transaction_split_settlements')
    .select('id')
    .eq('id', settlementId)
    .is('venmo_transaction_id', null);
  if (error) throw error;
  if (!(data as unknown[] | null)?.length) throw new CashSettlementNotFoundError();

  const { error: rpcError } = await supabase.rpc('remove_cash_settlement', { p_settlement_id: settlementId });
  if (rpcError) throw rpcError;
};

/**
 * Reverts a link: puts back every split it resized, deletes its settlement rows, and re-detects
 * the payment's type as if it had never been linked. Refuses a transaction that is not a
 * settlement, so it can never overwrite the type of an unrelated or hand-typed transaction.
 */
export const unlinkVenmoSettlement = async (venmoTransactionId: string): Promise<void> => {
  const txn = await loadVenmoTransaction(venmoTransactionId);
  if (!txn.is_venmo_settlement) {
    throw new VenmoSettlementValidationError('This transaction is not linked to a split settlement');
  }
  const { error } = await supabase.rpc('unlink_venmo_settlement', {
    p_venmo_transaction_id: venmoTransactionId,
    p_reverted_type: typeWithoutSettlement(txn),
  });
  if (error) throw error;
};

/** Marks an incoming Venmo payment as not a repayment for any split, or undoes that. */
export const setVenmoPaymentDismissed = async (venmoTransactionId: string, dismissed: boolean): Promise<void> => {
  const txn = await loadVenmoTransaction(venmoTransactionId);
  if (dismissed && txn.is_venmo_settlement) {
    throw new VenmoSettlementValidationError('This payment is linked to a split; unlink it first');
  }
  const { error } = await supabase.from('transactions').update({ venmo_settlement_dismissed: dismissed }).eq('id', venmoTransactionId);
  if (error) throw error;
};

export interface SplitRepayment {
  settlementId: string;
  splitId: string;
  amount: number;
  /** null for cash. */
  venmoTransactionId: string | null;
  /** The Venmo payment's name, or null for cash. */
  description: string | null;
  date: string | null;
}

/** Every repayment recorded against a purchase's splits, Venmo and cash. Read-only. */
export const loadRepaymentsForTransaction = async (transactionId: string): Promise<SplitRepayment[]> => {
  const { data: splitRows, error: splitsError } = await supabase
    .from('transaction_splits')
    .select('id')
    .eq('parent_transaction_id', transactionId);
  if (splitsError) throw splitsError;
  const splitIds = ((splitRows ?? []) as { id: string }[]).map((s) => s.id);
  if (splitIds.length === 0) return [];

  const rows = await selectInBatches<{ id: string; split_id: string; amount: number; venmo_transaction_id: string | null; created_at: string }>(
    splitIds,
    (ids) =>
      supabase
        .from('transaction_split_settlements')
        .select('id, split_id, amount, venmo_transaction_id, created_at')
        .in('split_id', ids),
  );
  const venmoIds = [...new Set(rows.map((r) => r.venmo_transaction_id).filter((id): id is string => Boolean(id)))];
  const payments = await selectInBatches<{ id: string; date: string; merchant_name: string }>(venmoIds, (ids) =>
    supabase.from('transactions').select('id, date, merchant_name').in('id', ids),
  );
  const paymentById = new Map(payments.map((p) => [p.id, p]));

  return rows.map((r) => {
    const payment = r.venmo_transaction_id ? paymentById.get(r.venmo_transaction_id) : undefined;
    return {
      settlementId: r.id,
      splitId: r.split_id,
      amount: Number(r.amount),
      venmoTransactionId: r.venmo_transaction_id,
      description: payment?.merchant_name ?? null,
      date: payment?.date ?? r.created_at.slice(0, 10),
    };
  });
};

/**
 * For each linked payment, the purchases it repays (display names, oldest first), so the
 * transaction list can say "Repays Con Edison" instead of a bare "Transfer". Read-only.
 */
export const loadRepaidPurchases = async (paymentIds: string[]): Promise<Map<string, string[]>> => {
  const result = new Map<string, string[]>();
  if (paymentIds.length === 0) return result;

  const rows = await selectInBatches<{ venmo_transaction_id: string; split_id: string }>(paymentIds, (ids) =>
    supabase.from('transaction_split_settlements').select('venmo_transaction_id, split_id').in('venmo_transaction_id', ids),
  );
  if (rows.length === 0) return result;

  const splits = await selectInBatches<{ id: string; parent_transaction_id: string }>(
    [...new Set(rows.map((r) => r.split_id))],
    (ids) => supabase.from('transaction_splits').select('id, parent_transaction_id').in('id', ids),
  );
  const parentBySplit = new Map(splits.map((s) => [s.id, s.parent_transaction_id]));
  const parents = await selectInBatches<{ id: string; date: string; merchant_name: string; merchant_display_name: string | null }>(
    [...new Set(splits.map((s) => s.parent_transaction_id))],
    (ids) => supabase.from('transactions').select('id, date, merchant_name, merchant_display_name').in('id', ids),
  );
  const parentById = new Map(parents.map((p) => [p.id, p]));

  for (const paymentId of paymentIds) {
    const purchaseIds = [
      ...new Set(rows.filter((r) => r.venmo_transaction_id === paymentId).map((r) => parentBySplit.get(r.split_id)).filter(Boolean)),
    ] as string[];
    const purchases = purchaseIds
      .map((id) => parentById.get(id))
      .filter((p): p is NonNullable<typeof p> => Boolean(p))
      .sort((a, b) => a.date.localeCompare(b.date));
    if (purchases.length) result.set(paymentId, purchases.map((p) => p.merchant_display_name || p.merchant_name));
  }
  return result;
};

export interface PaybackGuess {
  splitId: string;
  transactionId: string;
  purchaseDescription: string;
  splitDescription: string | null;
  remainingAmount: number;
  /**
   * True only when the split is labelled with the sender's name, owes exactly the payment, and is
   * the only split that does both: then the inbox offers a one-tap Confirm. Anything less is a
   * guess the user opens to check.
   */
  confident: boolean;
}

export interface PaybackToMatch extends UnreviewedVenmoPayment {
  guess: PaybackGuess | null;
}

/**
 * The "Payments to match" list: every unreviewed payback with its best guess. Loads the open splits
 * once and ranks them per payment, rather than one round of queries per payment. Read-only.
 */
export const loadPaybacksToMatch = async (): Promise<PaybackToMatch[]> => {
  // The splits the payments were checked against reach SUGGESTION_WINDOW_DAYS before the earliest
  // one, and a guess is only ever made within that window, so they are all ranking needs.
  const { payments, unsettled } = await loadUnreviewedWithSplits(daysAgo(DEFAULT_LOOKBACK_DAYS));
  if (payments.length === 0) return [];

  const parentIds = [...new Set(unsettled.map((s) => s.transactionId))];
  const parents = await selectInBatches<{ id: string; merchant_display_name: string | null; merchant_name: string }>(parentIds, (ids) =>
    supabase.from('transactions').select('id, merchant_display_name, merchant_name').in('id', ids),
  );
  const nameById = new Map(parents.map((p) => [p.id, p.merchant_display_name || p.merchant_name]));

  return payments.map((payment) => {
    const ranked: RankedSuggestion<UnsettledSplit>[] = rankSettlementSuggestions(
      { amount: payment.amount, date: payment.date, merchantName: payment.merchantName },
      unsettled,
    );
    const top = ranked[0];
    // Only guess a split close in time that the sender's name or amount points to.
    if (!top || !top.withinWindow || (!top.namesSender && !top.exactAmount)) return { ...payment, guess: null };
    const exactNamed = ranked.filter((r) => r.namesSender && r.exactAmount);
    return {
      ...payment,
      guess: {
        splitId: top.split.splitId,
        transactionId: top.split.transactionId,
        purchaseDescription: nameById.get(top.split.transactionId) ?? '',
        splitDescription: top.split.splitDescription,
        remainingAmount: top.split.remainingAmount,
        confident: exactNamed.length === 1 && exactNamed[0] === top,
      },
    };
  });
};
