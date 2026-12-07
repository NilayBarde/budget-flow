import { useState } from 'react';
import { Inbox } from 'lucide-react';
import { Button, Card, Spinner } from '../ui';
import { useUnreviewedRepayments } from '../../hooks';
import { formatCurrency, formatDate } from '../../utils/formatters';
import { LinkRepaymentModal, type RepaymentPayment } from './LinkRepaymentModal';

const MAX_ROWS = 5;

/**
 * Incoming Venmo and Zelle payments that may repay a split and have not been linked or dismissed.
 * Until reviewed each still lowers spending as a return, so this is where nothing slips through.
 */
export const RepaymentsToReviewCard = () => {
  const { data, isLoading, isError } = useUnreviewedRepayments();
  const [linking, setLinking] = useState<RepaymentPayment | null>(null);
  const [showAll, setShowAll] = useState(false);

  const payments = data ?? [];
  const shown = showAll ? payments : payments.slice(0, MAX_ROWS);

  return (
    <Card className="flex flex-col" padding="none">
      <div className="p-4 border-b border-midnight-700 flex items-center gap-2">
        <Inbox className="h-4 w-4 text-accent-400" />
        <h3 className="font-medium text-slate-100">Repayments to review</h3>
        {payments.length > 0 && <span className="ml-auto text-xs text-amber-400">{payments.length}</span>}
      </div>
      <div className="p-4 space-y-3">
        <p className="text-xs text-slate-400">
          Money people sent you while a split was open. Link each to the split it repays, or mark it as not a repayment.
        </p>
        {isLoading && (
          <div role="status" aria-label="Loading" className="flex justify-center py-2">
            <Spinner />
          </div>
        )}
        {!isLoading && isError && <p className="text-sm text-rose-400">Could not load repayments to review.</p>}
        {!isLoading && !isError && payments.length === 0 && <p className="text-sm text-slate-400">Nothing to review</p>}
        {shown.map((p) => (
          <div key={p.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-sm">
            <div className="min-w-0 flex-1 basis-32">
              <p className="font-medium text-slate-200 truncate">{p.merchantName}</p>
              <p className="text-xs text-slate-500">{formatDate(p.date)}</p>
            </div>
            <span className="font-semibold text-emerald-400 flex-shrink-0">+{formatCurrency(Math.abs(p.amount))}</span>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => setLinking({ id: p.id, amount: p.amount, date: p.date, name: p.merchantName, isLinked: false })}
            >
              Review
            </Button>
          </div>
        ))}
        {payments.length > MAX_ROWS && (
          <button type="button" className="text-xs text-accent-400 hover:text-accent-300" onClick={() => setShowAll((v) => !v)}>
            {showAll ? 'Show fewer' : `+${payments.length - MAX_ROWS} more`}
          </button>
        )}
      </div>
      {linking && <LinkRepaymentModal payment={linking} onClose={() => setLinking(null)} />}
    </Card>
  );
};
