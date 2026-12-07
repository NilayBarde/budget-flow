import { useState } from 'react';
import { ScanSearch } from 'lucide-react';
import { Button, Card, Select } from '../ui';
import { useChangeTransactionType, useConfirmTransactionType, useTypeReview } from '../../hooks';
import type { TransactionType, TypeReviewItem } from '../../types';
import { formatCurrency, formatDate } from '../../utils/formatters';

const MAX_ROWS = 5;

const TYPE_LABELS: Record<TransactionType, string> = {
  expense: 'Spending',
  return: 'Refund',
  income: 'Income',
  transfer: 'Transfer',
  investment: 'Investment',
};

// What Plaid's category says, for a keyword that overrode it. Only spending, transfer, loan and
// income categories can contradict a type (see server/src/services/type-review.ts).
const plaidLabel = (primary: string | null): string => {
  if (!primary) return 'something else';
  if (primary === 'TRANSFER_IN') return 'a transfer in';
  if (primary === 'TRANSFER_OUT') return 'a transfer out';
  if (primary.startsWith('TRANSFER')) return 'a transfer';
  if (primary.startsWith('LOAN')) return 'a loan or card payment';
  if (primary === 'INCOME') return 'income';
  return 'spending';
};

const reasonText = (item: TypeReviewItem): string => {
  if (item.reason === 'sign') return 'Nothing identified this, so it was guessed from the money going in or out';
  if (item.reason === 'plaid_unsure') return 'Plaid was not sure about this one';
  return `The description says ${TYPE_LABELS[item.transactionType].toLowerCase()}, Plaid says ${plaidLabel(item.plaidPrimary)}`;
};

const ReviewRow = ({ item }: { item: TypeReviewItem }) => {
  const confirm = useConfirmTransactionType();
  const change = useChangeTransactionType();
  const [error, setError] = useState<string | null>(null);
  const onError = (e: unknown) => setError(e instanceof Error ? e.message : 'Could not save that');

  const otherTypes = (Object.keys(TYPE_LABELS) as TransactionType[]).filter(t => t !== item.transactionType);

  return (
    <li className="space-y-1.5 text-sm">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="font-medium text-slate-200 truncate">{item.description}</p>
          <p className="text-xs text-slate-500 truncate">
            {formatDate(item.date)}{item.accountName && ` · ${item.accountName}`}
          </p>
        </div>
        <div className="text-right flex-shrink-0">
          <p className="font-semibold text-slate-100">{formatCurrency(Math.abs(item.amount))}</p>
          <p className="text-xs text-slate-400">{TYPE_LABELS[item.transactionType]}</p>
        </div>
      </div>
      <p className="text-xs text-slate-400">{reasonText(item)}</p>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          isLoading={confirm.isPending}
          onClick={() => {
            setError(null);
            confirm.mutate(item.id, { onError });
          }}
        >
          Looks right
        </Button>
        <div className="w-40">
          <Select
            aria-label={`Change type of ${item.description}`}
            value=""
            disabled={change.isPending}
            onChange={(e) => {
              const type = e.target.value as TransactionType;
              if (!type) return;
              setError(null);
              change.mutate({ id: item.id, type }, { onError });
            }}
            options={[
              { value: '', label: 'Change to…' },
              ...otherTypes.map(t => ({ value: t, label: TYPE_LABELS[t] })),
            ]}
          />
        </div>
      </div>
      {error && <p className="text-xs text-rose-400">{error}</p>}
    </li>
  );
};

/**
 * Transactions whose type was a guess or a close call. Shown only when there is something to look
 * at, so the dashboard stays quiet when every type was clear.
 */
export const TypeReviewCard = () => {
  const review = useTypeReview();
  const [showAll, setShowAll] = useState(false);
  const items = review.data ?? [];

  if (review.isError) {
    return (
      <Card>
        <p className="text-sm text-rose-400">Could not load transactions to review.</p>
      </Card>
    );
  }
  if (items.length === 0) return null;

  const shown = showAll ? items : items.slice(0, MAX_ROWS);
  return (
    <Card className="flex flex-col" padding="none">
      <div className="p-4 border-b border-midnight-700 flex items-center gap-2">
        <ScanSearch className="h-4 w-4 text-accent-400" />
        <h3 className="font-medium text-slate-100">Check these types</h3>
        <span className="ml-auto text-xs text-amber-400">{items.length} to check</span>
      </div>
      <section className="p-4 space-y-3" aria-label="Transactions to check">
        <ul className="space-y-4">
          {shown.map(item => <ReviewRow key={item.id} item={item} />)}
        </ul>
        {items.length > MAX_ROWS && (
          <button type="button" className="text-xs text-accent-400 hover:text-accent-300" onClick={() => setShowAll(v => !v)}>
            {showAll ? 'Show fewer' : `+${items.length - MAX_ROWS} more`}
          </button>
        )}
      </section>
    </Card>
  );
};
