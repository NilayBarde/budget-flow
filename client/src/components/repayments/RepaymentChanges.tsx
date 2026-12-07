import { ArrowRight } from 'lucide-react';
import type { RepaymentSplitChange } from '../../types';
import { formatCurrency } from '../../utils/formatters';

interface RepaymentChangesProps {
  changes: RepaymentSplitChange[];
  /** A readable name for a split id ("Matt V on Kent Ale House", "Your share of Spunto"). */
  labelFor: (change: RepaymentSplitChange) => string;
}

/** The split resizes a repayment will make, shown before the user confirms it. */
export const RepaymentChanges = ({ changes, labelFor }: RepaymentChangesProps) => {
  if (changes.length === 0) {
    return <p className="text-xs text-slate-400">Every split it closes is paid exactly; no amounts change.</p>;
  }
  return (
    <div className="space-y-1">
      <p className="text-xs text-slate-400">They paid a different amount than the split said, so these change:</p>
      <ul className="space-y-1">
        {changes.map((change) => (
          <li key={change.splitId} className="flex items-center justify-between gap-2 text-sm">
            <span className="text-slate-300 truncate">{labelFor(change)}</span>
            <span className="flex items-center gap-1 flex-shrink-0 text-slate-200">
              {formatCurrency(change.from)}
              <ArrowRight className="h-3 w-3 text-slate-500" />
              {formatCurrency(change.to)}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
};
