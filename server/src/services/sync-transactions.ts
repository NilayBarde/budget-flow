import { randomUUID } from 'node:crypto';
import { supabase } from '../db/supabase.js';
import { categorizeForSpending, cleanMerchantName, type PlaidPFC } from './categorizer.js';
import { detectTransactionTypeWithSource, type TransactionType } from './transaction-type.js';
import { loadManuallyTypedIds, loadMerchantMappings, resolveTransactionTypeWithSource, type MerchantMapping } from './merchant-mappings.js';
import { reconcilePendingTransaction } from './pending-reconciliation.js';
import { reconcileCardPaymentsAfterSync } from './card-payment-reconciliation.js';
import { healVenmoSettlementsAfterSync } from './venmo-settlement-reconciliation.js';
import { redactError } from './plaid-errors.js';
import type { SyncResult } from './plaid.js';
import { adoptionKey, pickAdoptableTransaction, type AdoptionCandidate } from './relink.js';

// Every way a Plaid sync reaches the database (manual sync, webhook, first link) goes through
// here, so a transaction is typed, categorized and saved the same way whichever path delivered it.

export type PlaidTransaction = SyncResult['added'][number];

// PostgREST error codes this file reacts to.
const NO_ROWS_ERROR = 'PGRST116'; // .single() found nothing, which is how "not stored yet" shows up
const UNIQUE_VIOLATION = '23505'; // the row already exists (plaid_transaction_id is unique)

interface NewRowContext {
  accountId: string;
  accountType?: string | null;
  isVenmo?: boolean;
  mapping: MerchantMapping | undefined;
  categoryMap: Map<string, string>;
}

/**
 * The row to insert for a transaction we have not seen before.
 *
 * Category priority for expenses and returns: the user's merchant rule, then Plaid's category.
 * Income and investments get the matching built in category, and a transfer gets none.
 */
export const buildNewTransactionRow = (tx: PlaidTransaction, { accountId, accountType, isVenmo, mapping, categoryMap }: NewRowContext) => {
  const plaidPFC = tx.personal_finance_category as PlaidPFC | undefined;
  const texts = [tx.merchant_name || '', tx.name || '', tx.original_description || ''];
  const { type: transactionType, source: typeSource } = resolveTransactionTypeWithSource(
    detectTransactionTypeWithSource(tx.amount, texts, plaidPFC, accountType, isVenmo),
    mapping,
    tx.amount,
  );

  let categoryId: string | null = null;
  let needsReview = false;

  if (transactionType === 'expense' || transactionType === 'return') {
    if (mapping?.default_category_id) {
      categoryId = mapping.default_category_id;
    } else {
      ({ categoryId, needsReview } = categorizeForSpending(
        tx.merchant_name || tx.name,
        tx.original_description || tx.name,
        plaidPFC,
        categoryMap,
      ));
    }
  } else if (transactionType === 'income') {
    categoryId = categoryMap.get('Income') || null;
  } else if (transactionType === 'investment') {
    categoryId = categoryMap.get('Investment') || null;
  }

  return {
    account_id: accountId,
    plaid_transaction_id: tx.transaction_id,
    amount: tx.amount,
    date: tx.date,
    merchant_name: tx.merchant_name || tx.name,
    original_description: tx.original_description || tx.name,
    merchant_display_name: mapping?.display_name || cleanMerchantName(tx.merchant_name || tx.name),
    category_id: categoryId,
    transaction_type: transactionType as TransactionType,
    type_source: typeSource,
    type_manually_set: Boolean(mapping?.default_transaction_type),
    is_split: false,
    is_recurring: false,
    needs_review: needsReview,
    pending: tx.pending,
    plaid_category: plaidPFC || null,
  };
};

interface UpdateContext {
  accountId: string;
  accountType?: string | null;
  isVenmo?: boolean;
  mapping: MerchantMapping | undefined;
  /** True when the user set this row's type by hand, or it is a matched Venmo settlement, so it must not be re-detected. */
  typeLocked: boolean;
  categoryMap: ReadonlyMap<string, string>;
  /**
   * The stored row. It shows whether the user customized the display name, and whether they changed the
   * category: any field left out is treated as unknown and left alone.
   */
  existing: {
    merchant_name: string;
    merchant_display_name: string | null;
    transaction_type?: string | null;
    original_description?: string | null;
    category_id?: string | null;
    plaid_category?: PlaidPFC | null;
    date_manually_set?: boolean | null;
  } | null;
}

/**
 * The fields to refresh on a transaction Plaid reports as modified. It keeps what the user set:
 * a hand typed type is never overwritten, and a customized display name is left alone.
 */
export const buildTransactionUpdate = (tx: PlaidTransaction, { accountId, accountType, isVenmo, mapping, typeLocked, categoryMap, existing }: UpdateContext) => {
  const plaidPFC = tx.personal_finance_category as PlaidPFC | undefined;
  const texts = [tx.merchant_name || '', tx.name || '', tx.original_description || ''];
  const merchantName = tx.merchant_name || tx.name;

  const update: Record<string, unknown> = {
    account_id: accountId,
    amount: tx.amount,
    merchant_name: merchantName,
    original_description: tx.original_description || tx.name,
    pending: tx.pending,
  };

  // A date the user moved by hand (a charge counted in another month) stays where they put it.
  if (!existing?.date_manually_set) update.date = tx.date;

  if (!typeLocked) {
    const resolved = resolveTransactionTypeWithSource(
      detectTransactionTypeWithSource(tx.amount, texts, plaidPFC, accountType, isVenmo),
      mapping,
      tx.amount,
    );
    update.transaction_type = resolved.type;
    update.type_source = resolved.source;
  }

  // merchant_display_name is user editable and wins in the UI, so only refresh it while it still
  // equals the auto cleaned form of the stored merchant name (that is, untouched).
  const userCustomizedDisplayName =
    !!existing?.merchant_display_name && existing.merchant_display_name !== cleanMerchantName(existing.merchant_name);
  if (!userCustomizedDisplayName) {
    update.merchant_display_name = mapping?.display_name || cleanMerchantName(merchantName);
  }

  // Plaid sometimes improves a transaction's category after the fact. Keep the newer data on the row, and
  // move the category with it unless the user has already decided it.
  if (plaidPFC) {
    update.plaid_category = plaidPFC;

    const effectiveType = (update.transaction_type as string | undefined) ?? existing?.transaction_type;
    const isSpending = effectiveType === 'expense' || effectiveType === 'return';
    const hasStoredCategoryData = existing && existing.category_id !== undefined && existing.plaid_category !== undefined;
    if (hasStoredCategoryData && isSpending && !mapping?.default_category_id) {
      // The category is untouched when it is still what Plaid's previous data gave. That is the only record
      // of whether the user changed it, and it has two blind spots, both on purpose:
      //   - a user pick that happens to equal what Plaid's old data gave looks untouched, so a later Plaid
      //     change overwrites it (a merchant rule, which does protect it, is checked above);
      //   - a row whose category came from anywhere else (an older version of the map, the backfill, a
      //     pending row carried over, an income row that is now spending) does not match and is left alone.
      // So it leans toward leaving the category as it is.
      const before = categorizeForSpending(existing.merchant_name, existing.original_description, existing.plaid_category, categoryMap);
      if (existing.category_id === before.categoryId) {
        const after = categorizeForSpending(merchantName, tx.original_description || tx.name, plaidPFC, categoryMap);
        // A blank row the user already dismissed, that Plaid still cannot place, stays dismissed.
        if (after.categoryId !== null || existing.category_id !== null) {
          update.category_id = after.categoryId;
          update.needs_review = after.needsReview;
        }
      }
    }
  }

  return update;
};

/**
 * A successful sync proves the item is authenticated and healthy. The Plaid cursor belongs to the
 * item, so it is saved on every account under it to keep them in step. The history flag only ever
 * flips on, never back off.
 */
const recordSuccessfulSync = async (plaidItemId: string, nextCursor: string, historicalComplete: boolean) => {
  const { error } = await supabase
    .from('accounts')
    .update({
      plaid_cursor: nextCursor,
      last_synced_at: new Date().toISOString(),
      needs_reauth: false,
      reauth_detected_at: null,
      last_sync_error: null,
      last_sync_error_at: null,
    })
    .eq('plaid_item_id', plaidItemId);
  if (error) throw error;

  if (historicalComplete) {
    // The whole history has arrived, so a re-linked account has nothing left to adopt.
    const { error: historyError } = await supabase
      .from('accounts')
      .update({ historical_sync_complete: true, relinked_at: null })
      .eq('plaid_item_id', plaidItemId);
    if (historyError) throw historyError;
  }
};

const PAGE_SIZE = 1000;

/**
 * The stored rows a re-linked Item's transactions may already be, grouped by account, date and
 * amount. Only rows stored before the re-link count, so rows the new Item has just inserted never
 * adopt each other. Accounts stay in this state (relinked_at is set) until Plaid has delivered the
 * whole history, however many syncs that takes. Loaded once per sync, not once per transaction.
 */
const loadAdoptionCandidates = async (
  plaidItemId: string,
  deliveredIds: ReadonlySet<string>,
): Promise<Map<string, AdoptionCandidate[]>> => {
  const index = new Map<string, AdoptionCandidate[]>();
  const { data: relinked, error } = await supabase
    .from('accounts')
    .select('id, relinked_at')
    .eq('plaid_item_id', plaidItemId)
    .not('relinked_at', 'is', null);
  if (error) throw error;

  for (const account of relinked ?? []) {
    for (let from = 0; ; from += PAGE_SIZE) {
      const { data: rows, error: rowsError } = await supabase
        .from('transactions')
        .select('id, date, amount, plaid_transaction_id, original_description')
        .eq('account_id', account.id)
        .lt('created_at', account.relinked_at)
        .range(from, from + PAGE_SIZE - 1);
      if (rowsError) throw rowsError;
      for (const row of rows ?? []) {
        // Plaid kept this row's id and is sending it in this batch, so it is matched by id. Offering it
        // here would let a look-alike (six identical $3 fares on one day) take it and shuffle the ids.
        if (row.plaid_transaction_id && deliveredIds.has(row.plaid_transaction_id)) continue;
        const key = adoptionKey(account.id, row.date, row.amount);
        index.set(key, [...(index.get(key) ?? []), row]);
      }
      if (!rows || rows.length < PAGE_SIZE) break;
    }
  }
  return index;
};

export interface SyncCounts {
  added: number;
  modified: number;
  removed: number;
  /** Already stored, but filed under the wrong account and moved. */
  reattributed: number;
  /** New posted rows that replaced a pending one. */
  reconciled: number;
  /** Transactions whose Plaid account could not be matched to one of ours. */
  skipped: number;
  /** Stored rows from a re-linked bank's old Item that took on the new Item's transaction id. */
  adopted: number;
}

interface ApplySyncOptions {
  plaidItemId: string;
  syncResult: SyncResult;
  /** Maps a Plaid account id to our account row id. Returning undefined skips the transaction. */
  resolveAccountId: (plaidAccountId: string) => string | undefined;
  accountTypeById: Map<string, string | null | undefined>;
  /** Local account ids whose institution/account name says Venmo (see `isVenmoAccount`). */
  venmoAccountIds?: ReadonlySet<string>;
  /** True once Plaid says the whole history has been delivered. */
  historicalComplete?: boolean;
  /** How far back to pair card payments after the sync. null scans all history (a first link). */
  reconcileSinceDate?: string | null;
}

/**
 * Save everything a Plaid sync returned, then record that the sync succeeded. One failed row does
 * not stop the rest of the batch from saving, but it does stop the cursor from advancing: the
 * function throws before recording success, so the next sync retries from the old cursor (rows
 * already stored are skipped). Without that, a failed insert would be skipped past for good.
 */
export const applySyncResult = async ({
  plaidItemId,
  syncResult,
  resolveAccountId,
  accountTypeById,
  venmoAccountIds = new Set(),
  historicalComplete = false,
  reconcileSinceDate,
}: ApplySyncOptions): Promise<SyncCounts> => {
  const { data: categories } = await supabase.from('categories').select('id, name');
  const categoryMap = new Map<string, string>((categories ?? []).map(c => [c.name, c.id]));
  const mappings = await loadMerchantMappings();

  const counts: SyncCounts = { added: 0, modified: 0, removed: 0, reattributed: 0, reconciled: 0, skipped: 0, adopted: 0 };
  const deliveredIds = new Set([...syncResult.added, ...syncResult.modified].map(tx => tx.transaction_id));
  const adoptionCandidates = syncResult.added.length > 0
    ? await loadAdoptionCandidates(plaidItemId, deliveredIds)
    : new Map<string, AdoptionCandidate[]>();
  const adoptedRowIds = new Set<string>();
  let failures = 0;
  // Names the transaction and logs only the error code and message, never the row, so a row that
  // keeps failing can be found without writing financial data to the log.
  const fail = (what: string, transactionId: string, error: unknown) => {
    failures++;
    console.error(`Sync could not ${what} (${transactionId}):`, redactError(error));
  };

  for (const tx of syncResult.added) {
    const accountId = resolveAccountId(tx.account_id);
    if (!accountId) {
      counts.skipped++;
      console.warn(`No matching account for transaction with Plaid account_id: ${tx.account_id}`);
      continue;
    }

    const { data: existing, error: lookupError } = await supabase
      .from('transactions')
      .select('id, account_id')
      .eq('plaid_transaction_id', tx.transaction_id)
      .single();

    // .single() reports "no rows" as an error, which is the normal case for a new transaction.
    // Any other error means we could not tell whether the row exists, so inserting could duplicate it.
    if (lookupError && lookupError.code !== NO_ROWS_ERROR) {
      fail('look up a stored transaction', tx.transaction_id, lookupError);
      continue;
    }

    if (existing) {
      // Already stored. If a prior sync filed it under the wrong card, move it, which keeps every
      // user edit (splits, category, notes, display name).
      if (existing.account_id !== accountId) {
        const { error } = await supabase.from('transactions').update({ account_id: accountId }).eq('id', existing.id);
        if (error) fail('move a transaction to the right account', tx.transaction_id, error);
        else counts.reattributed++;
      }

      // An earlier attempt may have stored this row and then stopped before it replaced the pending
      // authorization, which would leave the pending row counting twice. The reconciliation does
      // nothing once the pending row is gone, so running it again is safe.
      if (tx.pending_transaction_id) {
        try {
          if (await reconcilePendingTransaction(existing.id, tx.amount, tx.pending_transaction_id)) counts.reconciled++;
        } catch (error) {
          fail('replace a pending transaction', tx.transaction_id, error);
        }
      }
      continue;
    }

    // A re-linked bank sends its history again under new ids. Re-key the stored copy instead of
    // inserting a second one, which keeps every user edit (splits, category, notes) on it.
    const match = pickAdoptableTransaction(
      tx.original_description || tx.name,
      adoptionCandidates.get(adoptionKey(accountId, tx.date, tx.amount)) ?? [],
      adoptedRowIds,
    );
    if (match) {
      const { error } = await supabase
        .from('transactions')
        .update({ plaid_transaction_id: tx.transaction_id, pending: tx.pending })
        .eq('id', match.id);
      // A duplicate key means another sync (the webhook Plaid sends right after a link races the link's
      // own sync) already gave this transaction to a row. It is stored, so this is not a failure.
      if (error?.code === UNIQUE_VIOLATION) continue;
      if (error) fail('re-key a re-linked transaction', tx.transaction_id, error);
      else {
        adoptedRowIds.add(match.id);
        counts.adopted++;
      }
      continue;
    }

    const row = {
      id: randomUUID(),
      ...buildNewTransactionRow(tx, {
        accountId,
        accountType: accountTypeById.get(accountId),
        isVenmo: venmoAccountIds.has(accountId),
        mapping: mappings.find(tx.merchant_name, tx.name),
        categoryMap,
      }),
    };
    const { error } = await supabase.from('transactions').insert(row);
    // A duplicate key means another sync (a webhook racing a manual sync) stored this transaction
    // between our check and our insert. It is stored, which is all that matters, and that sync owns
    // the reconciliation, so this is neither a failure nor an addition of ours.
    if (error?.code === UNIQUE_VIOLATION) continue;
    if (error) {
      fail('save a new transaction', tx.transaction_id, error);
      continue;
    }
    counts.added++;

    // A posted transaction can supersede a pending authorization: carry the pending row's edits
    // and splits over and drop it, so a tip adjustment is not counted twice.
    try {
      if (await reconcilePendingTransaction(row.id, tx.amount, tx.pending_transaction_id)) counts.reconciled++;
    } catch (reconcileError) {
      fail('replace a pending transaction', tx.transaction_id, reconcileError);
    }
  }

  // Look up the hand typed flags once, not per transaction.
  const manuallyTypedIds = await loadManuallyTypedIds(syncResult.modified);

  for (const tx of syncResult.modified) {
    const accountId = resolveAccountId(tx.account_id);
    if (!accountId) {
      counts.skipped++;
      continue;
    }

    const { data: existing, error: lookupError } = await supabase
      .from('transactions')
      .select('merchant_name, merchant_display_name, transaction_type, original_description, category_id, plaid_category, is_venmo_settlement, date_manually_set')
      .eq('plaid_transaction_id', tx.transaction_id)
      .single();

    // Without the stored row we cannot tell whether the user customized its display name, and
    // refreshing it blind would overwrite their edit. "No rows" is fine: nothing to preserve.
    if (lookupError && lookupError.code !== NO_ROWS_ERROR) {
      fail('look up a stored transaction', tx.transaction_id, lookupError);
      continue;
    }

    const update = buildTransactionUpdate(tx, {
      accountId,
      accountType: accountTypeById.get(accountId),
      isVenmo: venmoAccountIds.has(accountId),
      // A rule is learned under the name stored when the user made it, so look for that too: Plaid can
      // rename a merchant in the same change that modifies the transaction.
      mapping: mappings.find(tx.merchant_name, tx.name, existing?.merchant_name),
      // A matched Venmo settlement is a transfer because it settled a split. Re-detecting its type
      // would turn it back into income or a return while its settlement rows still exclude the
      // others' share from the split, counting the money twice.
      typeLocked: manuallyTypedIds.has(tx.transaction_id) || existing?.is_venmo_settlement === true,
      categoryMap,
      existing,
    });
    const { error } = await supabase.from('transactions').update(update).eq('plaid_transaction_id', tx.transaction_id);
    if (error) fail('update a modified transaction', tx.transaction_id, error);
    else counts.modified++;
  }

  for (const tx of syncResult.removed) {
    const { error } = await supabase.from('transactions').delete().eq('plaid_transaction_id', tx.transaction_id);
    if (error) fail('remove a deleted transaction', tx.transaction_id, error);
    else counts.removed++;
  }

  if (failures > 0) {
    throw new Error(`Failed to save ${failures} transaction(s). The sync cursor was not advanced, so the next sync retries them.`);
  }

  await recordSuccessfulSync(plaidItemId, syncResult.nextCursor, historicalComplete);
  await reconcileCardPaymentsAfterSync(reconcileSinceDate === undefined ? {} : { sinceDate: reconcileSinceDate });
  // Venmo repayments are never linked automatically (a wrong link silently drops money out of the
  // totals); the user links them from the review list. This only resets links whose splits were deleted.
  await healVenmoSettlementsAfterSync();

  return counts;
};
