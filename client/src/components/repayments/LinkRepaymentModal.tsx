import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import clsx from 'clsx';
import { Modal, Button, Badge, Spinner } from '../ui';
import {
  useDebouncedValue,
  useDismissRepayment,
  useLinkVenmoSettlement,
  useRepaymentSuggestions,
  useUnlinkVenmoSettlement,
} from '../../hooks';
import { previewRepaymentLink } from '../../services/api';
import type { RepaymentAllocation, RepaymentSplitChange, RepaymentSuggestion } from '../../types';
import { formatCurrency, formatDate } from '../../utils/formatters';
import { RepaymentChanges } from './RepaymentChanges';

export interface RepaymentPayment {
  id: string;
  /** Negative: money in. */
  amount: number;
  date: string;
  name: string;
  /** Already linked to the split(s) it repays. */
  isLinked: boolean;
}

interface LinkRepaymentModalProps {
  payment: RepaymentPayment | null;
  onClose: () => void;
}

interface Choice {
  amount: string;
  stillOwesRest: boolean;
}

const COLLAPSED_COUNT = 8;
const toCents = (n: number) => Math.round(n * 100);

const splitLabel = (s: RepaymentSuggestion) =>
  s.splitDescription && s.splitDescription.trim() ? s.splitDescription : 'Someone';

/**
 * Links one incoming payment to the split(s) it repays, by hand. Nothing links on its own: the
 * suggestions are only a ranking, and the exact changes are previewed before confirming.
 */
export const LinkRepaymentModal = ({ payment, onClose }: LinkRepaymentModalProps) => {
  const paid = payment ? Math.abs(payment.amount) : 0;
  const [choices, setChoices] = useState<Map<string, Choice>>(new Map());
  const [showAll, setShowAll] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const suggestionsQuery = useRepaymentSuggestions(payment && !payment.isLinked ? payment.id : null);
  const suggestions = suggestionsQuery.data ?? [];
  const link = useLinkVenmoSettlement();
  const unlink = useUnlinkVenmoSettlement();
  const dismiss = useDismissRepayment();

  const close = () => {
    setChoices(new Map());
    setShowAll(false);
    setError(null);
    onClose();
  };

  const allocations: RepaymentAllocation[] = useMemo(
    () =>
      [...choices].map(([splitId, c]) => ({
        splitId,
        amount: Number(c.amount),
        ...(c.stillOwesRest ? { stillOwesRest: true } : {}),
      })),
    [choices],
  );
  const allocatedCents = allocations.reduce((sum, a) => sum + (Number.isFinite(a.amount) ? toCents(a.amount) : 0), 0);
  const allocationsValid =
    allocations.length > 0 &&
    allocations.every((a) => Number.isFinite(a.amount) && a.amount > 0) &&
    Math.abs(allocatedCents - toCents(paid)) <= 1;

  const debouncedAllocations = useDebouncedValue(allocationsValid ? allocations : null, 300);
  const previewQuery = useQuery({
    queryKey: ['venmo-settlements', 'preview', payment?.id, debouncedAllocations],
    queryFn: () => previewRepaymentLink(payment!.id, debouncedAllocations!),
    enabled: Boolean(payment && debouncedAllocations),
    retry: false,
  });
  const previewIsCurrent = debouncedAllocations === (allocationsValid ? allocations : null);

  const toggle = (s: RepaymentSuggestion) => {
    setError(null);
    setChoices((prev) => {
      const next = new Map(prev);
      if (next.has(s.splitId)) {
        next.delete(s.splitId);
        return next;
      }
      // The first pick takes the whole payment; a later one takes what is left, up to what it owes.
      const leftCents = toCents(paid) - [...next.values()].reduce((sum, c) => sum + toCents(Number(c.amount) || 0), 0);
      const defaultCents = next.size === 0 ? toCents(paid) : Math.max(0, Math.min(leftCents, toCents(s.remainingAmount)));
      next.set(s.splitId, { amount: (defaultCents / 100).toFixed(2), stillOwesRest: false });
      return next;
    });
  };

  const update = (splitId: string, patch: Partial<Choice>) => {
    setError(null);
    setChoices((prev) => {
      const next = new Map(prev);
      const current = next.get(splitId);
      if (current) next.set(splitId, { ...current, ...patch });
      return next;
    });
  };

  const labelFor = (change: RepaymentSplitChange) => {
    const suggestion = suggestions.find((s) => s.splitId === change.splitId);
    if (suggestion) return `${splitLabel(suggestion)} on ${suggestion.purchaseDescription}`;
    const purchase = suggestions.find((s) => s.transactionId === change.parentTransactionId);
    return `Your share of ${purchase?.purchaseDescription ?? 'the purchase'}`;
  };

  const handleLink = () => {
    if (!payment) return;
    link.mutate(
      { venmoTransactionId: payment.id, allocations },
      { onSuccess: close, onError: (e) => setError(e instanceof Error ? e.message : 'Could not link the payment') },
    );
  };

  const handleUnlink = () => {
    if (!payment) return;
    unlink.mutate(payment.id, {
      onSuccess: close,
      onError: (e) => setError(e instanceof Error ? e.message : 'Could not unlink the payment'),
    });
  };

  const handleDismiss = () => {
    if (!payment) return;
    dismiss.mutate(payment.id, {
      onSuccess: close,
      onError: (e) => setError(e instanceof Error ? e.message : 'Could not update the payment'),
    });
  };

  const shown = showAll ? suggestions : suggestions.slice(0, COLLAPSED_COUNT);

  return (
    <Modal isOpen={Boolean(payment)} onClose={close} title={payment?.isLinked ? 'Linked repayment' : 'Link to split'} size="lg">
      {payment && (
        <div className="space-y-4">
          <div className="flex items-start justify-between gap-3 rounded-lg bg-midnight-900 p-3">
            <div className="min-w-0">
              <p className="font-medium text-slate-100 truncate">{payment.name}</p>
              <p className="text-xs text-slate-500">{formatDate(payment.date)}</p>
            </div>
            <span className="font-semibold text-emerald-400 flex-shrink-0">+{formatCurrency(paid)}</span>
          </div>

          {payment.isLinked ? (
            <div className="space-y-3">
              <p className="text-sm text-slate-300">
                This payment repays a split, so it counts as a transfer rather than lowering your spending. Unlinking puts
                back any split amounts it changed, and removes any extra it recorded as income.
              </p>
              {error && <p className="text-sm text-rose-400">{error}</p>}
              <div className="flex justify-end gap-2">
                <Button variant="ghost" onClick={close}>Close</Button>
                <Button variant="danger" onClick={handleUnlink} isLoading={unlink.isPending}>Unlink</Button>
              </div>
            </div>
          ) : (
            <>
              <p className="text-sm text-slate-400">
                Choose the split(s) this repays. Whatever they paid becomes their share, and yours takes up the difference,
                unless they still owe the rest.
              </p>

              {suggestionsQuery.isLoading && (
                <div role="status" aria-label="Loading" className="flex justify-center py-4"><Spinner /></div>
              )}
              {suggestionsQuery.isError && <p className="text-sm text-rose-400">Could not load splits.</p>}
              {!suggestionsQuery.isLoading && !suggestionsQuery.isError && suggestions.length === 0 && (
                <p className="text-sm text-slate-400">No split is waiting on a repayment.</p>
              )}

              <ul className="space-y-2">
                {shown.map((s) => {
                  const choice = choices.get(s.splitId);
                  return (
                    <li
                      key={s.splitId}
                      className={clsx(
                        'rounded-lg border p-3 space-y-2',
                        choice ? 'border-accent-500 bg-midnight-700' : 'border-midnight-600',
                      )}
                    >
                      <label className="flex items-start gap-3 cursor-pointer">
                        <input
                          type="checkbox"
                          className="mt-1"
                          checked={Boolean(choice)}
                          onChange={() => toggle(s)}
                          aria-label={`${splitLabel(s)} on ${s.purchaseDescription}`}
                        />
                        <span className="min-w-0 flex-1">
                          <span className="flex flex-wrap items-center gap-2">
                            <span className="font-medium text-slate-100">{splitLabel(s)}</span>
                            <span className="text-slate-400 truncate">on {s.purchaseDescription}</span>
                            {s.namesSender && <Badge color="#10b981" size="sm">Names sender</Badge>}
                            {s.exactAmount && <Badge color="#6366f1" size="sm">Exact amount</Badge>}
                          </span>
                          <span className="block text-xs text-slate-500">
                            {formatDate(s.date)} · owes {formatCurrency(s.remainingAmount)}
                          </span>
                        </span>
                      </label>
                      {choice && (
                        <div className="flex flex-wrap items-center gap-3 pl-7">
                          <label className="flex items-center gap-2 text-sm text-slate-300">
                            Amount
                            <input
                              type="number"
                              inputMode="decimal"
                              step="0.01"
                              min="0"
                              value={choice.amount}
                              onChange={(e) => update(s.splitId, { amount: e.target.value })}
                              className="w-28 bg-midnight-900 border border-midnight-600 rounded-lg px-2 py-1 text-slate-100"
                              aria-label={`Amount for ${splitLabel(s)}`}
                            />
                          </label>
                          <label className="flex items-center gap-2 text-sm text-slate-300">
                            <input
                              type="checkbox"
                              checked={choice.stillOwesRest}
                              onChange={(e) => update(s.splitId, { stillOwesRest: e.target.checked })}
                            />
                            They still owe the rest
                          </label>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
              {suggestions.length > COLLAPSED_COUNT && (
                <button type="button" className="text-sm text-accent-400 hover:text-accent-300" onClick={() => setShowAll((v) => !v)}>
                  {showAll ? 'Show fewer' : `Show all ${suggestions.length} splits`}
                </button>
              )}

              {choices.size > 0 && (
                <div className="rounded-lg bg-midnight-900 p-3 space-y-2">
                  <p className={clsx('text-sm', allocationsValid ? 'text-slate-300' : 'text-amber-400')}>
                    {formatCurrency(allocatedCents / 100)} of {formatCurrency(paid)} assigned
                  </p>
                  {allocationsValid && previewIsCurrent && previewQuery.isLoading && <Spinner />}
                  {allocationsValid && previewIsCurrent && previewQuery.isError && (
                    <p className="text-sm text-rose-400">{(previewQuery.error as Error).message}</p>
                  )}
                  {allocationsValid && previewIsCurrent && previewQuery.data && (
                    <RepaymentChanges changes={previewQuery.data.splitChanges} labelFor={labelFor} />
                  )}
                  {allocationsValid && previewIsCurrent && previewQuery.data && previewQuery.data.extraIncome > 0 && (
                    <p className="text-sm text-amber-400">
                      They paid {formatCurrency(previewQuery.data.extraIncome)} more than the whole purchase. That extra
                      counts as income, as its own transaction.
                    </p>
                  )}
                </div>
              )}

              {error && <p className="text-sm text-rose-400">{error}</p>}

              <div className="flex flex-wrap justify-between gap-2">
                <Button variant="ghost" onClick={handleDismiss} isLoading={dismiss.isPending}>
                  Not a repayment
                </Button>
                <div className="flex gap-2">
                  <Button variant="secondary" onClick={close}>Cancel</Button>
                  <Button
                    onClick={handleLink}
                    isLoading={link.isPending}
                    disabled={!allocationsValid || !previewIsCurrent || !previewQuery.data}
                  >
                    Link
                  </Button>
                </div>
              </div>
            </>
          )}
        </div>
      )}
    </Modal>
  );
};
