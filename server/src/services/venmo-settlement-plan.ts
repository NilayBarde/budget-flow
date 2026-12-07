// Pure helpers (no DB deps) for linking a Venmo payment to the splits it repays by hand.
//
// Nothing links automatically: a wrong link silently moves money out of the totals, and the same
// friends often send several payments a few days apart for different things. These helpers only
// rank suggestions for the user and turn the user's choice into the exact rows to write.
//
// Shares are not always even, so what someone sends is the true size of their share: a payment
// always closes the split it is linked to. When it differs from what the split said, the split is
// resized to the payment and the user's own share on that purchase absorbs the difference, so the
// purchase total never changes.

/** Matches the tolerance the rest of the settlement code uses for "the same amount". */
export const AMOUNT_TOLERANCE = 0.01;
/** A payment more than this many days from a purchase is ranked below every closer one. */
export const SUGGESTION_WINDOW_DAYS = 21;

const DAY_MS = 24 * 60 * 60 * 1000;

const roundCents = (n: number): number => Math.round(n * 100) / 100;

/** Thrown when the user's choice cannot be applied as asked. The route maps this to 400. */
export class VenmoSettlementValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VenmoSettlementValidationError';
  }
}

/**
 * The sender of a Venmo payment, from the name Plaid gives it: `Matt Vieira "oct Wifi"` is from
 * Matt Vieira. Returns null when there is no name before the note.
 */
export const parseVenmoSender = (merchantName: string | null | undefined): string | null => {
  if (!merchantName) return null;
  const quoteIndex = merchantName.indexOf('"');
  const name = (quoteIndex === -1 ? merchantName : merchantName.slice(0, quoteIndex)).trim();
  return name || null;
};

const nameTokens = (text: string): string[] =>
  text
    .toLowerCase()
    .replace(/[^a-z\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);

/**
 * Whether a split's label names the sender. Splits are labelled however the user typed them:
 * "Matt V", "Natalie M", "Diva", "Thomas Hodge". The first name must match, and a second word, if
 * any, must start the sender's last name. Generic labels such as "Other" never match a real name.
 */
export const splitNamesSender = (splitDescription: string | null | undefined, sender: string | null): boolean => {
  if (!splitDescription || !sender) return false;
  const label = nameTokens(splitDescription);
  const person = nameTokens(sender);
  if (label.length === 0 || person.length === 0) return false;
  if (label[0] !== person[0]) return false;
  if (label.length === 1) return true;
  const lastName = person[person.length - 1];
  return person.length > 1 && lastName.startsWith(label[label.length - 1]);
};

export interface SuggestionPayment {
  /** Plaid sign: negative = money in. */
  amount: number;
  date: string;
  merchantName: string | null;
}

export interface SuggestionSplit {
  splitId: string;
  transactionId: string;
  /** The split's own label ("Matt V", "Other"). */
  splitDescription: string | null;
  date: string;
  remainingAmount: number;
}

export interface RankedSuggestion<T extends SuggestionSplit> {
  split: T;
  namesSender: boolean;
  exactAmount: boolean;
  withinWindow: boolean;
}

const daysBetween = (a: string, b: string): number => Math.abs(Date.parse(a) - Date.parse(b)) / DAY_MS;

/**
 * Every unsettled split, best guess first: a split labelled with the sender's name, then one that
 * owes exactly the payment, then one within the window, then the closest amount, then the
 * closest date. Only a ranking: the user still picks.
 */
export const rankSettlementSuggestions = <T extends SuggestionSplit>(
  payment: SuggestionPayment,
  splits: T[],
): RankedSuggestion<T>[] => {
  const sender = parseVenmoSender(payment.merchantName);
  const paid = Math.abs(payment.amount);

  return splits
    .map((split) => ({
      split,
      namesSender: splitNamesSender(split.splitDescription, sender),
      exactAmount: Math.abs(split.remainingAmount - paid) <= AMOUNT_TOLERANCE,
      withinWindow: daysBetween(split.date, payment.date) <= SUGGESTION_WINDOW_DAYS,
      amountGap: Math.abs(split.remainingAmount - paid),
      dayGap: daysBetween(split.date, payment.date),
    }))
    .sort(
      (a, b) =>
        Number(b.namesSender) - Number(a.namesSender) ||
        Number(b.exactAmount) - Number(a.exactAmount) ||
        Number(b.withinWindow) - Number(a.withinWindow) ||
        a.amountGap - b.amountGap ||
        a.dayGap - b.dayGap ||
        a.split.splitId.localeCompare(b.split.splitId),
    )
    .map(({ split, namesSender, exactAmount, withinWindow }) => ({ split, namesSender, exactAmount, withinWindow }));
};

export interface LinkAllocation {
  splitId: string;
  /** How much of the payment repays this split. Always positive. */
  amount: number;
  /**
   * They still owe the rest (Rob paid $23 cash and later $5 by Venmo). The split keeps its size
   * and stays open. Default false: a payment closes the split at what it gave.
   */
  stillOwesRest?: boolean;
}

export interface PlanSplit {
  id: string;
  parentTransactionId: string;
  amount: number;
  isMyShare: boolean;
  /** What earlier links already repaid on this split. */
  settledAmount: number;
}

export interface PlannedSettlement {
  split_id: string;
  amount: number;
  amount_adjustment: number;
  my_share_split_id: string | null;
}

export interface SplitChange {
  splitId: string;
  parentTransactionId: string;
  from: number;
  to: number;
}

export interface SettlementPlan {
  settlements: PlannedSettlement[];
  /** Every split whose size changes, others' and the user's own, with absolute amounts. */
  splitChanges: SplitChange[];
}

/**
 * Validates the user's choice and works out the rows to write. Each chosen split closes at what
 * the payment gave it; any difference moves to the user's own split on the same purchase.
 *
 * `splits` must hold every chosen split and every split on their purchases (the user's own share
 * is looked up there).
 */
export const planSettlementLink = (
  /** Plaid sign: negative = money in. A cash repayment passes its amount negated. */
  paymentAmount: number,
  allocations: LinkAllocation[],
  splits: PlanSplit[],
): SettlementPlan => {
  if (paymentAmount >= 0) throw new VenmoSettlementValidationError('Only money coming in can settle a split');
  if (allocations.length === 0) throw new VenmoSettlementValidationError('Choose at least one split');

  const seen = new Set<string>();
  for (const allocation of allocations) {
    if (seen.has(allocation.splitId)) throw new VenmoSettlementValidationError('A split was chosen twice');
    seen.add(allocation.splitId);
    if (!(allocation.amount > 0)) throw new VenmoSettlementValidationError('Each split must get a positive amount');
  }

  const allocated = roundCents(allocations.reduce((sum, a) => sum + a.amount, 0));
  if (Math.abs(allocated - Math.abs(paymentAmount)) > AMOUNT_TOLERANCE) {
    throw new VenmoSettlementValidationError(
      `The amounts add up to ${allocated.toFixed(2)}, not the payment's ${Math.abs(paymentAmount).toFixed(2)}`,
    );
  }

  const splitById = new Map(splits.map((s) => [s.id, s]));
  const settlements: PlannedSettlement[] = [];
  // The user's own split per purchase, and how far it moves.
  const myShareDelta = new Map<string, number>();

  for (const allocation of allocations) {
    const split = splitById.get(allocation.splitId);
    if (!split) throw new VenmoSettlementValidationError('One or more splits not found');
    if (split.isMyShare) throw new VenmoSettlementValidationError('Your own share cannot be settled by a payment');

    const remaining = roundCents(Math.abs(split.amount) - split.settledAmount);
    if (remaining <= AMOUNT_TOLERANCE) throw new VenmoSettlementValidationError('That split is already settled');

    if (allocation.stillOwesRest && allocation.amount >= remaining - AMOUNT_TOLERANCE) {
      throw new VenmoSettlementValidationError(
        `That covers everything still owed on the split (${remaining.toFixed(2)}), so nothing is left for them to owe`,
      );
    }
    const adjustment = allocation.stillOwesRest ? 0 : roundCents(allocation.amount - remaining);
    let myShareId: string | null = null;
    if (Math.abs(adjustment) > AMOUNT_TOLERANCE / 2) {
      const myShares = splits.filter((s) => s.parentTransactionId === split.parentTransactionId && s.isMyShare);
      if (myShares.length !== 1) {
        throw new VenmoSettlementValidationError(
          myShares.length === 0
            ? "This purchase has no split for your own portion to absorb the difference. Add one, or link the exact amount owed."
            : 'This purchase has more than one split for your own portion, so the difference has nowhere clear to go',
        );
      }
      myShareId = myShares[0].id;
      myShareDelta.set(myShareId, roundCents((myShareDelta.get(myShareId) ?? 0) + adjustment));
    }

    settlements.push({
      split_id: split.id,
      amount: roundCents(allocation.amount),
      amount_adjustment: myShareId ? adjustment : 0,
      my_share_split_id: myShareId,
    });
  }

  const splitChanges: SplitChange[] = [];
  for (const settlement of settlements) {
    if (settlement.amount_adjustment === 0) continue;
    const split = splitById.get(settlement.split_id)!;
    const from = Math.abs(split.amount);
    splitChanges.push({
      splitId: split.id,
      parentTransactionId: split.parentTransactionId,
      from,
      to: roundCents(from + settlement.amount_adjustment),
    });
  }
  for (const [myShareId, delta] of myShareDelta) {
    const myShare = splitById.get(myShareId)!;
    const from = Math.abs(myShare.amount);
    const to = roundCents(from - delta);
    // The others paid more than the whole purchase: there is nothing left for that to come out of,
    // so the extra cannot be a repayment for this purchase.
    if (to < 0) {
      throw new VenmoSettlementValidationError(
        `That would make your share of the purchase ${to.toFixed(2)}. The payment is more than what is left of it.`,
      );
    }
    splitChanges.push({ splitId: myShareId, parentTransactionId: myShare.parentTransactionId, from, to });
  }

  return { settlements, splitChanges };
};
