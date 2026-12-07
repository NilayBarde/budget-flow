export type TransactionType = 'income' | 'expense' | 'transfer' | 'investment' | 'return';

/** Why a transaction's type is shown for review (see server/src/services/type-review.ts). */
export type TypeReviewReason = 'sign' | 'keyword_vs_plaid' | 'plaid_unsure';

/** A row that could be the other side of a transfer (server/src/services/transfer-pairs.ts). */
export interface PairCandidate {
  id: string;
  date: string;
  amount: number;
  description: string;
  accountName: string | null;
  isPartner: boolean;
  pairedElsewhere: boolean;
}

export interface TypeReviewItem {
  id: string;
  date: string;
  amount: number;
  description: string;
  accountName: string | null;
  transactionType: TransactionType;
  reason: TypeReviewReason;
  plaidPrimary: string | null;
}

export interface Account {
  id: string;
  user_id: string;
  plaid_item_id: string;
  plaid_account_id?: string | null;
  institution_name: string;
  account_name: string;
  account_type: string;
  historical_sync_complete?: boolean;
  current_balance?: number | null;
  exclude_from_investments?: boolean;
  investment_exclusion_note?: string | null;
  last_csv_import_at?: string | null;
  needs_reauth?: boolean;
  reauth_detected_at?: string | null;
  last_synced_at?: string | null;
  last_sync_error?: string | null;
  last_sync_error_at?: string | null;
  /** Set when this account's Plaid connection has had no transactions in 60 days (server decides) */
  idle?: { last_activity: string | null; updates_balances: boolean } | null;
  idle_snoozed_until?: string | null;
  created_at: string;
}

export interface SyncHealthAccount {
  id: string;
  institution_name: string;
  account_name: string;
  account_type: string;
  needs_reauth: boolean;
  reauth_detected_at: string | null;
  last_synced_at: string | null;
  last_sync_error?: string | null;
  last_sync_error_at?: string | null;
}

export interface SyncHealth {
  healthy: boolean;
  staleDays: number;
  investmentStaleDays: number;
  needs_reauth: SyncHealthAccount[];
  /** Accounts whose last sync failed for a reason other than needing a reconnect. */
  failing?: SyncHealthAccount[];
  stale: SyncHealthAccount[];
}

// A merchant rule: what the user told the app a merchant is. It decides the category and type of that
// merchant's future transactions, and the name shown for it.
export interface MerchantRule {
  id: string;
  original_name: string;
  display_name: string;
  default_category_id: string | null;
  default_transaction_type: TransactionType | null;
  created_at?: string;
}

export interface PlaidPFC {
  primary?: string;
  detailed?: string;
}

export interface Transaction {
  id: string;
  account_id: string;
  plaid_transaction_id: string | null;
  amount: number;
  date: string;
  merchant_name: string;
  original_description: string | null;  // Full description from bank/Plaid
  merchant_display_name: string | null;
  category_id: string | null;
  transaction_type: TransactionType;
  is_split: boolean;
  /** The user said this should stay whole, so it no longer shows under "Possible missed splits". */
  split_dismissed?: boolean;
  /** Linked to the split(s) it repays, so it counts as a transfer instead of a return. */
  is_venmo_settlement?: boolean;
  /** For a linked repayment: the purchases it repays, oldest first. */
  repays?: string[];
  /** Set on a row a repayment link created (extra over the bill, or what the user owed back). */
  settlement_extra_of?: string | null;
  /** The other side of a move between the user's own accounts. */
  paired_transaction_id?: string | null;
  parent_transaction_id: string | null;
  is_recurring: boolean;
  needs_review: boolean;  // Flag for transactions that need manual categorization
  pending: boolean;  // Transaction is pending (not yet posted)
  plaid_category: PlaidPFC | null;  // Plaid's personal_finance_category
  notes: string | null;
  created_at: string;
  // Joined fields
  account?: Account;
  category?: Category;
  tags?: Tag[];
  splits?: TransactionSplit[];
}

export interface Category {
  id: string;
  name: string;
  icon: string;
  color: string;
  is_default: boolean;
}

export interface BudgetGoal {
  id: string;
  category_id: string;
  month: number;
  year: number;
  limit_amount: number;
  created_at: string;
  // Joined fields
  category?: Category;
  spent?: number;
}

export interface TransactionSplit {
  id: string;
  parent_transaction_id: string;
  amount: number;
  description: string;
  is_my_share: boolean;  // Only splits marked as my_share count toward totals
  created_at: string;
}

export interface PendingVenmoSettlement {
  splitId: string;
  transactionId: string;
  /** The parent transaction's merchant_display_name/merchant_name. */
  description: string;
  /** The split's own label ("Matt V", "Other"). */
  splitDescription: string | null;
  date: string;
  remainingAmount: number;
}

/** An incoming person-to-person payment that may repay a split and has not been linked or dismissed. */
export interface UnreviewedRepayment {
  id: string;
  date: string;
  /** Negative: money in. */
  amount: number;
  merchantName: string;
  sender: string | null;
}

export interface RepaymentSuggestion {
  splitId: string;
  transactionId: string;
  purchaseDescription: string;
  splitDescription: string | null;
  date: string;
  remainingAmount: number;
  /** The user's own share of the purchase, or null when it has no single "Your portion" split. */
  myShareAmount: number | null;
  namesSender: boolean;
  exactAmount: boolean;
  withinWindow: boolean;
}

export interface RepaymentAllocation {
  splitId: string;
  amount: number;
  /** They still owe the rest; the split stays open at its size. */
  stillOwesRest?: boolean;
}

export interface RepaymentSplitChange {
  splitId: string;
  parentTransactionId: string;
  from: number;
  to: number;
}

export interface RepaymentPlan {
  settlements: { split_id: string; amount: number; amount_adjustment: number; my_share_split_id: string | null }[];
  splitChanges: RepaymentSplitChange[];
  /** Paid beyond the whole purchase; recorded as a separate income transaction. */
  extraIncome: number;
  /** What the user owed the payer and was netted out; recorded as a separate expense. */
  owedToPayer: number;
}

/** What the user owed the payer, subtracted from the payment, and the category it was spent on. */
export interface OwedToPayer {
  amount: number;
  categoryId: string | null;
}

export interface PaybackGuess {
  splitId: string;
  transactionId: string;
  purchaseDescription: string;
  splitDescription: string | null;
  remainingAmount: number;
  /** Safe to confirm in one tap: the split names the sender and owes exactly the payment. */
  confident: boolean;
}

export interface PaybackToMatch extends UnreviewedRepayment {
  guess: PaybackGuess | null;
}

export interface SplitRepayment {
  settlementId: string;
  splitId: string;
  amount: number;
  /** null for cash. */
  venmoTransactionId: string | null;
  description: string | null;
  date: string | null;
}

export interface Tag {
  id: string;
  name: string;
  color: string;
  created_at: string;
}

export interface TransactionTag {
  transaction_id: string;
  tag_id: string;
}

export interface RecurringTransaction {
  id: string;
  merchant_display_name: string;
  average_amount: number;
  frequency: 'weekly' | 'monthly' | 'yearly';
  last_seen: string;
  is_active: boolean;
  source?: 'manual' | 'detected';
  user_hidden?: boolean;
  offset_merchant_name?: string | null;
  offset_monthly_amount?: number | null;
  created_at: string;
}

// Subscription overview (net-of-credits view)
export interface RecurringOverviewCharge {
  id: string;
  merchant: string;
  frequency: 'weekly' | 'monthly' | 'yearly';
  average_amount: number;
  monthly_amount: number;
  source: 'manual' | 'detected';
  last_seen: string;
  offset_merchant_name: string | null;
  offset_monthly_amount: number | null;
  net_monthly: number;
}

export interface RecurringOverviewCredit {
  merchant: string;
  frequency: 'weekly' | 'monthly' | 'yearly';
  monthly_amount: number;
}

export interface RecurringOverviewCard {
  account_name: string;
  fee_annual: number;
  credits_12mo: number;
  net_annual: number;
  covered: boolean;
}

export interface RecurringOverview {
  charges: RecurringOverviewCharge[];
  credits: RecurringOverviewCredit[];
  cards: RecurringOverviewCard[];
  summary: {
    gross_monthly: number;
    credits_monthly: number;
    net_monthly: number;
  };
}

export interface MonthlyStats {
  month: number;
  year: number;
  total_spent: number;
  total_income: number;
  total_invested: number;
  pending_spent: number;
  by_category: { category: Category; amount: number }[];
}

export interface YearlyStats {
  year: number;
  monthly_totals: { month: number; spent: number; income: number; invested: number }[];
  category_totals: { category: Category; amount: number }[];
  top_merchants: InsightsTopMerchant[];
  total_spent: number;
  total_income: number;
  total_invested: number;
}

// Insights types
export interface InsightsCategoryTrend {
  categoryId: string;
  categoryName: string;
  categoryColor: string;
  months: { month: number; year: number; amount: number }[];
}

export interface InsightsTopMerchant {
  merchantName: string;
  totalSpent: number;
  transactionCount: number;
  avgTransaction: number;
  lastDate: string;
}

export interface InsightsSpendingVelocity {
  daysElapsed: number;
  daysInMonth: number;
  spentSoFar: number;
  projectedTotal: number;
  lastMonthTotal: number;
  dailyAverage: number;
  expectedFixedCosts: number;
  recurringSpent: number;
  variableSpent: number;
  /** Fixed costs still due this month. */
  remainingFixed: number;
  /** Variable spending so far plus the remaining days at the daily rate. */
  projectedVariable: number;
  excludedOutlierAmount: number;
}

export interface InsightsMonthOverMonth {
  currentMonth: { month: number; year: number; spent: number; income: number; net: number };
  previousMonth: { month: number; year: number; spent: number; income: number; net: number };
  spentChangePercent: number;
  incomeChangePercent: number;
}

export interface InsightsTopCategory {
  categoryId: string;
  categoryName: string;
  categoryColor: string;
  totalSpent: number;
  transactionCount: number;
}

export interface InsightsData {
  categoryTrends: InsightsCategoryTrend[];
  topCategories: InsightsTopCategory[];
  spendingVelocity: InsightsSpendingVelocity;
  monthOverMonth: InsightsMonthOverMonth;
}

export interface PlaidLinkToken {
  link_token: string;
  expiration: string;
}

export type TransactionFilters = {
  month?: number;
  year?: number;
  account_id?: string;
  category_id?: string;
  tag_id?: string;
  search?: string;
  is_recurring?: boolean;
  transaction_type?: TransactionType;
  needs_review?: boolean;
  date?: string; // exact date filter, YYYY-MM-DD
};

// Investment types
export interface AccountSummary {
  id: string;
  name: string;
  type: string;
  balance: number | null;
  isInvestment: boolean;
  isLiability: boolean;
  excluded: boolean;
}

export interface InvestmentSummary {
  investments: {
    totalValue: number;
    accountCount: number;
  };
  cash: {
    totalAssets: number;
    totalLiabilities: number;
    netBalance: number;
    assetAccountCount: number;
    liabilityAccountCount: number;
  };
  netWorth: number;
  accounts: AccountSummary[];
}
