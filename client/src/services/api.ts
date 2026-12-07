import { API_BASE_URL } from '../utils/constants';
import type {
  Account,
  Transaction,
  Category,
  BudgetGoal,
  Tag,
  RecurringTransaction,
  RecurringOverview,
  MonthlyStats,
  YearlyStats,
  TransactionFilters,
  PlaidLinkToken,
  TransactionSplit,
  PendingVenmoSettlement,
  OwedToPayer,
  PaybackToMatch,
  TypeReviewItem,
  PairCandidate,
  RepaymentAllocation,
  RepaymentPlan,
  RepaymentSuggestion,
  SplitRepayment,
  UnreviewedRepayment,
  InvestmentSummary,
  InsightsData,
  SyncHealth,
  MerchantRule,
} from '../types';

const fetchApi = async <T>(
  endpoint: string,
  options: RequestInit = {}
): Promise<T> => {
  const response = await fetch(`${API_BASE_URL}${endpoint}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...options.headers,
    },
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({ message: 'Request failed' }));
    throw new Error(error.message || 'Request failed');
  }

  // Handle empty responses (e.g., 201 Created with no body, 204 No Content)
  const contentType = response.headers.get('content-type');
  const contentLength = response.headers.get('content-length');

  if (
    response.status === 204 ||
    contentLength === '0' ||
    (contentType && !contentType.includes('application/json'))
  ) {
    return undefined as T;
  }

  // Check if there's actually content to parse
  const text = await response.text();
  if (!text || text.trim() === '') {
    return undefined as T;
  }

  try {
    return JSON.parse(text) as T;
  } catch (e) {
    // If parsing fails, return undefined for void responses
    return undefined as T;
  }
};

// Types for CSV import
export interface CsvPreviewTransaction {
  date: string;
  description: string;
  amount: number;
  extendedDetails?: string;
  transactionType: 'income' | 'expense' | 'transfer' | 'investment' | 'return';
  categoryName: string | null;
  needsReview: boolean;
  hash: string;
  isDuplicate: boolean;
}

export interface CsvPreviewResponse {
  success: boolean;
  format: string;
  totalRows: number;
  transactions: CsvPreviewTransaction[];
  duplicateCount: number;
  newCount: number;
}

export interface CsvImportResponse {
  success: boolean;
  imported: number;
  skipped: number;
  errors: string[];
  importId?: string;
}

export interface CsvImportRecord {
  id: string;
  account_id: string;
  file_name: string;
  transaction_count: number;
  created_at: string;
}

export interface CreateManualAccountData {
  institution_name: string;
  account_name: string;
  account_type: string;
  current_balance?: number;
}

// Accounts
export const getAccounts = () => fetchApi<Account[]>('/accounts');

export const getSyncHealth = () => fetchApi<SyncHealth>('/accounts/sync-health');

export const createManualAccount = (data: CreateManualAccountData) =>
  fetchApi<Account>('/accounts/manual', {
    method: 'POST',
    body: JSON.stringify(data),
  });

export const createPlaidLinkToken = (redirectUri?: string) =>
  fetchApi<PlaidLinkToken>('/plaid/create-link-token', {
    method: 'POST',
    body: JSON.stringify({ redirect_uri: redirectUri }),
  });

export const createPlaidUpdateLinkToken = (accountId: string, redirectUri?: string) =>
  fetchApi<PlaidLinkToken>('/plaid/create-update-link-token', {
    method: 'POST',
    body: JSON.stringify({ account_id: accountId, redirect_uri: redirectUri }),
  });

export const exchangePlaidToken = (publicToken: string, metadata: unknown) =>
  fetchApi<Account>('/plaid/exchange-token', {
    method: 'POST',
    body: JSON.stringify({ public_token: publicToken, metadata }),
  });

type PlaidLinkEventPayload = {
  event_name: string;
  error?: unknown;
  metadata?: unknown;
  link_session_id?: string | null;
  url?: string;
  user_agent?: string;
};

export const logPlaidLinkEvent = (payload: PlaidLinkEventPayload) =>
  fetchApi<void>('/plaid/log-link-event', {
    method: 'POST',
    body: JSON.stringify(payload),
  });

export const syncAccount = (accountId: string) =>
  fetchApi<{ synced: number }>(`/accounts/${accountId}/sync`, { method: 'POST' });

export const deleteAccount = (accountId: string) =>
  fetchApi<void>(`/accounts/${accountId}`, { method: 'DELETE' });

export interface DisconnectAccountResult {
  /** Every account on the bank connection, all now manual */
  disconnected: string[];
}

export const snoozeIdleConnection = (accountId: string) =>
  fetchApi<{ idle_snoozed_until: string }>(`/accounts/${accountId}/snooze-idle`, { method: 'POST' });

export const disconnectAccount = (accountId: string) =>
  fetchApi<DisconnectAccountResult>(`/accounts/${accountId}/disconnect`, { method: 'POST' });

export interface UpdateAccountData {
  account_name?: string;
  account_type?: string;
  current_balance?: number;
}

export const updateAccount = (accountId: string, data: UpdateAccountData) =>
  fetchApi<Account>(`/accounts/${accountId}`, {
    method: 'PATCH',
    body: JSON.stringify(data),
  });

export interface RefreshAccountsResponse {
  message: string;
  created: Array<{ id: string; name: string; type: string }>;
  updated: string[];
  total_new: number;
  total_updated: number;
}

export const refreshAccounts = (accountId: string) =>
  fetchApi<RefreshAccountsResponse>(`/accounts/${accountId}/refresh-accounts`, { method: 'POST' });

// Transactions
export const getTransactions = (filters: TransactionFilters = {}) => {
  const params = new URLSearchParams();
  Object.entries(filters).forEach(([key, value]) => {
    if (value !== undefined && value !== '') {
      params.append(key, String(value));
    }
  });
  return fetchApi<Transaction[]>(`/transactions?${params.toString()}`);
};


export const getSimilarTransactionsCount = (merchantName: string, excludeId?: string) => {
  const params = new URLSearchParams();
  if (excludeId) {
    params.append('excludeId', excludeId);
  }
  const queryString = params.toString();
  return fetchApi<{ count: number }>(
    `/transactions/similar/${encodeURIComponent(merchantName)}/count${queryString ? `?${queryString}` : ''}`
  );
};

export const getSimilarTransactions = (merchantName: string, excludeId?: string) => {
  const params = new URLSearchParams();
  if (excludeId) {
    params.append('excludeId', excludeId);
  }
  const queryString = params.toString();
  return fetchApi<Transaction[]>(
    `/transactions/similar/${encodeURIComponent(merchantName)}${queryString ? `?${queryString}` : ''}`
  );
};

export const updateTransaction = (id: string, data: Partial<Transaction>, applyToAll = false) =>
  fetchApi<Transaction>(`/transactions/${id}${applyToAll ? '?applyToAll=true' : ''}`, {
    method: 'PATCH',
    body: JSON.stringify(data),
  });

export const deleteTransaction = (id: string) =>
  fetchApi<void>(`/transactions/${id}`, { method: 'DELETE' });

// Duplicate detection
export interface DuplicateTransaction {
  id: string;
  merchant_name: string;
  merchant_display_name: string | null;
  transaction_type: string;
  import_id: string | null;
  created_at: string;
}

export interface DuplicateGroup {
  count: number;
  date: string;
  amount: number;
  merchant: string;
  accountName: string;
  transactions: DuplicateTransaction[];
}

export interface DuplicatesResponse {
  totalGroups: number;
  totalDuplicates: number;
  groups: DuplicateGroup[];
}

export const getDuplicates = () =>
  fetchApi<DuplicatesResponse>('/transactions/duplicates');

export const bulkDeleteTransactions = (transactionIds: string[]) =>
  fetchApi<{ deleted: number }>('/transactions/bulk/delete', {
    method: 'POST',
    body: JSON.stringify({ transactionIds }),
  });

// Transaction Splits
export const createSplit = (transactionId: string, splits: Omit<TransactionSplit, 'id' | 'parent_transaction_id' | 'created_at'>[]) =>
  fetchApi<TransactionSplit[]>(`/transactions/${transactionId}/splits`, {
    method: 'POST',
    body: JSON.stringify({ splits }),
  });

export const deleteSplits = (transactionId: string) =>
  fetchApi<void>(`/transactions/${transactionId}/splits`, { method: 'DELETE' });

export const addSplitPerson = (transactionId: string, name: string, amount: number) =>
  fetchApi<TransactionSplit>(`/transactions/${transactionId}/splits/people`, {
    method: 'POST',
    body: JSON.stringify({ name, amount }),
  });

// Venmo settlements
export const getPendingVenmoSettlements = () => fetchApi<PendingVenmoSettlement[]>('/venmo-settlements/pending');

export const getUnreviewedRepayments = () => fetchApi<UnreviewedRepayment[]>('/venmo-settlements/unreviewed');

export const getRepaymentSuggestions = (paymentId: string) =>
  fetchApi<RepaymentSuggestion[]>(`/venmo-settlements/${paymentId}/suggestions`);

export const ignorePaybackSender = (sender: string) =>
  fetchApi<string[]>('/venmo-settlements/ignored-senders', {
    method: 'POST',
    body: JSON.stringify({ sender, ignored: true }),
  });

export const getPaybackInbox = () => fetchApi<PaybackToMatch[]>('/venmo-settlements/inbox');

export const getTypeReview = () => fetchApi<TypeReviewItem[]>('/type-review');

export const getPairCandidates = (id: string) => fetchApi<PairCandidate[]>(`/transfer-pairs/${id}/candidates`);

export const pairTransfer = (id: string, partnerId: string) =>
  fetchApi<{ ok: true }>(`/transfer-pairs/${id}`, { method: 'POST', body: JSON.stringify({ partnerId }) });

export const markExternalTransfer = (id: string) =>
  fetchApi<{ ok: true }>(`/transfer-pairs/${id}`, { method: 'POST', body: JSON.stringify({ external: true }) });

export const unpairTransfer = (id: string) =>
  fetchApi<{ ok: true }>(`/transfer-pairs/${id}`, { method: 'DELETE' });

export const confirmTransactionType = (id: string) =>
  fetchApi<{ ok: true }>(`/type-review/${id}/confirm`, { method: 'POST' });

export const previewRepaymentLink = (paymentId: string, allocations: RepaymentAllocation[], owed?: OwedToPayer) =>
  fetchApi<RepaymentPlan>(`/venmo-settlements/${paymentId}/preview`, {
    method: 'POST',
    body: JSON.stringify(owed ? { allocations, owed } : { allocations }),
  });

export const linkVenmoSettlement = (paymentId: string, allocations: RepaymentAllocation[], owed?: OwedToPayer) =>
  fetchApi<RepaymentPlan>(`/venmo-settlements/${paymentId}/link`, {
    method: 'POST',
    body: JSON.stringify(owed ? { allocations, owed } : { allocations }),
  });

export const unlinkVenmoSettlement = (paymentId: string) =>
  fetchApi<void>(`/venmo-settlements/${paymentId}`, { method: 'DELETE' });

export const dismissRepayment = (paymentId: string) =>
  fetchApi<void>(`/venmo-settlements/${paymentId}/dismiss`, { method: 'POST' });

export const getRepaymentsForTransaction = (transactionId: string) =>
  fetchApi<SplitRepayment[]>(`/venmo-settlements/transactions/${transactionId}/repayments`);

export const previewCashRepayment = (allocation: RepaymentAllocation) =>
  fetchApi<RepaymentPlan>('/venmo-settlements/cash/preview', {
    method: 'POST',
    body: JSON.stringify({ allocations: [allocation] }),
  });

export const recordCashRepayment = (allocation: RepaymentAllocation) =>
  fetchApi<RepaymentPlan>('/venmo-settlements/cash', {
    method: 'POST',
    body: JSON.stringify({ allocations: [allocation] }),
  });

export const removeCashRepayment = (settlementId: string) =>
  fetchApi<void>(`/venmo-settlements/cash/${settlementId}`, { method: 'DELETE' });

// Categories
export const getCategories = () => fetchApi<Category[]>('/categories');

export const createCategory = (data: Omit<Category, 'id' | 'is_default'>) =>
  fetchApi<Category>('/categories', {
    method: 'POST',
    body: JSON.stringify(data),
  });

export const updateCategory = (id: string, data: Partial<Category>) =>
  fetchApi<Category>(`/categories/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(data),
  });

export const deleteCategory = (id: string) =>
  fetchApi<void>(`/categories/${id}`, { method: 'DELETE' });

// Merchant rules
export const getMerchantRules = () => fetchApi<MerchantRule[]>('/merchant-mappings');

export const deleteMerchantRule = (id: string) =>
  fetchApi<void>(`/merchant-mappings/${id}`, { method: 'DELETE' });

// Budget Goals
export const getBudgetGoals = (month: number, year: number) =>
  fetchApi<BudgetGoal[]>(`/budget-goals?month=${month}&year=${year}`);

export const createBudgetGoal = (data: Omit<BudgetGoal, 'id' | 'created_at' | 'category' | 'spent'>, skipExisting = false) =>
  fetchApi<BudgetGoal>(`/budget-goals${skipExisting ? '?skipExisting=true' : ''}`, {
    method: 'POST',
    body: JSON.stringify(data),
  });

export const updateBudgetGoal = (id: string, data: Partial<BudgetGoal>) =>
  fetchApi<BudgetGoal>(`/budget-goals/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(data),
  });

export const deleteBudgetGoal = (id: string) =>
  fetchApi<void>(`/budget-goals/${id}`, { method: 'DELETE' });

// Tags
export const getTags = () => fetchApi<Tag[]>('/tags');

export const createTag = (data: Omit<Tag, 'id' | 'created_at'>) =>
  fetchApi<Tag>('/tags', {
    method: 'POST',
    body: JSON.stringify(data),
  });

export const updateTag = (id: string, data: Partial<Tag>) =>
  fetchApi<Tag>(`/tags/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(data),
  });

export const deleteTag = (id: string) =>
  fetchApi<void>(`/tags/${id}`, { method: 'DELETE' });

export const addTagToTransaction = (transactionId: string, tagId: string) =>
  fetchApi<void>(`/transactions/${transactionId}/tags/${tagId}`, { method: 'POST' });

export const removeTagFromTransaction = (transactionId: string, tagId: string) =>
  fetchApi<void>(`/transactions/${transactionId}/tags/${tagId}`, { method: 'DELETE' });

export const bulkAddTagToTransactions = (transactionIds: string[], tagId: string) =>
  fetchApi<{ added: number; skipped: number }>('/transactions/bulk/tags', {
    method: 'POST',
    body: JSON.stringify({ transactionIds, tagId }),
  });

export const bulkSetCategory = (transactionIds: string[], categoryId: string) =>
  fetchApi<{ updated: number }>('/transactions/bulk/category', {
    method: 'POST',
    body: JSON.stringify({ transactionIds, categoryId }),
  });

export const bulkSplitTransactions = (transactionIds: string[], numPeople: number) =>
  fetchApi<{ split: number; skipped: number }>('/transactions/bulk/splits', {
    method: 'POST',
    body: JSON.stringify({ transactionIds, numPeople }),
  });

// Data export
export interface ExportPayload {
  exported_at: string;
  version: number;
  data: Record<string, unknown[]>;
}

export const exportAllData = () => fetchApi<ExportPayload>('/export');

// Recurring Transactions
export const getRecurringTransactions = () =>
  fetchApi<RecurringTransaction[]>('/recurring-transactions');

export const getRecurringOverview = () =>
  fetchApi<RecurringOverview>('/recurring-transactions/overview');

export const deleteRecurringTransaction = (id: string) =>
  fetchApi<void>(`/recurring-transactions/${id}`, { method: 'DELETE' });

// Stats
export const getMonthlyStats = (month: number, year: number) =>
  fetchApi<MonthlyStats>(`/stats/monthly?month=${month}&year=${year}`);

export const getYearlyStats = (year: number) =>
  fetchApi<YearlyStats>(`/stats/yearly?year=${year}`);

export const getInsights = () =>
  fetchApi<InsightsData>('/stats/insights');

// CSV Import
export const previewCsvImport = async (accountId: string, file: File): Promise<CsvPreviewResponse> => {
  const formData = new FormData();
  formData.append('file', file);

  const response = await fetch(`${API_BASE_URL}/csv-import/${accountId}/preview`, {
    method: 'POST',
    body: formData,
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({ message: 'Preview failed' }));
    throw new Error(error.message || 'Preview failed');
  }

  return response.json();
};

export const importCsv = async (
  accountId: string,
  file: File,
  skipDuplicates = true
): Promise<CsvImportResponse> => {
  const formData = new FormData();
  formData.append('file', file);
  formData.append('skipDuplicates', String(skipDuplicates));

  const response = await fetch(`${API_BASE_URL}/csv-import/${accountId}/import`, {
    method: 'POST',
    body: formData,
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({ message: 'Import failed' }));
    throw new Error(error.message || 'Import failed');
  }

  return response.json();
};

export const getCsvImports = (accountId: string) =>
  fetchApi<CsvImportRecord[]>(`/csv-import/${accountId}/imports`);

export const deleteCsvImport = (importId: string) =>
  fetchApi<void>(`/csv-import/imports/${importId}`, { method: 'DELETE' });

export const backfillCsvReferences = async (
  accountId: string,
  file: File,
): Promise<{ success: boolean; updated: number; skipped: number; total: number }> => {
  const formData = new FormData();
  formData.append('file', file);

  const response = await fetch(`${API_BASE_URL}/csv-import/${accountId}/backfill-references`, {
    method: 'POST',
    body: formData,
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({ message: 'Backfill failed' }));
    throw new Error(error.message || 'Backfill failed');
  }

  return response.json();
};

// App Settings
export const getAppSettings = () =>
  fetchApi<Record<string, string>>('/settings');

export const updateAppSetting = (key: string, value: string) =>
  fetchApi<{ key: string; value: string; updated_at: string }>(`/settings/${key}`, {
    method: 'PUT',
    body: JSON.stringify({ value }),
  });

// Estimated Income
export const getEstimatedIncome = () =>
  fetchApi<{ estimated_monthly_income: number; months_sampled: number }>('/stats/estimated-income');

// Investments


export const getInvestmentSummary = () =>
  fetchApi<InvestmentSummary>('/investments/summary');

export const toggleAccountInvestmentExclusion = (
  accountId: string,
  excludeFromInvestments: boolean,
  exclusionNote?: string
) =>
  fetchApi<Account>(`/investments/accounts/${accountId}/exclude`, {
    method: 'PATCH',
    body: JSON.stringify({
      exclude_from_investments: excludeFromInvestments,
      investment_exclusion_note: exclusionNote
    }),
  });
