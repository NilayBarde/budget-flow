import { useState, useCallback, useMemo, useEffect } from 'react';
import { useSearchParams } from 'react-router-dom';
import { CheckSquare, X, Copy } from 'lucide-react';
import { TransactionList, TransactionFilters, EditTransactionModal, SplitTransactionModal, BulkSplitModal, BulkActionBar, DuplicateReviewModal } from '../components/transactions';
import { LinkRepaymentModal, PurchaseRepaymentsModal } from '../components/repayments';
import { Button, ErrorState } from '../components/ui';
import { useTransactions, useAccounts, useCategories, useTags, useBulkAddTagToTransactions, useBulkSetCategory, useDeleteTransaction, useBulkDeleteTransactions, useExpectedIncome, useDebouncedValue, usePrefetchAdjacentMonths, useMonthNavigation, usePendingVenmoSettlements } from '../hooks';
import type { Category, Transaction, TransactionFilters as Filters, TransactionType } from '../types';
import { computeTransactionTotals, filterByType } from '../utils/transactionTotals';
import { monthFromSearchParams } from '../utils/month';
import { sortTransactions, filterByAmountRange, type TransactionSortOption } from '../utils/transactionSort';

type TypeFilter = TransactionType | 'all';

const TYPE_TABS: { id: TypeFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'expense', label: 'Expenses' },
  { id: 'return', label: 'Returns' },
  { id: 'income', label: 'Income' },
  { id: 'investment', label: 'Investments' },
  { id: 'transfer', label: 'Transfers' },
];

export const Transactions = () => {
  const { currentDate, setCurrentDate } = useMonthNavigation();
  const { month, year } = currentDate;
  const [searchParams, setSearchParams] = useSearchParams();

  // Build initial filters from URL search params (e.g. ?date=2026-02-07),
  // falling back to the month selected on the other pages.
  const [filters, setFilters] = useState<Filters>(() => {
    // An invalid link yields null and falls back to the selected month.
    return monthFromSearchParams(searchParams) ?? { month, year };
  });
  // Keep the shared month in step with this page (month arrows, a picked date, or a
  // ?date= link), so the other pages open on the month you were last looking at.
  const filterMonth = filters.month;
  const filterYear = filters.year;
  useEffect(() => {
    if (!filterMonth || !filterYear) return;
    setCurrentDate((prev) => (
      prev.month === filterMonth && prev.year === filterYear ? prev : { month: filterMonth, year: filterYear }
    ));
  }, [filterMonth, filterYear, setCurrentDate]);
  const [typeFilter, setTypeFilter] = useState<TypeFilter>('all');
  const [sort, setSort] = useState<TransactionSortOption>('date_desc');
  // Amount range filter, kept as raw input strings so partial typing works
  const [minAmount, setMinAmount] = useState('');
  const [maxAmount, setMaxAmount] = useState('');

  // Sync URL search params when date filter changes
  useEffect(() => {
    if (filters.date) {
      setSearchParams({ date: filters.date }, { replace: true });
    } else {
      searchParams.delete('date');
      setSearchParams(searchParams, { replace: true });
    }
  }, [filters.date]); // eslint-disable-line react-hooks/exhaustive-deps
  const [editingTransaction, setEditingTransaction] = useState<Transaction | null>(null);
  const [splittingTransaction, setSplittingTransaction] = useState<Transaction | null>(null);
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [addedTagIds, setAddedTagIds] = useState<Set<string>>(new Set());
  const [appliedCategory, setAppliedCategory] = useState<Category | null>(null);
  const [showBulkSplitModal, setShowBulkSplitModal] = useState(false);
  // A split purchase opens its repayments; an incoming payment opens what it repays.
  const [repaymentsFor, setRepaymentsFor] = useState<Transaction | null>(null);
  const [showDuplicates, setShowDuplicates] = useState(false);

  // Debounce only the query key: the search input itself stays a controlled
  // component updating filters.search per keystroke, but requests coalesce.
  const debouncedSearch = useDebouncedValue(filters.search, 300);
  const effectiveFilters = useMemo(
    () => ({ ...filters, search: debouncedSearch || undefined }),
    [filters, debouncedSearch]
  );

  // Single month fetch: type tabs filter client-side (instant, no network)
  // and the header totals share the same dataset.
  const { data: allTransactions, isLoading, isPlaceholderData, isError, refetch } = useTransactions(effectiveFilters);

  // Warm the cache for the neighboring months so prev/next paints instantly
  usePrefetchAdjacentMonths(filters.month, filters.year);

  const transactions = useMemo(
    () => filterByType(allTransactions, typeFilter),
    [allTransactions, typeFilter]
  );

  // Apply client-side amount range filter and sorting to the loaded month
  const displayedTransactions = useMemo(() => {
    if (!transactions) return transactions;
    const min = minAmount !== '' ? Math.abs(parseFloat(minAmount)) : undefined;
    const max = maxAmount !== '' ? Math.abs(parseFloat(maxAmount)) : undefined;
    const filtered = filterByAmountRange(
      transactions,
      Number.isNaN(min) ? undefined : min,
      Number.isNaN(max) ? undefined : max
    );
    return sortTransactions(filtered, sort);
  }, [transactions, sort, minAmount, maxAmount]);
  const { data: accounts = [] } = useAccounts();
  const { data: categories = [] } = useCategories();
  const { data: tags = [] } = useTags();
  const bulkAddTag = useBulkAddTagToTransactions();
  const bulkSetCategory = useBulkSetCategory();
  const deleteTransactionMutation = useDeleteTransaction();
  const bulkDeleteMutation = useBulkDeleteTransactions();
  const { expectedIncome } = useExpectedIncome();
  const [deletingTransaction, setDeletingTransaction] = useState<Transaction | null>(null);
  const { data: pendingSettlements } = usePendingVenmoSettlements();
  const pendingSettlementAmountsByTransactionId = useMemo(() => {
    const map = new Map<string, number>();
    for (const s of pendingSettlements ?? []) {
      map.set(s.transactionId, (map.get(s.transactionId) ?? 0) + s.remainingAmount);
    }
    return map;
  }, [pendingSettlements]);

  const handleEdit = useCallback((transaction: Transaction) => {
    setEditingTransaction(transaction);
  }, []);

  const handleSplit = useCallback((transaction: Transaction) => {
    setSplittingTransaction(transaction);
  }, []);

  const handleDelete = useCallback((transaction: Transaction) => {
    setDeletingTransaction(transaction);
  }, []);

  const handleConfirmDelete = useCallback(async () => {
    if (!deletingTransaction) return;
    await deleteTransactionMutation.mutateAsync(deletingTransaction.id);
    setDeletingTransaction(null);
  }, [deletingTransaction, deleteTransactionMutation]);

  const handleCloseDelete = useCallback(() => {
    setDeletingTransaction(null);
  }, []);

  const handleBulkDelete = useCallback(async () => {
    if (selectedIds.size === 0) return;
    await bulkDeleteMutation.mutateAsync(Array.from(selectedIds));
    setSelectedIds(new Set());
    setAddedTagIds(new Set());
    setAppliedCategory(null);
    setSelectionMode(false);
  }, [selectedIds, bulkDeleteMutation]);

  const handleCloseEdit = useCallback(() => {
    setEditingTransaction(null);
  }, []);

  const handleCloseSplit = useCallback(() => {
    setSplittingTransaction(null);
  }, []);

  const toggleSelectionMode = useCallback(() => {
    setSelectionMode(prev => {
      if (prev) {
        setSelectedIds(new Set());
        setAddedTagIds(new Set());
        setAppliedCategory(null);
      }
      return !prev;
    });
  }, []);

  const handleSelectionChange = useCallback((ids: Set<string>) => {
    setSelectedIds(ids);
  }, []);

  const handleBulkAddTag = useCallback(async (tagId: string) => {
    if (selectedIds.size === 0) return;

    await bulkAddTag.mutateAsync({
      transactionIds: Array.from(selectedIds),
      tagId,
    });

    // Track that this tag was added (don't exit selection mode yet)
    setAddedTagIds(prev => new Set([...prev, tagId]));
  }, [selectedIds, bulkAddTag]);

  const handleBulkSetCategory = useCallback(async (categoryId: string) => {
    if (selectedIds.size === 0) return;

    await bulkSetCategory.mutateAsync({
      transactionIds: Array.from(selectedIds),
      categoryId,
    });

    setAppliedCategory(categories.find(c => c.id === categoryId) ?? null);
  }, [selectedIds, bulkSetCategory, categories]);

  const handleBulkDone = useCallback(() => {
    setSelectedIds(new Set());
    setAddedTagIds(new Set());
    setAppliedCategory(null);
    setSelectionMode(false);
  }, []);

  const handleCancelSelection = useCallback(() => {
    setSelectedIds(new Set());
    setAddedTagIds(new Set());
    setAppliedCategory(null);
    setSelectionMode(false);
  }, []);

  const handleBulkSplit = useCallback(() => {
    setShowBulkSplitModal(true);
  }, []);

  const handleCloseBulkSplit = useCallback(() => {
    setShowBulkSplitModal(false);
    // Exit selection mode after splitting
    setSelectedIds(new Set());
    setAddedTagIds(new Set());
    setAppliedCategory(null);
    setSelectionMode(false);
  }, []);

  // Calculate totals from ALL transactions for the month (not just the filtered tab)
  // so the header always shows the same numbers as the dashboard
  const totals = useMemo(() => computeTransactionTotals(allTransactions), [allTransactions]);

  return (
    <div className="space-y-4 md:space-y-6">
      {/* Header */}
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl md:text-3xl font-bold text-slate-100">Transactions</h1>
          {/* Desktop: single-line summary */}
          {/* Never render $0.00 totals for a failed load */}
          {isError ? (
            <p className="text-slate-400 mt-1 text-base">Totals unavailable</p>
          ) : (
          <>
          <p className="hidden sm:block text-slate-400 mt-1 text-base">
            <span>{displayedTransactions?.length || 0} transactions</span>
            <span> • </span>
            <span className="text-rose-400">-${(totals.expenses - totals.returns).toFixed(2)}</span>
            {totals.returns > 0 && (
              <span className="text-slate-500 ml-1">(${totals.returns.toFixed(2)} in returns)</span>
            )}
            <span className="text-emerald-400 ml-2">+${totals.income.toFixed(2)}</span>
            {expectedIncome > 0 && (
              <span className="text-slate-500"> of ${expectedIncome.toFixed(2)}</span>
            )}
            {totals.investments > 0 && (
              <span className="text-violet-400 ml-2">(${totals.investments.toFixed(2)} invested)</span>
            )}
            {totals.transfers > 0 && (
              <span className="text-slate-500 ml-2">(${totals.transfers.toFixed(2)} transfers)</span>
            )}
          </p>
          {/* Mobile: structured compact rows */}
          <div className="sm:hidden mt-1.5 text-xs text-slate-400 space-y-0.5">
            <p>{displayedTransactions?.length || 0} transactions</p>
            <div className="flex items-center gap-2 overflow-x-auto no-scrollbar whitespace-nowrap">
              <span className="text-rose-400">-${(totals.expenses - totals.returns).toFixed(2)}</span>
              {totals.returns > 0 && (
                <span className="text-slate-500">(${totals.returns.toFixed(2)} ret.)</span>
              )}
              <span className="text-emerald-400 ml-2">
                +${totals.income.toFixed(2)}
                {expectedIncome > 0 && (
                  <span className="text-slate-500"> / ${expectedIncome.toFixed(2)}</span>
                )}
              </span>
            </div>
          </div>
          </>
          )}
        </div>

        <div className="flex items-center gap-2 flex-shrink-0">
          {/* Find Duplicates */}
          <Button
            variant="secondary"
            size="sm"
            onClick={() => setShowDuplicates(true)}
            title="Find duplicate transactions"
            className="sm:!text-sm sm:!px-4 sm:!py-2"
          >
            <Copy className="h-4 w-4 sm:mr-2" />
            <span className="hidden sm:inline">Duplicates</span>
          </Button>

          {/* Selection Mode Toggle */}
          <Button
            variant={selectionMode ? 'primary' : 'secondary'}
            size="sm"
            onClick={toggleSelectionMode}
            className="sm:!text-sm sm:!px-4 sm:!py-2"
          >
            {selectionMode ? (
              <>
                <X className="h-4 w-4 mr-2" />
                Cancel
              </>
            ) : (
              <>
                <CheckSquare className="h-4 w-4 mr-2" />
                Select
              </>
            )}
          </Button>
        </div>
      </div>

      {/* Transaction Type Tabs - Horizontally scrollable on mobile */}
      <div className="scroll-x-mobile gap-1 md:gap-2 bg-midnight-800 rounded-xl p-1 md:w-fit">
        {TYPE_TABS.map((tab) => (
          <button
            key={tab.id}
            onClick={() => setTypeFilter(tab.id)}
            className={`flex-shrink-0 px-3 md:px-4 py-2 rounded-lg text-sm font-medium transition-colors whitespace-nowrap ${typeFilter === tab.id
              ? 'bg-primary-600 text-white'
              : 'text-slate-400 hover:text-slate-200 hover:bg-midnight-700 active:bg-midnight-600'
              }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      <TransactionFilters
        filters={filters}
        onFilterChange={setFilters}
        categories={categories}
        accounts={accounts}
        tags={tags}
        sort={sort}
        onSortChange={setSort}
        minAmount={minAmount}
        maxAmount={maxAmount}
        onAmountRangeChange={(min, max) => {
          setMinAmount(min);
          setMaxAmount(max);
        }}
      />

      {isError ? (
        <ErrorState
          onRetry={() => refetch()}
          description="Your transactions couldn't be loaded. Totals shown may be incomplete."
        />
      ) : (
      <TransactionList
        transactions={displayedTransactions}
        isLoading={isLoading}
        isPlaceholderData={isPlaceholderData}
        onEdit={handleEdit}
        onSplit={handleSplit}
        onDelete={handleDelete}
        selectedIds={selectedIds}
        onSelectionChange={handleSelectionChange}
        selectionMode={selectionMode}
        pendingSettlementAmountsByTransactionId={pendingSettlementAmountsByTransactionId}
        onRepayments={setRepaymentsFor}
      />
      )}

      {/* Bulk Action Bar */}
      {selectionMode && selectedIds.size > 0 && (
        <BulkActionBar
          selectedCount={selectedIds.size}
          tags={tags}
          categories={categories}
          onAddTag={handleBulkAddTag}
          onSetCategory={handleBulkSetCategory}
          onSplit={handleBulkSplit}
          onDelete={handleBulkDelete}
          onDone={handleBulkDone}
          onCancel={handleCancelSelection}
          isLoading={bulkAddTag.isPending}
          isSettingCategory={bulkSetCategory.isPending}
          isDeleting={bulkDeleteMutation.isPending}
          addedTagIds={addedTagIds}
          appliedCategory={appliedCategory}
        />
      )}

      <EditTransactionModal
        isOpen={!!editingTransaction}
        onClose={handleCloseEdit}
        transaction={editingTransaction}
      />

      <SplitTransactionModal
        isOpen={!!splittingTransaction}
        onClose={handleCloseSplit}
        // Adding a person while the modal is open invalidates the transactions query; look up
        // the refetched row by id so "Current Splits" reflects it without closing the modal.
        transaction={
          (splittingTransaction && allTransactions?.find(t => t.id === splittingTransaction.id)) ||
          splittingTransaction
        }
      />

      {/* Mounted only while open: no idle queries, and each opening starts fresh. */}
      {repaymentsFor?.is_split && (
        <PurchaseRepaymentsModal
          // Recording a repayment can resize splits; show the refetched row's splits.
          transaction={allTransactions?.find(t => t.id === repaymentsFor.id) || repaymentsFor}
          onClose={() => setRepaymentsFor(null)}
        />
      )}

      {repaymentsFor && !repaymentsFor.is_split && (
        <LinkRepaymentModal
          payment={{
            id: repaymentsFor.id,
            amount: repaymentsFor.amount,
            date: repaymentsFor.date,
            name: repaymentsFor.merchant_display_name || repaymentsFor.merchant_name,
            isLinked: Boolean(repaymentsFor.is_venmo_settlement),
          }}
          onClose={() => setRepaymentsFor(null)}
        />
      )}

      <BulkSplitModal
        isOpen={showBulkSplitModal}
        onClose={handleCloseBulkSplit}
        selectedCount={selectedIds.size}
        transactionIds={Array.from(selectedIds)}
      />

      <DuplicateReviewModal
        isOpen={showDuplicates}
        onClose={() => setShowDuplicates(false)}
      />

      {/* Delete Confirmation Modal */}
      {deletingTransaction && (
        <div className="fixed inset-0 z-50 flex items-end md:items-center justify-center">
          <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={handleCloseDelete} />
          <div className="relative bg-midnight-800 border border-midnight-600 rounded-xl shadow-2xl p-6 w-full max-w-md mx-4 mb-4 md:mb-0">
            <h3 className="text-lg font-semibold text-slate-100 mb-2">Delete Transaction</h3>
            <p className="text-sm text-slate-400 mb-1">
              Are you sure you want to delete this transaction?
            </p>
            <div className="bg-midnight-700 rounded-lg p-3 mb-4">
              <div className="font-medium text-slate-200">
                {deletingTransaction.merchant_display_name || deletingTransaction.merchant_name}
              </div>
              <div className="text-sm text-slate-400">
                ${Math.abs(deletingTransaction.amount).toFixed(2)} • {deletingTransaction.date}
              </div>
            </div>
            <p className="text-sm text-rose-400 mb-4">This action cannot be undone.</p>
            <div className="flex flex-col-reverse md:flex-row gap-3">
              <Button variant="secondary" onClick={handleCloseDelete} className="flex-1">
                Cancel
              </Button>
              <Button
                variant="danger"
                onClick={handleConfirmDelete}
                isLoading={deleteTransactionMutation.isPending}
                className="flex-1"
              >
                Delete
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
