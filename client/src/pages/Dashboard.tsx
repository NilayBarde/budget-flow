import { lazy, Suspense } from 'react';
import { RefreshCw } from 'lucide-react';
import { Card, CardHeader, Spinner, Button, MonthSelector, ErrorState } from '../components/ui';
import { DashboardHero } from '../components/dashboard/DashboardHero';
import { SyncHealthBanner } from '../components/dashboard/SyncHealthBanner';
import { RecentActivity } from '../components/dashboard/RecentActivity';
import { BudgetStatus } from '../components/dashboard/BudgetStatus';
import { LargeUnsplitTransactions } from '../components/dashboard/LargeUnsplitTransactions';
import { PendingVenmoSettlementsCard } from '../components/dashboard/PendingVenmoSettlementsCard';
import { RepaymentsToReviewCard } from '../components/repayments';
import { useMonthlyStats, useMonthNavigation, usePrefetchAdjacentMonths } from '../hooks';
import { MONTHS } from '../utils/constants';

// Dashboard is eagerly prefetched as the landing page (see App.tsx), so a direct, synchronous
// import here would pull the ~107KB-gzipped recharts vendor chunk into that same critical path
// just to draw one pie chart. Lazy-loading it lets the header, hero numbers, budget status and
// recent activity become interactive immediately while this chunk loads in parallel.
const CategoryPieChart = lazy(() =>
  import('../components/ui/CategoryPieChart').then(m => ({ default: m.CategoryPieChart }))
);

export const Dashboard = () => {
  const { currentDate, handlePrevMonth, handleNextMonth } = useMonthNavigation();
  const { data: monthlyStats, isLoading, isError, refetch } = useMonthlyStats(currentDate.month, currentDate.year);

  // Warm the cache for the neighboring months so prev/next paints instantly
  usePrefetchAdjacentMonths(currentDate.month, currentDate.year);

  // No page-level loading gate: every widget has its own loading state, so
  // mounting them immediately lets their queries fire in parallel instead of
  // queuing behind /stats/monthly.

  // Calculate top categories for the pie chart
  const categoryData = monthlyStats?.by_category
    ?.filter(c => c.amount > 0)
    .sort((a, b) => b.amount - a.amount)
    .slice(0, 6) || [];

  return (
    <div className="space-y-6 animate-in fade-in duration-500">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl md:text-3xl font-bold text-slate-100">Dashboard</h1>
          <p className="text-slate-400 mt-1">
            Overview of your finances
          </p>
        </div>
        <div className="flex items-center gap-3 w-full md:w-auto">
          <MonthSelector
            month={currentDate.month}
            year={currentDate.year}
            onPrevMonth={handlePrevMonth}
            onNextMonth={handleNextMonth}
            className="flex-1 md:flex-none"
          />
          <Button
            variant="ghost"
            size="sm"
            onClick={() => refetch()}
            title="Refresh Data"
          >
            <RefreshCw className="h-4 w-4" />
          </Button>
        </div>
      </div>

      <SyncHealthBanner />

      <DashboardHero
        month={currentDate.month}
        year={currentDate.year}
      />

      {/* Main Content Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Left Column (2/3 width on large screens) */}
        <div className="lg:col-span-2 space-y-6">
          <BudgetStatus
            month={currentDate.month}
            year={currentDate.year}
          />
          <RecentActivity
            month={currentDate.month}
            year={currentDate.year}
          />
        </div>

        {/* Right Column (1/3 width on large screens) */}
        <div className="space-y-6">
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-1 gap-6">
            {/* Monthly Breakdown Chart */}
            <Card padding="sm" className="flex flex-col">
              <CardHeader title="Spending by Category" subtitle={`${MONTHS[currentDate.month - 1]} ${currentDate.year}`} />
              <div className="flex-1 flex items-center justify-center min-h-[300px]">
                {isError ? (
                  <ErrorState onRetry={() => refetch()} />
                ) : isLoading ? (
                  <Spinner />
                ) : (
                  <Suspense fallback={<Spinner />}>
                    <CategoryPieChart
                      data={categoryData}
                      emptyMessage="No spending data for this month"
                    />
                  </Suspense>
                )}
              </div>
            </Card>

            <LargeUnsplitTransactions
              month={currentDate.month}
              year={currentDate.year}
            />

            <RepaymentsToReviewCard />

            <PendingVenmoSettlementsCard />
          </div>
        </div>
      </div>
    </div>
  );
};
