import { SPENDING_PFC_PRIMARY, type TransactionType, STATEMENT_CREDIT_WORDS } from './transaction-type.js';

// Paying a credit card shows up twice: money leaves a bank account and the same amount lands on
// the card. Both rows are one transfer, whatever Plaid categorized them as (a rent payment
// through a card comes back as RENT or INCOME on one leg and spending on the other). Accounts,
// exact amount and date find the candidates, and both legs must also look like a card payment,
// so two unrelated rows that merely share an amount are never paired.

export interface PairingRow {
  id: string;
  account_id: string;
  /** Positive = money out of the account, negative = money in (Plaid's sign). */
  amount: number;
  /** YYYY-MM-DD */
  date: string;
  transaction_type: TransactionType;
  type_manually_set?: boolean | null;
  is_credit_card: boolean;
  /** Checking, savings and similar. Only these can fund a card payment. */
  is_cash_account: boolean;
  plaid_primary?: string | null;
  /** Plaid's detailed category, e.g. LOAN_PAYMENTS_CREDIT_CARD_PAYMENT. */
  plaid_detailed?: string | null;
  /** Merchant name and bank description, joined. */
  description?: string | null;
  /** Institution and account name, e.g. "Bilt Rewards Bilt Blue Card". */
  account_label?: string | null;
  /** A Venmo account. Plaid types it checking, but its transfers are payments to people. */
  is_venmo?: boolean;
}

/** Two legs of one move between the user's own accounts. */
export interface TransferPair {
  /** The leg money left (positive amount). */
  outId: string;
  /** The leg money arrived in (negative amount). */
  inId: string;
}

// Card payments usually post to the card a day or two after they leave the bank, but some take
// up to a week (decided in docs/plans/classification-redesign.md). Each leg still needs evidence
// of a payment and a unique match, so a wider window does not pair unrelated rows.
const DEFAULT_WINDOW_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

const toCents = (amount: number): number => Math.round(Math.abs(amount) * 100);
const daysBetween = (a: string, b: string): number => Math.abs(Date.parse(a) - Date.parse(b)) / DAY_MS;

// A type the user chose by hand always stands, unless it already says transfer.
const isLockedNonTransfer = (row: PairingRow): boolean =>
  Boolean(row.type_manually_set) && row.transaction_type !== 'transfer';

// ── Card leg ─────────────────────────────────────────────────────────────

// How a card statement words a payment, whichever bank it came from.
// Includes run together forms such as CRCARDPMT and DIRECTPAY.
const PAYMENT_WORDS = /\b(payment|epay(?:ment)?|autopay|auto[- ]?pay|direct\s*pay|thank\s*you)\b|\w*(?:pmt|pymt)\b/i;

// Money arriving on a card is not necessarily a payment: refunds and statement credits also
// look like that. Plaid's loan payment category settles it in favor of a payment, and so does a
// hand typed transfer. Otherwise it needs positive evidence (already a transfer, a Plaid transfer
// in, or payment wording) and must not look like a refund: no spending category, no credit wording.
const isPaymentLeg = (card: PairingRow): boolean => {
  if (isLockedNonTransfer(card)) return false;
  if (card.type_manually_set) return true;
  if (card.plaid_primary && SPENDING_PFC_PRIMARY.includes(card.plaid_primary)) return false;
  if (card.plaid_primary === 'LOAN_PAYMENTS') return true;
  if (STATEMENT_CREDIT_WORDS.test(card.description ?? '')) return false;
  return (
    card.transaction_type === 'transfer' ||
    card.plaid_primary === 'TRANSFER_IN' ||
    PAYMENT_WORDS.test(card.description ?? '')
  );
};

// ── Bank leg ─────────────────────────────────────────────────────────────

// Only Plaid's credit card payment category counts. A generic TRANSFER_OUT also covers ATM
// withdrawals and Venmo sends, and LOAN_PAYMENTS also covers mortgages and student loans.
const BANK_CARD_PAYMENT_PFC_DETAILED = 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT';

// A mortgage, loan or insurance payment to the same bank is not a card payment, even if it
// shares the bank's name with the card.
const NOT_A_CARD_PAYMENT_WORDS = /\b(mortgage|loan|insurance|premium)\b/i;

// Words that appear on many card payments or cards, so sharing one proves nothing.
const GENERIC_WORDS = new Set([
  'account', 'amex', 'autopay', 'automatic', 'bank', 'bill', 'billpay', 'card', 'cards', 'cash',
  'checking', 'credit', 'debit', 'deposit', 'ending', 'elite', 'from', 'funds', 'gold', 'individual',
  'mastercard', 'mobile', 'monthly', 'online', 'payment', 'payments', 'platinum', 'preferred',
  'purchase', 'pymt', 'recurring', 'reward', 'rewards', 'savings', 'signature', 'thank', 'transfer',
  'visa', 'web', 'with', 'withdrawal', 'world',
]);

const distinctiveWords = (text?: string | null): Set<string> =>
  new Set(
    (text ?? '')
      .toLowerCase()
      .split(/[^a-z]+/)
      .filter(word => word.length >= 4 && !GENERIC_WORDS.has(word)),
  );

// The bank row must itself look like a card payment: already a transfer, a Plaid transfer or
// loan payment, or text that names the card's issuer or the same thing the card row names.
// Without this, an unrelated purchase that happens to match an amount would be hidden.
const looksLikeFundingForCard = (bank: PairingRow, card: PairingRow): boolean => {
  if (bank.plaid_detailed === BANK_CARD_PAYMENT_PFC_DETAILED) return true;
  // A transfer the user typed by hand is their decision, whatever the text says.
  if (bank.type_manually_set && bank.transaction_type === 'transfer') return true;
  // Checked before the automatic transfer type: detection also types "mortgage payment" text as a
  // transfer, and that says nothing about a card.
  if (NOT_A_CARD_PAYMENT_WORDS.test(bank.description ?? '')) return false;
  if (bank.transaction_type === 'transfer') return true;

  const bankWords = distinctiveWords(bank.description);
  if (bankWords.size === 0) return false;
  const cardWords = new Set([...distinctiveWords(card.account_label), ...distinctiveWords(card.description)]);
  return [...bankWords].some(word => cardWords.has(word));
};

/**
 * Find credit card payments: the card leg and the cash account leg that funded it.
 * A card payment is paired with the cash account outflow of the exact same amount within a few
 * days. Ambiguous matches are skipped rather than guessed, rows the user typed by hand are left
 * alone, and an investment is never demoted: weekly brokerage debits can equal a card bill to
 * the cent, and what counts as "invested" is the user's decision.
 *
 */
export const findCardPaymentPairs = (
  rows: PairingRow[],
  windowDays: number = DEFAULT_WINDOW_DAYS,
): TransferPair[] => {
  const cardLegs = rows.filter(r => r.is_credit_card && r.amount < 0 && isPaymentLeg(r));
  const bankLegs = rows.filter(
    r => r.is_cash_account && r.amount > 0 && !isLockedNonTransfer(r) && r.transaction_type !== 'investment',
  );
  const byId = new Map(rows.map(r => [r.id, r]));

  // Each card leg picks its single closest bank leg, or none when there is a tie.
  const chosenBank = new Map<string, string>();
  for (const card of cardLegs) {
    const candidates = bankLegs
      .filter(bank =>
        bank.account_id !== card.account_id &&
        toCents(bank.amount) === toCents(card.amount) &&
        daysBetween(bank.date, card.date) <= windowDays &&
        looksLikeFundingForCard(bank, card))
      .map(bank => ({ id: bank.id, distance: daysBetween(bank.date, card.date) }))
      .sort((a, b) => a.distance - b.distance);

    if (candidates.length === 0) continue;
    if (candidates.length > 1 && candidates[0].distance === candidates[1].distance) continue;
    chosenBank.set(card.id, candidates[0].id);
  }

  // A bank row claimed by several card payments cannot be told apart, so none of them pair.
  const claims = new Map<string, number>();
  for (const bankId of chosenBank.values()) claims.set(bankId, (claims.get(bankId) ?? 0) + 1);

  return [...chosenBank]
    .filter(([, bankId]) => claims.get(bankId) === 1)
    .map(([cardId, bankId]) => ({ outId: bankId, inId: cardId }));
};

/**
 * The legs of credit card payments that are not typed as a transfer yet.
 *
 * @returns ids of the rows to retype as transfers
 */
export const findCardPaymentCounterparts = (
  rows: PairingRow[],
  windowDays: number = DEFAULT_WINDOW_DAYS,
): string[] => {
  const byId = new Map(rows.map(r => [r.id, r]));
  return findCardPaymentPairs(rows, windowDays)
    .flatMap(pair => [pair.outId, pair.inId])
    .filter(id => byId.get(id)!.transaction_type !== 'transfer');
};

// ── Cash to cash ─────────────────────────────────────────────────────────

// A leg of a move between two cash accounts (Capital One to Wealthfront) must say so on its own:
// already a transfer or investment, or a Plaid transfer or loan category. A row Plaid calls
// spending, a Venmo row, and a type the user locked to something else never pair.
const looksLikeCashTransferLeg = (row: PairingRow): boolean =>
  row.is_cash_account &&
  !row.is_venmo &&
  !isLockedNonTransfer(row) &&
  !(row.plaid_primary && SPENDING_PFC_PRIMARY.includes(row.plaid_primary)) &&
  (row.transaction_type === 'transfer' ||
    row.transaction_type === 'investment' ||
    /^(TRANSFER|LOAN)/.test(row.plaid_primary ?? ''));

/**
 * Find moves between two of the user's cash accounts: the same amount leaving one and arriving
 * in another within the window. A leg with more than one possible partner pairs with none.
 */
export const findCashTransferPairs = (
  rows: PairingRow[],
  windowDays: number = DEFAULT_WINDOW_DAYS,
): TransferPair[] => {
  const legs = rows.filter(looksLikeCashTransferLeg);
  const outs = legs.filter(r => r.amount > 0);
  const ins = legs.filter(r => r.amount < 0);
  const partners = (leg: PairingRow, others: PairingRow[]) =>
    others.filter(other =>
      other.account_id !== leg.account_id &&
      toCents(other.amount) === toCents(leg.amount) &&
      daysBetween(other.date, leg.date) <= windowDays);

  const pairs: TransferPair[] = [];
  for (const out of outs) {
    const candidates = partners(out, ins);
    if (candidates.length !== 1) continue;
    const arrival = candidates[0];
    if (partners(arrival, outs).length !== 1) continue;
    pairs.push({ outId: out.id, inId: arrival.id });
  }
  return pairs;
};

/** Every move between the user's own accounts: card payments, then cash to cash. */
export const findTransferPairs = (rows: PairingRow[], windowDays: number = DEFAULT_WINDOW_DAYS): TransferPair[] => {
  const cardPairs = findCardPaymentPairs(rows, windowDays);
  const used = new Set(cardPairs.flatMap(pair => [pair.outId, pair.inId]));
  const cashPairs = findCashTransferPairs(rows.filter(r => !used.has(r.id)), windowDays);
  return [...cardPairs, ...cashPairs];
};
