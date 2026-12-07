import { useState } from 'react';
import { ArrowRight, Banknote, HandCoins, X } from 'lucide-react';
import { Button, Card, Modal, Spinner } from '../ui';
import {
  useDismissRepayment,
  useIgnorePaybackSender,
  useLinkVenmoSettlement,
  usePaybackInbox,
  usePendingVenmoSettlements,
} from '../../hooks';
import type { PaybackToMatch, PendingVenmoSettlement } from '../../types';
import { formatCurrency, formatDate } from '../../utils/formatters';
import { LinkRepaymentModal } from './LinkRepaymentModal';
import { CashForm } from './PurchaseRepaymentsModal';

const MAX_ROWS = 5;

const who = (label: string | null) => (label && label.trim() ? label : 'Someone');

interface PaybackRowProps {
  payment: PaybackToMatch;
  onMatch: (payment: PaybackToMatch, splitId: string | null) => void;
  /** Called once a payment is marked not a payback, with who sent it. */
  onDismissed: (sender: string) => void;
}

/** One payback: its best guess inline, and one tap to confirm it when the guess is certain. */
const PaybackRow = ({ payment, onMatch, onDismissed }: PaybackRowProps) => {
  const link = useLinkVenmoSettlement();
  const dismiss = useDismissRepayment();
  const [error, setError] = useState<string | null>(null);
  const paid = Math.abs(payment.amount);
  const { guess } = payment;

  const confirm = () => {
    if (!guess) return;
    setError(null);
    link.mutate(
      { venmoTransactionId: payment.id, allocations: [{ splitId: guess.splitId, amount: paid }] },
      { onError: (e) => setError(e instanceof Error ? e.message : 'Could not confirm') },
    );
  };

  return (
    <li className="space-y-1.5 text-sm">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="font-medium text-slate-200 truncate">{payment.sender ?? payment.merchantName}</p>
          <p className="text-xs text-slate-500">{formatDate(payment.date)}</p>
        </div>
        <span className="font-semibold text-emerald-400 flex-shrink-0">+{formatCurrency(paid)}</span>
      </div>
      {guess ? (
        <p className="flex items-center gap-1 text-xs text-slate-400">
          <ArrowRight className="h-3 w-3 flex-shrink-0" />
          <span className="truncate">
            {guess.purchaseDescription} · {who(guess.splitDescription)}
            {!guess.confident && ` (owes ${formatCurrency(guess.remainingAmount)})`}
          </span>
        </p>
      ) : (
        <p className="text-xs text-slate-500">No match found yet</p>
      )}
      <div className="flex flex-wrap gap-2">
        {guess?.confident ? (
          <>
            <Button size="sm" onClick={confirm} isLoading={link.isPending}>Confirm</Button>
            <Button size="sm" variant="secondary" onClick={() => onMatch(payment, guess.splitId)}>Change</Button>
          </>
        ) : (
          <Button size="sm" onClick={() => onMatch(payment, guess?.splitId ?? null)}>Match</Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          isLoading={dismiss.isPending}
          onClick={() =>
            dismiss.mutate(payment.id, {
              onSuccess: () => onDismissed(payment.sender ?? payment.merchantName),
              onError: (e) => setError(e instanceof Error ? e.message : 'Could not update'),
            })
          }
        >
          Not a payback
        </Button>
      </div>
      {error && <p className="text-xs text-rose-400">{error}</p>}
    </li>
  );
};

/**
 * Everything about getting paid back, in one place: payments that came in and need matching to a
 * split (one tap when the match is certain), and splits still owed, where cash can be recorded.
 */
export const PaybacksCard = () => {
  const inbox = usePaybackInbox();
  const owed = usePendingVenmoSettlements();
  const [matching, setMatching] = useState<{ payment: PaybackToMatch; splitId: string | null } | null>(null);
  const [cashFor, setCashFor] = useState<PendingVenmoSettlement | null>(null);
  const [showAllPayments, setShowAllPayments] = useState(false);
  const [showAllOwed, setShowAllOwed] = useState(false);
  // After "Not a payback", offer to hide everything from that sender (an HSA payout, league winnings).
  const [lastDismissed, setLastDismissed] = useState<string | null>(null);
  const [ignoreError, setIgnoreError] = useState<string | null>(null);
  const ignoreSender = useIgnorePaybackSender();

  const payments = inbox.data ?? [];
  const owedSplits = owed.data ?? [];
  const shownPayments = showAllPayments ? payments : payments.slice(0, MAX_ROWS);
  const shownOwed = showAllOwed ? owedSplits : owedSplits.slice(0, MAX_ROWS);
  const owedTotal = owedSplits.reduce((sum, s) => sum + s.remainingAmount, 0);

  return (
    <Card className="flex flex-col" padding="none">
      <div className="p-4 border-b border-midnight-700 flex items-center gap-2">
        <HandCoins className="h-4 w-4 text-accent-400" />
        <h3 className="font-medium text-slate-100">Paybacks</h3>
        {payments.length > 0 && <span className="ml-auto text-xs text-amber-400">{payments.length} to match</span>}
      </div>

      <section className="p-4 space-y-3 border-b border-midnight-700" aria-label="Payments to match">
        <h4 className="text-xs font-medium uppercase tracking-wide text-slate-400">Payments to match</h4>
        {lastDismissed && (
          <div className="flex flex-wrap items-center gap-2 rounded-lg bg-midnight-900 px-3 py-2 text-sm">
            <span className="text-slate-300 flex-1 min-w-0">Always ignore payments from {lastDismissed}?</span>
            <Button
              size="sm"
              variant="secondary"
              isLoading={ignoreSender.isPending}
              onClick={() => {
                setIgnoreError(null);
                ignoreSender.mutate(lastDismissed, {
                  onSuccess: () => setLastDismissed(null),
                  onError: (e) => setIgnoreError(e instanceof Error ? e.message : 'Could not save that'),
                });
              }}
            >
              Always ignore
            </Button>
            <button
              type="button"
              aria-label="Keep showing their payments"
              onClick={() => {
                setIgnoreError(null);
                setLastDismissed(null);
              }}
              className="p-1 text-slate-500 hover:text-slate-300"
            >
              <X className="h-4 w-4" />
            </button>
            {ignoreError && <p className="w-full text-xs text-rose-400">{ignoreError}</p>}
          </div>
        )}
        {inbox.isLoading && (
          <div role="status" aria-label="Loading" className="flex justify-center py-2"><Spinner /></div>
        )}
        {!inbox.isLoading && inbox.isError && <p className="text-sm text-rose-400">Could not load paybacks.</p>}
        {!inbox.isLoading && !inbox.isError && payments.length === 0 && (
          <p className="text-sm text-slate-400">All caught up</p>
        )}
        <ul className="space-y-4">
          {shownPayments.map((p) => (
            <PaybackRow
              key={p.id}
              payment={p}
              onMatch={(payment, splitId) => setMatching({ payment, splitId })}
              onDismissed={setLastDismissed}
            />
          ))}
        </ul>
        {payments.length > MAX_ROWS && (
          <button type="button" className="text-xs text-accent-400 hover:text-accent-300" onClick={() => setShowAllPayments((v) => !v)}>
            {showAllPayments ? 'Show fewer' : `+${payments.length - MAX_ROWS} more`}
          </button>
        )}
      </section>

      <section className="p-4 space-y-3" aria-label="Still owed to you">
        <div className="flex items-baseline justify-between">
          <h4 className="text-xs font-medium uppercase tracking-wide text-slate-400">Still owed to you</h4>
          {owedSplits.length > 0 && <span className="text-xs text-slate-400">{formatCurrency(owedTotal)}</span>}
        </div>
        {owed.isLoading && (
          <div role="status" aria-label="Loading" className="flex justify-center py-2"><Spinner /></div>
        )}
        {!owed.isLoading && owed.isError && <p className="text-sm text-rose-400">Could not load what is owed.</p>}
        {!owed.isLoading && !owed.isError && owedSplits.length === 0 && <p className="text-sm text-slate-400">Nobody owes you</p>}
        <ul className="space-y-2">
          {shownOwed.map((s) => (
            <li key={s.splitId} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-sm">
              <div className="min-w-0 flex-1 basis-32">
                <p className="font-medium text-slate-200 truncate">{who(s.splitDescription)}</p>
                <p className="text-xs text-slate-500 truncate">{s.description} · {formatDate(s.date)}</p>
              </div>
              <span className="font-semibold text-slate-100 flex-shrink-0">{formatCurrency(s.remainingAmount)}</span>
              <Button size="sm" variant="ghost" onClick={() => setCashFor(s)} aria-label={`Got cash from ${who(s.splitDescription)}`}>
                <Banknote className="h-4 w-4 mr-1" /> Got cash
              </Button>
            </li>
          ))}
        </ul>
        {owedSplits.length > MAX_ROWS && (
          <button type="button" className="text-xs text-accent-400 hover:text-accent-300" onClick={() => setShowAllOwed((v) => !v)}>
            {showAllOwed ? 'Show fewer' : `+${owedSplits.length - MAX_ROWS} more`}
          </button>
        )}
      </section>

      {matching && (
        <LinkRepaymentModal
          payment={{
            id: matching.payment.id,
            amount: matching.payment.amount,
            date: matching.payment.date,
            name: matching.payment.merchantName,
            isLinked: false,
          }}
          initialSplitId={matching.splitId}
          onClose={() => setMatching(null)}
        />
      )}

      {cashFor && (
        <Modal isOpen onClose={() => setCashFor(null)} title={`Got cash from ${who(cashFor.splitDescription)}`}>
          <p className="text-sm text-slate-400 mb-2">
            For {cashFor.description} on {formatDate(cashFor.date)}. They owe {formatCurrency(cashFor.remainingAmount)}.
          </p>
          <CashForm
            split={{ id: cashFor.splitId, description: cashFor.splitDescription ?? '' }}
            remaining={cashFor.remainingAmount}
            purchaseName={cashFor.description}
            onDone={() => setCashFor(null)}
          />
        </Modal>
      )}
    </Card>
  );
};
