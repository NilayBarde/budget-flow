import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Banknote } from 'lucide-react';
import { Modal, Button, Badge, Spinner } from '../ui';
import {
  useDebouncedValue,
  useRecordCashRepayment,
  useRemoveCashRepayment,
  useRepaymentsForTransaction,
  useUnlinkVenmoSettlement,
} from '../../hooks';
import { previewCashRepayment } from '../../services/api';
import type { RepaymentAllocation, RepaymentSplitChange, Transaction, TransactionSplit } from '../../types';
import { formatCurrency, formatDate } from '../../utils/formatters';
import { RepaymentChanges } from './RepaymentChanges';

interface PurchaseRepaymentsModalProps {
  transaction: Transaction | null;
  onClose: () => void;
}

const toCents = (n: number) => Math.round(n * 100);
const splitName = (s: TransactionSplit) => (s.description && s.description.trim() ? s.description : 'Someone');

interface CashFormProps {
  split: TransactionSplit;
  remaining: number;
  purchaseName: string;
  splits: TransactionSplit[];
  onDone: () => void;
}

/** Records money handed over in cash for one split. Cash never shows up in a synced account. */
const CashForm = ({ split, remaining, purchaseName, splits, onDone }: CashFormProps) => {
  const [amount, setAmount] = useState(remaining.toFixed(2));
  const [stillOwesRest, setStillOwesRest] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const record = useRecordCashRepayment();

  const value = Number(amount);
  const valid = Number.isFinite(value) && value > 0;
  const allocation: RepaymentAllocation | null = valid
    ? { splitId: split.id, amount: value, ...(stillOwesRest ? { stillOwesRest: true } : {}) }
    : null;
  const debounced = useDebouncedValue(allocation ? JSON.stringify(allocation) : null, 300);
  const preview = useQuery({
    queryKey: ['venmo-settlements', 'cash-preview', debounced],
    queryFn: () => previewCashRepayment(JSON.parse(debounced as string)),
    enabled: Boolean(debounced),
    retry: false,
  });
  const previewIsCurrent = debounced === (allocation ? JSON.stringify(allocation) : null);

  const labelFor = (change: RepaymentSplitChange) => {
    const s = splits.find((x) => x.id === change.splitId);
    return s?.is_my_share ? `Your share of ${purchaseName}` : `${s ? splitName(s) : 'Someone'} on ${purchaseName}`;
  };

  const save = () => {
    if (!allocation) return;
    record.mutate(allocation, {
      onSuccess: onDone,
      onError: (e) => setError(e instanceof Error ? e.message : 'Could not record the cash'),
    });
  };

  return (
    <div className="mt-2 space-y-2 rounded-lg bg-midnight-900 p-3">
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 text-sm text-slate-300">
          Cash received
          <input
            type="number"
            inputMode="decimal"
            step="0.01"
            min="0"
            value={amount}
            onChange={(e) => {
              setError(null);
              setAmount(e.target.value);
            }}
            className="w-28 bg-midnight-800 border border-midnight-600 rounded-lg px-2 py-1 text-slate-100"
            aria-label={`Cash from ${splitName(split)}`}
          />
        </label>
        <label className="flex items-center gap-2 text-sm text-slate-300">
          <input type="checkbox" checked={stillOwesRest} onChange={(e) => setStillOwesRest(e.target.checked)} />
          They still owe the rest
        </label>
      </div>
      {valid && previewIsCurrent && preview.isError && <p className="text-sm text-rose-400">{(preview.error as Error).message}</p>}
      {valid && previewIsCurrent && preview.data && <RepaymentChanges changes={preview.data.splitChanges} labelFor={labelFor} />}
      {error && <p className="text-sm text-rose-400">{error}</p>}
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="ghost" onClick={onDone}>Cancel</Button>
        <Button size="sm" onClick={save} isLoading={record.isPending} disabled={!valid || !previewIsCurrent || !preview.data}>
          Save cash
        </Button>
      </div>
    </div>
  );
};

/**
 * Who owes what on a split purchase, what has been repaid (Venmo, Zelle or cash), and the controls
 * to record cash or undo a repayment.
 */
export const PurchaseRepaymentsModal = ({ transaction, onClose }: PurchaseRepaymentsModalProps) => {
  const [cashFor, setCashFor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const repaymentsQuery = useRepaymentsForTransaction(transaction?.id ?? null);
  const unlink = useUnlinkVenmoSettlement();
  const removeCash = useRemoveCashRepayment();

  const close = () => {
    setCashFor(null);
    setError(null);
    onClose();
  };

  const purchaseName = transaction ? transaction.merchant_display_name || transaction.merchant_name : '';
  const splits = transaction?.splits ?? [];
  const others = splits.filter((s) => !s.is_my_share);
  const mine = splits.filter((s) => s.is_my_share);
  const repayments = repaymentsQuery.data ?? [];

  const onFailure = (e: unknown) => setError(e instanceof Error ? e.message : 'Something went wrong');

  return (
    <Modal isOpen={Boolean(transaction)} onClose={close} title={`Repayments · ${purchaseName}`} size="lg">
      {transaction && (
        <div className="space-y-4">
          {mine.length > 0 && (
            <p className="text-sm text-slate-300">
              Your share: <span className="font-semibold text-slate-100">{formatCurrency(mine.reduce((sum, s) => sum + Math.abs(s.amount), 0))}</span>{' '}
              of {formatCurrency(Math.abs(transaction.amount))}
            </p>
          )}
          {repaymentsQuery.isLoading && <div role="status" aria-label="Loading" className="flex justify-center"><Spinner /></div>}
          {repaymentsQuery.isError && <p className="text-sm text-rose-400">Could not load repayments.</p>}
          {others.length === 0 && <p className="text-sm text-slate-400">Nobody else has a share of this purchase.</p>}

          <ul className="space-y-3">
            {others.map((split) => {
              const mineRepayments = repayments.filter((r) => r.splitId === split.id);
              const repaidCents = mineRepayments.reduce((sum, r) => sum + toCents(r.amount), 0);
              const remaining = Math.max(0, toCents(Math.abs(split.amount)) - repaidCents) / 100;
              return (
                <li key={split.id} className="rounded-lg border border-midnight-600 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="font-medium text-slate-100">{splitName(split)}</span>
                      <span className="text-sm text-slate-400">share {formatCurrency(Math.abs(split.amount))}</span>
                    </div>
                    {remaining > 0.005 ? (
                      <Badge color="#f59e0b" size="sm">{`Owes ${formatCurrency(remaining)}`}</Badge>
                    ) : (
                      <Badge color="#10b981" size="sm">Paid</Badge>
                    )}
                  </div>

                  {mineRepayments.length > 0 && (
                    <ul className="mt-2 space-y-1">
                      {mineRepayments.map((r) => (
                        <li key={r.settlementId} className="flex items-center justify-between gap-2 text-sm">
                          <span className="text-slate-300 truncate">
                            {r.venmoTransactionId ? r.description : 'Cash'}
                            {r.date && <span className="text-slate-500"> · {formatDate(r.date)}</span>}
                          </span>
                          <span className="flex items-center gap-2 flex-shrink-0">
                            <span className="text-slate-200">{formatCurrency(r.amount)}</span>
                            <Button
                              size="sm"
                              variant="ghost"
                              isLoading={r.venmoTransactionId ? unlink.isPending : removeCash.isPending}
                              onClick={() => {
                                setError(null);
                                if (r.venmoTransactionId) unlink.mutate(r.venmoTransactionId, { onError: onFailure });
                                else removeCash.mutate(r.settlementId, { onError: onFailure });
                              }}
                            >
                              {r.venmoTransactionId ? 'Unlink' : 'Remove'}
                            </Button>
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}

                  {remaining > 0.005 &&
                    (cashFor === split.id ? (
                      <CashForm
                        split={split}
                        remaining={remaining}
                        purchaseName={purchaseName}
                        splits={splits}
                        onDone={() => setCashFor(null)}
                      />
                    ) : (
                      <button
                        type="button"
                        onClick={() => setCashFor(split.id)}
                        className="mt-2 flex items-center gap-1 text-sm text-accent-400 hover:text-accent-300"
                      >
                        <Banknote className="h-4 w-4" /> Paid in cash
                      </button>
                    ))}
                </li>
              );
            })}
          </ul>
          <p className="text-xs text-slate-500">
            A Venmo or Zelle repayment is linked from the payment itself: open its menu and choose Repayments, or use
            Repayments to review on the dashboard.
          </p>
          {error && <p className="text-sm text-rose-400">{error}</p>}
          <div className="flex justify-end">
            <Button variant="secondary" onClick={close}>Done</Button>
          </div>
        </div>
      )}
    </Modal>
  );
};
