// Pure helper (no DB deps) so it can be unit-tested in isolation.

export interface SplitInput {
  amount: number;
  description: string;
  is_my_share: boolean;
}

// Scale a pending transaction's splits to the posted total so each split keeps
// its share of the (possibly tip-adjusted) amount, correcting rounding drift so
// the splits sum back exactly to the posted total.
//
// `keepAmount[i]` holds split i at its current amount: a split someone already repaid was set by
// their payment, so a tip added when the charge posts falls on the open splits and the user's share
// instead. If the held splits alone are more than the posted total, nothing can be held and every
// split scales as before.
export function scaleSplits(splits: SplitInput[], newTotal: number, keepAmount: boolean[] = []): SplitInput[] {
  if (!splits.length) return [];
  const round = (n: number) => Math.round(n * 100) / 100;
  const target = round(Math.abs(newTotal));

  const heldTotal = round(splits.reduce((sum, s, i) => (keepAmount[i] ? sum + Math.abs(s.amount) : sum), 0));
  const canHold = splits.some((_, i) => !keepAmount[i]) && heldTotal <= target;
  const held = (i: number) => canHold && Boolean(keepAmount[i]);

  const freeOldTotal = splits.reduce((sum, s, i) => (held(i) ? sum : sum + Math.abs(s.amount)), 0);
  const freeTarget = round(target - (canHold ? heldTotal : 0));
  const scale = freeOldTotal > 0 ? freeTarget / freeOldTotal : 1;

  const scaled = splits.map((s, i) => ({
    amount: held(i) ? round(Math.abs(s.amount)) : round(Math.abs(s.amount) * scale),
    description: s.description,
    is_my_share: s.is_my_share,
  }));

  const sum = round(scaled.reduce((acc, s) => acc + s.amount, 0));
  const drift = round(target - sum);
  if (drift !== 0) {
    let largest = -1;
    for (let i = 0; i < scaled.length; i++) {
      if (held(i)) continue;
      if (largest === -1 || scaled[i].amount > scaled[largest].amount) largest = i;
    }
    if (largest === -1) largest = 0;
    scaled[largest].amount = round(scaled[largest].amount + drift);
  }
  return scaled;
}
