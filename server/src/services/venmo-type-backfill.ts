// Backfill for the `isVenmo` fix in transaction-type.ts: before that fix, every transaction in a
// linked Venmo account was forced to `transfer` by the generic Plaid TRANSFER_IN/TRANSFER_OUT PFC
// check, whether or not it ever settled a split. New syncs type these correctly now; this finds
// and fixes the ones already stored wrong. Never touches a manually-typed row or a matched
// settlement (`is_venmo_settlement` stays the source of truth for those — see
// venmo-settlement-reconciliation.ts).

import { supabase } from '../db/supabase.js';
import { fetchAllRows } from '../utils/paginate.js';
import { detectTransactionType, isVenmoAccount } from './transaction-type.js';
import type { PlaidPFC } from './categorizer.js';

export interface VenmoTypeFix {
  id: string;
  date: string;
  amount: number;
  merchant_name: string | null;
  next_type: string;
}

interface VenmoTransferRow {
  id: string;
  account_id: string;
  date: string;
  amount: number;
  merchant_name: string | null;
  original_description: string | null;
  type_manually_set: boolean | null;
  plaid_category: PlaidPFC | null;
}

const loadVenmoAccountIds = async (): Promise<Set<string>> => {
  const { data, error } = await supabase.from('accounts').select('id, institution_name, account_name');
  if (error) throw error;
  return new Set(
    ((data ?? []) as { id: string; institution_name: string | null; account_name: string | null }[])
      .filter((a) => isVenmoAccount(a.institution_name, a.account_name))
      .map((a) => a.id),
  );
};

/**
 * Finds stored `transfer` rows, in a linked Venmo account, that the fixed detection logic would
 * no longer call a transfer. Read-only.
 */
export const findMistypedVenmoTransactions = async (): Promise<VenmoTypeFix[]> => {
  const venmoAccountIds = await loadVenmoAccountIds();
  if (venmoAccountIds.size === 0) return [];

  const rows = await fetchAllRows<VenmoTransferRow>(
    (from, to) =>
      supabase
        .from('transactions')
        .select('id, account_id, date, amount, merchant_name, original_description, type_manually_set, plaid_category')
        .in('account_id', [...venmoAccountIds])
        .eq('transaction_type', 'transfer')
        .eq('is_venmo_settlement', false)
        .order('date', { ascending: false })
        .order('id')
        .range(from, to),
    { keyOf: (r) => r.id },
  );

  const fixes: VenmoTypeFix[] = [];
  for (const row of rows) {
    if (row.type_manually_set) continue;
    const texts = [row.merchant_name ?? '', row.original_description ?? ''];
    const nextType = detectTransactionType(row.amount, texts, row.plaid_category, undefined, true);
    if (nextType === 'transfer') continue;
    fixes.push({ id: row.id, date: row.date, amount: row.amount, merchant_name: row.merchant_name, next_type: nextType });
  }
  return fixes;
};

/**
 * Writes the fixes `findMistypedVenmoTransactions` found. Flags each row `needs_review` (same as
 * `revertSettlementType` does) since it has no category yet — a `transfer` never gets one, and
 * re-running the normal categorizer here would need the same category map and merchant-mapping
 * plumbing as a sync; simpler to let the usual review flow (or the existing recategorize-all
 * endpoint) pick it up once it is correctly typed.
 */
export const applyVenmoTypeFixes = async (fixes: VenmoTypeFix[]): Promise<void> => {
  for (const fix of fixes) {
    const { error } = await supabase
      .from('transactions')
      .update({ transaction_type: fix.next_type, type_source: null, needs_review: true })
      .eq('id', fix.id);
    if (error) throw error;
  }
};
