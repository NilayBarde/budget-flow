import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronDown, ChevronRight } from 'lucide-react';
import clsx from 'clsx';
import { Modal, Button, Badge, Spinner } from '../ui';
import {
  useCategories,
  useDebouncedValue,
  useDismissRepayment,
  useLinkVenmoSettlement,
  useRepaymentSuggestions,
  useUnlinkVenmoSettlement,
} from '../../hooks';
import { previewRepaymentLink } from '../../services/api';
import type { OwedToPayer, RepaymentAllocation, RepaymentSplitChange, RepaymentSuggestion } from '../../types';
import { formatCurrency, formatDate } from '../../utils/formatters';
import { RepaymentChanges } from './RepaymentChanges';

export interface RepaymentPayment {
  id: string;
  /** Negative: money in. */
  amount: number;
  date: string;
  name: string;
  /** Already matched to the split(s) it pays back. */
  isLinked: boolean;
}

interface LinkRepaymentModalProps {
  payment: RepaymentPayment | null;
  onClose: () => void;
  /** A split to have picked when the dialog opens (the inbox's best guess). */
  initialSplitId?: string | null;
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
 * Matches one payback to the split(s) it pays for. Nothing is matched on its own: the list is only
 * a ranking, and the exact changes are previewed before confirming. The usual case is one tap on a
 * split and Confirm; amounts, partial payments and netting sit under More options.
 */
export const LinkRepaymentModal = ({ payment, onClose, initialSplitId = null }: LinkRepaymentModalProps) => {
  const paid = payment ? Math.abs(payment.amount) : 0;
  const [choices, setChoices] = useState<Map<string, Choice>>(() =>
    initialSplitId ? new Map([[initialSplitId, { amount: paid.toFixed(2), stillOwesRest: false }]]) : new Map(),
  );
  const [showAll, setShowAll] = useState(false);
  const [moreOptions, setMoreOptions] = useState(false);
  const [owedAmount, setOwedAmount] = useState('');
  const [owedCategoryId, setOwedCategoryId] = useState('');
  const [error, setError] = useState<string | null>(null);

  const suggestionsQuery = useRepaymentSuggestions(payment && !payment.isLinked ? payment.id : null);
  const suggestions = suggestionsQuery.data ?? [];
  const categoriesQuery = useCategories();
  const link = useLinkVenmoSettlement();
  const unlink = useUnlinkVenmoSettlement();
  const dismiss = useDismissRepayment();

  const owedNum = Number(owedAmount) || 0;
  const owed: OwedToPayer | undefined = owedNum > 0 ? { amount: owedNum, categoryId: owedCategoryId || null } : undefined;
  // What the splits were paid with: the money, plus anything the payer took off for what the user owed.
  const coveredCents = toCents(paid) + toCents(owedNum);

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
    Math.abs(allocatedCents - coveredCents) <= 1 &&
    (!owed || Boolean(owed.categoryId));

  const previewKey = allocationsValid ? JSON.stringify({ allocations, owed }) : null;
  const debouncedKey = useDebouncedValue(previewKey, 300);
  const previewQuery = useQuery({
    queryKey: ['venmo-settlements', 'preview', payment?.id, debouncedKey],
    queryFn: () => {
      const parsed = JSON.parse(debouncedKey as string) as { allocations: RepaymentAllocation[]; owed?: OwedToPayer };
      return parsed.owed
        ? previewRepaymentLink(payment!.id, parsed.allocations, parsed.owed)
        : previewRepaymentLink(payment!.id, parsed.allocations);
    },
    enabled: Boolean(payment && debouncedKey),
    retry: false,
  });
  const previewIsCurrent = debouncedKey === previewKey;

  const leftCents = (except: Map<string, Choice>) =>
    coveredCents - [...except.values()].reduce((sum, c) => sum + toCents(Number(c.amount) || 0), 0);

  const toggle = (s: RepaymentSuggestion) => {
    setError(null);
    setChoices((prev) => {
      const next = new Map(prev);
      if (next.has(s.splitId)) {
        next.delete(s.splitId);
        return next;
      }
      // The first pick takes the whole payment; a later one takes what is left, up to what it owes.
      const defaultCents = next.size === 0 ? coveredCents : Math.max(0, Math.min(leftCents(next), toCents(s.remainingAmount)));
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

  const changeOwed = (value: string) => {
    setError(null);
    setOwedAmount(value);
    // With a single pick, keep it covering everything so the user does not have to retype it.
    setChoices((prev) => {
      if (prev.size !== 1) return prev;
      const [[splitId, c]] = [...prev];
      const total = (toCents(paid) + toCents(Number(value) || 0)) / 100;
      return new Map([[splitId, { ...c, amount: total.toFixed(2) }]]);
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
      owed ? { venmoTransactionId: payment.id, allocations, owed } : { venmoTransactionId: payment.id, allocations },
      { onSuccess: onClose, onError: (e) => setError(e instanceof Error ? e.message : 'Could not match the payback') },
    );
  };

  const handleUnlink = () => {
    if (!payment) return;
    unlink.mutate(payment.id, {
      onSuccess: onClose,
      onError: (e) => setError(e instanceof Error ? e.message : 'Could not unmatch the payback'),
    });
  };

  const handleDismiss = () => {
    if (!payment) return;
    dismiss.mutate(payment.id, {
      onSuccess: onClose,
      onError: (e) => setError(e instanceof Error ? e.message : 'Could not update the payment'),
    });
  };

  // The guess stays at the top even when the list is collapsed.
  const shown = showAll ? suggestions : suggestions.slice(0, COLLAPSED_COUNT);
  const categoryOptions = (categoriesQuery.data ?? []).filter((c) => c.name !== 'Income' && c.name !== 'Investment');

  return (
    <Modal isOpen={Boolean(payment)} onClose={onClose} title={payment?.isLinked ? 'Payback' : 'Match payback'} size="lg">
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
                This pays back a split, so it is not counted again as a refund. Unmatching puts back any split amounts it
                changed and removes any extra or netted amount it recorded.
              </p>
              {error && <p className="text-sm text-rose-400">{error}</p>}
              <div className="flex justify-end gap-2">
                <Button variant="ghost" onClick={onClose}>Close</Button>
                <Button variant="danger" onClick={handleUnlink} isLoading={unlink.isPending}>Unmatch</Button>
              </div>
            </div>
          ) : (
            <>
              <p className="text-sm text-slate-400">Pick what this pays back.</p>

              {suggestionsQuery.isLoading && (
                <div role="status" aria-label="Loading" className="flex justify-center py-4"><Spinner /></div>
              )}
              {suggestionsQuery.isError && <p className="text-sm text-rose-400">Could not load splits.</p>}
              {!suggestionsQuery.isLoading && !suggestionsQuery.isError && suggestions.length === 0 && (
                <p className="text-sm text-slate-400">Nobody owes you anything right now. Split the purchase first.</p>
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
                            {s.namesSender && <Badge color="#10b981" size="sm">Their name</Badge>}
                            {s.exactAmount && <Badge color="#6366f1" size="sm">Exact amount</Badge>}
                          </span>
                          <span className="block text-xs text-slate-500">
                            {formatDate(s.date)} · owes {formatCurrency(s.remainingAmount)}
                            {choice && !moreOptions && ` · counts ${formatCurrency(Number(choice.amount) || 0)}`}
                          </span>
                        </span>
                      </label>
                      {choice && moreOptions && (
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

              <div className="rounded-lg border border-midnight-600">
                <button
                  type="button"
                  onClick={() => setMoreOptions((v) => !v)}
                  className="w-full flex items-center gap-2 px-3 py-2 text-sm text-slate-300 hover:text-slate-100"
                  aria-expanded={moreOptions}
                >
                  {moreOptions ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                  More options
                  <span className="text-xs text-slate-500">amounts, partial payments, money you owed them</span>
                </button>
                {moreOptions && (
                  <div className="px-3 pb-3 space-y-2">
                    <p className="text-xs text-slate-400">
                      Did they take off something you owed them? Enter it and what it was for. Their splits are then
                      paid in full, and that amount counts as your spending.
                    </p>
                    <div className="flex flex-wrap items-center gap-3">
                      <label className="flex items-center gap-2 text-sm text-slate-300">
                        I owed them
                        <input
                          type="number"
                          inputMode="decimal"
                          step="0.01"
                          min="0"
                          value={owedAmount}
                          onChange={(e) => changeOwed(e.target.value)}
                          className="w-28 bg-midnight-900 border border-midnight-600 rounded-lg px-2 py-1 text-slate-100"
                          aria-label="I owed them"
                        />
                      </label>
                      <select
                        value={owedCategoryId}
                        onChange={(e) => setOwedCategoryId(e.target.value)}
                        className="bg-midnight-900 border border-midnight-600 rounded-lg px-2 py-1 text-sm text-slate-100"
                        aria-label="What you owed them for"
                      >
                        <option value="">For…</option>
                        {categoryOptions.map((c) => (
                          <option key={c.id} value={c.id}>{c.name}</option>
                        ))}
                      </select>
                    </div>
                  </div>
                )}
              </div>

              {choices.size > 0 && (
                <div className="rounded-lg bg-midnight-900 p-3 space-y-2">
                  {!allocationsValid && owed && !owed.categoryId && (
                    <p className="text-sm text-amber-400">Pick what you owed them for.</p>
                  )}
                  {Math.abs(allocatedCents - coveredCents) > 1 && (
                    <p className="text-sm text-amber-400">
                      {formatCurrency(allocatedCents / 100)} of {formatCurrency(coveredCents / 100)} assigned
                      {!moreOptions && '. Open More options to adjust the amounts.'}
                    </p>
                  )}
                  {allocationsValid && previewIsCurrent && previewQuery.isLoading && <Spinner />}
                  {allocationsValid && previewIsCurrent && previewQuery.isError && (
                    <p className="text-sm text-rose-400">{(previewQuery.error as Error).message}</p>
                  )}
                  {allocationsValid && previewIsCurrent && previewQuery.data && (
                    <>
                      <RepaymentChanges changes={previewQuery.data.splitChanges} labelFor={labelFor} />
                      {previewQuery.data.extraIncome > 0 && (
                        <p className="text-sm text-amber-400">
                          They paid {formatCurrency(previewQuery.data.extraIncome)} more than the whole purchase. That extra
                          counts as income, as its own transaction.
                        </p>
                      )}
                      {previewQuery.data.owedToPayer > 0 && (
                        <p className="text-sm text-slate-300">
                          {formatCurrency(previewQuery.data.owedToPayer)} you owed them counts as your spending, as its
                          own transaction.
                        </p>
                      )}
                    </>
                  )}
                </div>
              )}

              {error && <p className="text-sm text-rose-400">{error}</p>}

              <div className="flex flex-wrap justify-between gap-2">
                <Button variant="ghost" onClick={handleDismiss} isLoading={dismiss.isPending}>
                  Not a payback
                </Button>
                <div className="flex gap-2">
                  <Button variant="secondary" onClick={onClose}>Cancel</Button>
                  <Button
                    onClick={handleLink}
                    isLoading={link.isPending}
                    disabled={!allocationsValid || !previewIsCurrent || !previewQuery.data}
                  >
                    Confirm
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
