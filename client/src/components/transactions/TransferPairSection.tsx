import { useState } from 'react';
import { ArrowLeftRight } from 'lucide-react';
import { Button, Spinner } from '../ui';
import { useMarkExternalTransfer, usePairCandidates, usePairTransfer, useUnpairTransfer } from '../../hooks';
import type { Transaction } from '../../types';
import { formatCurrency, formatDate } from '../../utils/formatters';

interface TransferPairSectionProps {
  transaction: Transaction;
  /**
   * Called after a pairing change is saved. Pairing saves at once and changes the type, so the
   * surrounding edit form must not save its older copy of the type over it.
   */
  onSaved: () => void;
}

/**
 * A move between the user's own accounts: shows the other side when it is paired, and lets the user
 * pair it by hand, mark the other side as an account the app does not see, or unpair it. Starts
 * open on a transfer; on anything else it is one link away, for a row that turns out to be a transfer.
 */
export const TransferPairSection = ({ transaction, onSaved }: TransferPairSectionProps) => {
  const isTransfer = transaction.transaction_type === 'transfer';
  const [open, setOpen] = useState(isTransfer);
  const candidates = usePairCandidates(open ? transaction.id : null);
  const pair = usePairTransfer();
  const external = useMarkExternalTransfer();
  const unpair = useUnpairTransfer();
  const [error, setError] = useState<string | null>(null);
  const onError = (e: unknown) => setError(e instanceof Error ? e.message : 'Could not save that');
  const saved = { onSuccess: onSaved, onError };

  if (transaction.is_venmo_settlement || transaction.pending) return null;

  if (!open) {
    return (
      <button type="button" className="text-xs text-accent-400 hover:text-accent-300" onClick={() => setOpen(true)}>
        This is a transfer between my accounts…
      </button>
    );
  }

  const rows = candidates.data ?? [];
  const partner = rows.find(c => c.isPartner);
  const others = rows.filter(c => !c.isPartner);
  const isExternal = isTransfer && !transaction.paired_transaction_id;

  return (
    <section className="space-y-2 rounded-lg border border-midnight-600 p-3" aria-label="Transfer between my accounts">
      <h4 className="flex items-center gap-2 text-sm font-medium text-slate-200">
        <ArrowLeftRight className="h-4 w-4 text-accent-400" /> Transfer between my accounts
      </h4>

      {candidates.isLoading && <div role="status" aria-label="Loading" className="flex justify-center py-1"><Spinner /></div>}
      {candidates.isError && <p className="text-xs text-rose-400">Could not load possible matches.</p>}

      {partner ? (
        <div className="flex items-center justify-between gap-3 text-sm">
          <div className="min-w-0">
            <p className="text-slate-300 truncate">Other side: {partner.description}</p>
            <p className="text-xs text-slate-500 truncate">{formatDate(partner.date)}{partner.accountName && ` · ${partner.accountName}`}</p>
          </div>
          <Button size="sm" variant="ghost" isLoading={unpair.isPending} onClick={() => { setError(null); unpair.mutate(transaction.id, saved); }}>
            Unpair
          </Button>
        </div>
      ) : (
        isExternal && <p className="text-xs text-slate-400">The other side is in an account not connected here.</p>
      )}

      {!candidates.isLoading && !candidates.isError && others.length > 0 && (
        <>
          <p className="text-xs text-slate-400">{partner ? 'Or pair with:' : 'Pair with the other side:'}</p>
          <ul className="space-y-1.5">
            {others.map(c => (
              <li key={c.id} className="flex items-center justify-between gap-3 text-sm">
                <div className="min-w-0">
                  <p className="text-slate-300 truncate">{c.description} · {formatCurrency(Math.abs(c.amount))}</p>
                  <p className="text-xs text-slate-500 truncate">
                    {formatDate(c.date)}{c.accountName && ` · ${c.accountName}`}{c.pairedElsewhere && ' · paired with another row'}
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  isLoading={pair.isPending && pair.variables?.partnerId === c.id}
                  onClick={() => { setError(null); pair.mutate({ id: transaction.id, partnerId: c.id }, saved); }}
                >
                  Pair
                </Button>
              </li>
            ))}
          </ul>
        </>
      )}
      {!candidates.isLoading && !candidates.isError && rows.length === 0 && (
        <p className="text-xs text-slate-400">No matching amount in your other accounts within a week.</p>
      )}

      {!isExternal && (
        <Button size="sm" variant="ghost" isLoading={external.isPending} onClick={() => { setError(null); external.mutate(transaction.id, saved); }}>
          From an account not connected
        </Button>
      )}
      {error && <p className="text-xs text-rose-400">{error}</p>}
    </section>
  );
};
