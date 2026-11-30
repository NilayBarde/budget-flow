// Supabase-backed caller for split-reimbursement-matching.ts's pure matcher: queries
// candidate split expenses and, on a match, writes `possible_duplicate_of` on the
// incoming P2P return. Kept separate from the pure matching logic so that module stays
// fully unit-testable without mocking Supabase.

import { supabase } from '../db/supabase.js';
import {
  findMatchingSplitExpense,
  MATCH_WINDOW_DAYS,
  type SplitExpenseCandidate,
} from './split-reimbursement-matching.js';

interface SplitRow {
  amount: number;
  is_my_share: boolean;
}

interface SplitExpenseRow {
  id: string;
  merchant_name: string | null;
  date: string;
  splits: SplitRow[] | null;
}

/** Shared by the live insert-time check and the `flag-duplicate-reimbursements` backfill route. */
export const toCandidates = (rows: SplitExpenseRow[]): SplitExpenseCandidate[] =>
  rows.map((t) => ({
    id: t.id,
    merchant: t.merchant_name || '',
    date: t.date,
    othersShare: (t.splits || [])
      .filter((s) => !s.is_my_share)
      .reduce((sum, s) => sum + Math.abs(s.amount), 0),
  }));

/**
 * Looks up recent split expenses and, if the given return matches one, marks it on
 * `possible_duplicate_of`. Scoped to a `MATCH_WINDOW_DAYS` lookback so each call is a
 * light, bounded query — called once per newly-inserted P2P return, not per sync batch.
 *
 * Returns whether a match was found and flagged.
 */
export async function flagIfDuplicateReimbursement(
  returnTransactionId: string,
  returnAmount: number,
  returnDate: string,
): Promise<boolean> {
  const windowStart = new Date(Date.parse(returnDate) - MATCH_WINDOW_DAYS * 86_400_000)
    .toISOString()
    .slice(0, 10);

  const { data: splitExpenses } = await supabase
    .from('transactions')
    .select('id, merchant_name, date, splits:transaction_splits(amount, is_my_share)')
    .eq('is_split', true)
    .eq('transaction_type', 'expense')
    .gte('date', windowStart)
    .lte('date', returnDate);

  const match = findMatchingSplitExpense(
    { amount: Math.abs(returnAmount), date: returnDate },
    toCandidates(splitExpenses || []),
  );
  if (!match) return false;

  await supabase
    .from('transactions')
    .update({ possible_duplicate_of: match.id })
    .eq('id', returnTransactionId);

  return true;
}
