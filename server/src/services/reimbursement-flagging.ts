// Supabase-backed caller for split-reimbursement-matching.ts's pure matcher: queries
// candidate split expenses and, on a match, writes `possible_duplicate_of` on the
// incoming P2P return. Kept separate from the pure matching logic so that module stays
// fully unit-testable without mocking Supabase.

import { supabase } from '../db/supabase.js';
import { isP2PPaymentText } from './transaction-type.js';
import {
  findMatchingSplitExpense,
  findMatchingP2PReturn,
  MATCH_WINDOW_DAYS,
  type SplitExpenseCandidate,
  type P2PReturnCandidate,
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

/**
 * The reverse case: a user splits an expense *after* its P2P reimbursement already
 * synced in, so `flagIfDuplicateReimbursement` never had a split expense to match
 * against at insert time. Call this right after creating a split. Looks for an
 * already-existing, not-yet-flagged, not-dismissed P2P return in the window following
 * the expense date and, on a match, flags it the same way.
 *
 * Returns whether a match was found and flagged.
 */
export async function flagExistingReturnForNewSplit(
  expenseId: string,
  othersShare: number,
  expenseDate: string,
): Promise<boolean> {
  if (othersShare <= 0) return false;

  const windowEnd = new Date(Date.parse(expenseDate) + MATCH_WINDOW_DAYS * 86_400_000)
    .toISOString()
    .slice(0, 10);

  const { data: returns } = await supabase
    .from('transactions')
    .select('id, amount, date, merchant_name, original_description')
    .eq('transaction_type', 'return')
    .is('possible_duplicate_of', null)
    .eq('possible_duplicate_dismissed', false)
    .gte('date', expenseDate)
    .lte('date', windowEnd);

  const candidates: P2PReturnCandidate[] = (returns || [])
    .filter((t) => isP2PPaymentText([t.merchant_name || '', t.original_description || '']))
    .map((t) => ({ id: t.id, amount: Math.abs(t.amount), date: t.date }));

  const match = findMatchingP2PReturn({ date: expenseDate, othersShare }, candidates);
  if (!match) return false;

  await supabase
    .from('transactions')
    .update({ possible_duplicate_of: expenseId })
    .eq('id', match.id);

  return true;
}
