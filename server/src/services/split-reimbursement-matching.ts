// Pairs an incoming P2P return (Venmo/Zelle/Cash App) with a split expense it might
// already be the repayment for, so the app can flag a possible double-count instead of
// silently letting the split's "others" share and the P2P return both discount the
// expense. Mirrors the amount/date pairing approach in credit-matching.ts, but one-off
// (a group expense + its reimbursement) rather than recurring-series based.
//
// Pure, DB-free logic only — see reimbursement-flagging.ts for the Supabase-backed
// caller that queries candidates and writes the match.

export interface SplitExpenseCandidate {
  id: string;
  merchant: string;
  date: string; // YYYY-MM-DD
  othersShare: number; // sum of |amount| across splits where is_my_share = false
}

export interface P2PReturnTxn {
  amount: number; // absolute value of the incoming return
  date: string; // YYYY-MM-DD
}

const AMOUNT_TOLERANCE_ABS = 0.5;
const AMOUNT_TOLERANCE_RATIO = 0.02;

// A Venmo/Zelle/Cash App repayment can lag the original charge by a while, but can't
// precede it (negative days), and a very old split is unlikely to be what this is for.
const MATCH_WINDOW_DAYS = 30;

const dayDiff = (from: string, to: string): number =>
  Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);

const isBetterMatch = (a: readonly number[], b: readonly number[]): boolean => {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return a[i] < b[i];
  }
  return false;
};

/**
 * Finds the split expense a P2P return most plausibly reimburses, if any.
 * Ranks candidates by closest amount, then closest date — same tie-break style as
 * `matchCreditsByPosting` in credit-matching.ts. Returns null when no candidate's
 * "others" share is close enough in amount and within the match window.
 */
export function findMatchingSplitExpense(
  returnTxn: P2PReturnTxn,
  candidates: SplitExpenseCandidate[],
): SplitExpenseCandidate | null {
  let best: SplitExpenseCandidate | null = null;
  let bestRank: [number, number] | null = null;

  for (const candidate of candidates) {
    if (candidate.othersShare <= 0) continue;

    const days = dayDiff(candidate.date, returnTxn.date);
    if (days < 0 || days > MATCH_WINDOW_DAYS) continue;

    const tolerance = Math.max(AMOUNT_TOLERANCE_ABS, candidate.othersShare * AMOUNT_TOLERANCE_RATIO);
    const amountDiff = Math.abs(candidate.othersShare - returnTxn.amount);
    if (amountDiff > tolerance) continue;

    const rank: [number, number] = [amountDiff, days];
    if (!bestRank || isBetterMatch(rank, bestRank)) {
      bestRank = rank;
      best = candidate;
    }
  }

  return best;
}

// Exposed so the DB-aware caller (reimbursement-flagging.ts) doesn't have to
// re-derive the lookback window.
export { MATCH_WINDOW_DAYS };
