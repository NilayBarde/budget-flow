import type { PlaidPFC } from './categorizer.js';

export type TransactionType = 'income' | 'expense' | 'transfer' | 'investment' | 'return';

// Investment detection patterns (checked AFTER transfers)
export const INVESTMENT_PATTERNS = [
  /robinhood[\s\-–—]*debits?/i,
  /fidelity/i,
  /vanguard/i,
  /schwab/i,
  /etrade/i,
  /e-trade/i,
  /td\s*ameritrade/i,
  /coinbase/i,
  /webull/i,
  /acorns/i,
  /betterment/i,
];

// Betting and sweepstakes sites. Money from them is the return of what was deposited, not
// earnings, but Plaid often tags a cashout as income (a Fliff payout comes back as
// INCOME_CONTRACTOR). Whole word matches, so an unrelated name that merely contains one of these
// is left alone. The list names operators only: a payment processor such as Stripe also carries
// real payouts, so it cannot be classified from its name.
export const GAMBLING_OPERATOR_PATTERNS = [
  /\bfliff\b/i,
  /\bdraft\s*kings\b/i,
  /\bfan\s*duel\b/i,
  /\bbet\s*mgm\b/i,
  /\bprize\s*picks\b/i,
  /\bunderdog\s*fantasy\b/i,
  /\bespn\s*bet\b/i,
  /\bbet\s*365\b/i,
  /\bbet\s*rivers\b/i,
  /\bpoints\s*bet\b/i,
  /\bcaesars\s*sportsbook\b/i,
  /\bhard\s*rock\s*bet\b/i,
  /\bfanatics\s*sportsbook\b/i,
  /\bchumba\b/i,
  /\bpulsz\b/i,
];

export const isGamblingOperator = (texts: (string | null | undefined)[]): boolean =>
  texts.some((text) => Boolean(text) && GAMBLING_OPERATOR_PATTERNS.some((pattern) => pattern.test(text as string)));

// Transfer detection patterns
export const TRANSFER_PATTERNS = [
  /credit\s*card[- ]?auto[- ]?pay/i,
  /credit\s*card[- ]?payment/i,
  // "Card Payment", "Card-Payment" and "Card - Payment" (banks use all three), plus the
  // abbreviation CCB (credit card bill). Plaid shortens these to the issuer's name, so a card
  // bill from a brokerage like Robinhood otherwise looks like a contribution.
  /\bcard[\s\-–—]*(payment|pmt)/i,
  /\bccb\b/i,
  /payment.*thank\s*you/i,
  /autopay/i,
  /auto[- ]?pay/i,
  /credit\s*crd/i,
  /crd\s*autopay/i,
  /epayment/i,
  /e-payment/i,
  /\btransfer\b/i,
  /wire\s*transfer/i,
  /^payment$/i,
  /loan\s*payment/i,
  /mortgage\s*payment/i,
  /\bpmt\b/i,
  /zelle/i,
  /cash\s*app/i,
  /acctverify/i,
  /account\s*verification/i,
  /bank\s*xfer/i,
  /mobile\s*pmt/i,
  /-ach\s*pmt/i,
  /money\s*out\s*cash/i,
  /money\s*in\s*cash/i,
  /\bfund\b.*money\s*(out|in)/i,
];

// Plaid personal_finance_category primaries that mean money moving between accounts
// (TRANSFER_IN, TRANSFER_OUT, LOAN_PAYMENTS).
const TRANSFER_PFC_PRIMARY_PATTERN = /^(TRANSFER|LOAN)/;

// Plaid PFC primaries that unambiguously describe spending. Vague primaries (OTHER,
// TRANSFER_*, LOAN_PAYMENTS, BANK_FEES, INCOME) are deliberately excluded. Card payment and
// other account-to-account patterns still win over these categories.
export const SPENDING_PFC_PRIMARY = [
  'FOOD_AND_DRINK',
  'GENERAL_MERCHANDISE',
  'TRANSPORTATION',
  'ENTERTAINMENT',
  'GENERAL_SERVICES',
  'TRAVEL',
  'RENT_AND_UTILITIES',
  'MEDICAL',
  'PERSONAL_CARE',
  'GOVERNMENT_AND_NON_PROFIT',
  'HOME_IMPROVEMENT',
];

// Interest paid to the user. Wealthfront labels its emergency-fund interest "October interest
// (Emergency fund) Money in CASH_CATEGORY", which also matches the "money in cash" transfer
// pattern (kept for Wealthfront's own internal moves), so interest is checked before transfers.
// Matches how a payout is worded ("November interest", "Interest payment", "Monthly Interest
// Paid", Plaid's PAID_INTEREST), not just the word: "Deposit from Interest Checking" names an
// account, and that is a transfer between the user's own accounts.
const INTEREST_PATTERN =
  /\b(january|february|march|april|may|june|july|august|september|october|november|december|monthly|quarterly)\s+interest\b|\binterest\s+(paid|payment|earned|credit|income)\b|\bpaid_interest\b/i;
// Text that says money moved between accounts even though it mentions interest.
const INTEREST_TRANSFER_PATTERN = /\btransfer\b|\bxfer\b/i;

// Wording of a credit that is not a payment, even when it also says "payment" ("Payment
// Protection Credit", "Reward Payment"). A bare "credit" counts, but "credit card", "credit crd",
// "credit union", "Credit One" and "credit payment" name the card or the payment itself, and an
// issuer called "Rewards" is only a refund when it says reward payment (singular), points, a
// redemption or a credit.
export const STATEMENT_CREDIT_WORDS =
  /\b(refund|reversal|cashback|bonus|adjustment|adj|protection|dispute)\b|\breward\s+payment\b|\brewards?\s+(?:points?|redemption|credit|statement)\b|\bstatement\s+credit\b|\bcredit\b(?!\s*-?\s*(?:card|crd|union|one|bank|payment|pmt|autopay)\b)/i;

export const isCreditCardAccount = (accountType?: string | null): boolean =>
  Boolean(accountType && /credit/i.test(accountType));

// Accounts that hold spendable cash. Only these can fund a card payment; a brokerage can carry
// card purchases but is not where payments come from.
const CASH_ACCOUNT_TYPES = ['checking', 'savings', 'money market', 'cash', 'prepaid'];
export const isCashAccount = (accountType?: string | null): boolean => {
  const type = (accountType ?? '').toLowerCase();
  return CASH_ACCOUNT_TYPES.some(cashType => type.includes(cashType));
};

// An account whose institution or account name says Venmo. Text-based like the gambling-operator
// and investment-broker checks above, since Plaid's account_type/subtype for Venmo isn't a
// reliable signal to key off of.
export const isVenmoAccount = (
  institutionName?: string | null,
  accountName?: string | null,
): boolean => [institutionName, accountName].some((text) => Boolean(text) && /venmo/i.test(text as string));

/** The local ids of every account in the list that `isVenmoAccount` matches. */
export const venmoAccountIdsFrom = (
  accounts: { id: string; institution_name?: string | null; account_name?: string | null }[],
): Set<string> =>
  new Set(accounts.filter((a) => isVenmoAccount(a.institution_name, a.account_name)).map((a) => a.id));

/**
 * How a transaction's type was decided, stored in transactions.type_source:
 * - user: the user set it by hand
 * - rule: a merchant rule with a type
 * - pair: card payment pairing found the other leg in another account
 * - payback: linked to a split as someone paying the user back
 * - plaid: Plaid's category
 * - keyword: a text pattern (interest, statement credit, card payment, betting site, broker)
 * - sign: nothing else applied, so money out is an expense and money in a return
 */
export type TypeSource = 'user' | 'rule' | 'pair' | 'payback' | 'plaid' | 'keyword' | 'sign';

export interface DetectedType {
  type: TransactionType;
  source: TypeSource;
}

/**
 * Detect transaction type based on amount and patterns.
 *
 * Priority: interest earned > card statement credits > transfers > betting sites > investments >
 * Plaid PFC (skipped for a Venmo account's own TRANSFER_IN/TRANSFER_OUT — see `isVenmo`) > amount sign
 *
 * @param amount - Transaction amount (positive = expense, negative = money in)
 * @param texts - Array of text strings to check against patterns (merchant name, full name, description, etc.)
 * @param plaidPFC - Optional Plaid personal finance category
 * @param accountType - Optional type of the account the transaction belongs to
 * @param isVenmo - Optional: true when the transaction belongs to a linked Venmo account
 */
export const detectTransactionTypeWithSource = (
  amount: number,
  texts: string[],
  plaidPFC?: PlaidPFC | null,
  accountType?: string | null,
  isVenmo?: boolean,
): DetectedType => {
  const hasSpendingCategory = Boolean(
    plaidPFC?.primary && SPENDING_PFC_PRIMARY.includes(plaidPFC.primary),
  );
  // Bill pay wording ("CONED BILL PAYMENT") is not in the list: a bill paid to a merchant is
  // spending, and Plaid's category or the amount sign already says so.
  const transferPatterns = TRANSFER_PATTERNS;

  // Interest earned is income, even when the bank's wording also looks like a transfer. Money in
  // only, and not on a credit card, where an interest credit is a refunded charge (a return).
  if (
    amount < 0 &&
    !isCreditCardAccount(accountType) &&
    texts.some((text) => INTEREST_PATTERN.test(text)) &&
    !texts.some((text) => INTEREST_TRANSFER_PATTERN.test(text))
  ) {
    return { type: 'income', source: 'keyword' };
  }

  // A statement credit on a card (an Amex Resy or Equinox credit) is money back for spending, even
  // when Plaid files it as a transfer in. Plaid's loan payment category means a real card payment.
  if (
    amount < 0 &&
    isCreditCardAccount(accountType) &&
    plaidPFC?.primary !== 'LOAN_PAYMENTS' &&
    texts.some((text) => STATEMENT_CREDIT_WORDS.test(text))
  ) {
    return { type: 'return', source: 'keyword' };
  }

  // Check for TRANSFERS before investments
  const matchesTransferPattern = texts.some((text) =>
    transferPatterns.some((pattern) => pattern.test(text)),
  );
  if (matchesTransferPattern) return { type: 'transfer', source: 'keyword' };

  // A betting site is spending going in and a return coming out, whatever category Plaid chose.
  if (isGamblingOperator(texts)) return { type: amount < 0 ? 'return' : 'expense', source: 'keyword' };

  // Plaid says it's spending and nothing says money moved between accounts. Money coming
  // in against a spending category is a refund.
  if (hasSpendingCategory) return { type: amount < 0 ? 'return' : 'expense', source: 'plaid' };

  // Check for INVESTMENTS (after transfers ruled out)
  const matchesInvestmentPattern = texts.some((text) =>
    INVESTMENT_PATTERNS.some((pattern) => pattern.test(text)),
  );
  // Money arriving in a cash account from a brokerage (selling shares, moving cash out) is the
  // user's own money changing accounts, not a new investment.
  const fromBrokerageToCash = amount < 0 && isCashAccount(accountType);
  if (matchesInvestmentPattern) return { type: fromBrokerageToCash ? 'transfer' : 'investment', source: 'keyword' };

  // Check Plaid's personal_finance_category
  const pfcPrimary = plaidPFC?.primary;
  const pfcDetailed = plaidPFC?.detailed;

  // Check if it's an investment based on Plaid's detailed category. A pension is income even
  // though its detailed category (INCOME_RETIREMENT_PENSION) mentions retirement.
  if (
    pfcDetailed?.includes('INVESTMENT') ||
    (pfcDetailed?.includes('RETIREMENT') && pfcPrimary !== 'INCOME')
  ) {
    return { type: fromBrokerageToCash ? 'transfer' : 'investment', source: 'plaid' };
  }

  // A Venmo account's ordinary P2P activity carries the same TRANSFER_IN/TRANSFER_OUT primary as
  // an actual account-to-account transfer — Plaid can't tell them apart. Only a successful
  // settlement match (venmo-settlement-reconciliation.ts) should make a Venmo transaction a
  // `transfer`; letting this generic PFC check do it here would hide every *unmatched* Venmo
  // payment from spend totals permanently, since nothing else re-detects its type afterward.
  if (pfcPrimary && TRANSFER_PFC_PRIMARY_PATTERN.test(pfcPrimary) && !isVenmo) return { type: 'transfer', source: 'plaid' };

  if (pfcPrimary === 'INCOME') {
    // A credit card never receives income. Money arriving on one is the bank paying the
    // card (Plaid sometimes tags that INCOME, e.g. "Payment - Bilt Housing" as
    // INCOME_RENTAL), which is a transfer between the user's own accounts.
    return { type: isCreditCardAccount(accountType) && amount < 0 ? 'transfer' : 'income', source: 'plaid' };
  }

  // Money coming in with no other signal is a return; money going out is an expense.
  return { type: amount < 0 ? 'return' : 'expense', source: 'sign' };
};

/** The type alone, for callers that do not record why. */
export const detectTransactionType = (
  amount: number,
  texts: string[],
  plaidPFC?: PlaidPFC | null,
  accountType?: string | null,
  isVenmo?: boolean,
): TransactionType =>
  detectTransactionTypeWithSource(amount, texts, plaidPFC, accountType, isVenmo).type;
