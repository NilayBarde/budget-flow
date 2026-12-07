import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import type { PairCandidate, Transaction } from '../../../types';

const pairMutate = vi.fn();
const externalMutate = vi.fn();
const unpairMutate = vi.fn();
const state = { candidates: [] as PairCandidate[] };

vi.mock('../../../hooks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../hooks')>()),
  usePairCandidates: (id: string | null) => ({ data: id ? state.candidates : undefined, isLoading: false, isError: false }),
  usePairTransfer: () => ({ mutate: pairMutate, isPending: false, variables: undefined }),
  useMarkExternalTransfer: () => ({ mutate: externalMutate, isPending: false }),
  useUnpairTransfer: () => ({ mutate: unpairMutate, isPending: false }),
}));

const { TransferPairSection } = await import('../TransferPairSection');

const txn = (over: Partial<Transaction> = {}): Transaction => ({
  id: 'out', account_id: 'capone', plaid_transaction_id: null, amount: 7500, date: '2026-11-10',
  merchant_name: 'Wealthfront', original_description: null, merchant_display_name: null, category_id: null,
  transaction_type: 'transfer', is_split: false, parent_transaction_id: null, is_recurring: false,
  needs_review: false, pending: false, plaid_category: null, notes: null, created_at: '', ...over,
});
const candidate = (over: Partial<PairCandidate> = {}): PairCandidate => ({
  id: 'in', date: '2026-11-10', amount: -7500, description: 'Capital One (Account ****8271)',
  accountName: 'Wealthfront Individual Cash Account', isPartner: false, pairedElsewhere: false, ...over,
});

describe('TransferPairSection', () => {
  const onSaved = vi.fn();
  beforeEach(() => {
    state.candidates = [];
    for (const m of [pairMutate, externalMutate, unpairMutate, onSaved]) m.mockReset();
  });

  it('shows the other side of a paired transfer and unpairs it', () => {
    state.candidates = [candidate({ isPartner: true })];
    render(<TransferPairSection transaction={txn({ paired_transaction_id: 'in' })} onSaved={onSaved} />);
    expect(screen.getByText('Other side: Capital One (Account ****8271)')).toBeTruthy();
    fireEvent.click(screen.getByText('Unpair'));
    expect(unpairMutate).toHaveBeenCalledWith('out', expect.objectContaining({ onSuccess: onSaved }));
  });

  it('pairs with a candidate, and says when it is paired elsewhere', () => {
    state.candidates = [candidate({ pairedElsewhere: true })];
    render(<TransferPairSection transaction={txn({ transaction_type: 'investment' })} onSaved={onSaved} />);
    fireEvent.click(screen.getByText('This is a transfer between my accounts…'));
    expect(screen.getByText(/paired with another row/)).toBeTruthy();
    fireEvent.click(screen.getByText('Pair'));
    expect(pairMutate).toHaveBeenCalledWith({ id: 'out', partnerId: 'in' }, expect.objectContaining({ onSuccess: onSaved }));
  });

  it('marks the other side as an account not connected', () => {
    render(<TransferPairSection transaction={txn({ paired_transaction_id: 'in' })} onSaved={onSaved} />);
    expect(screen.getByText('No matching amount in your other accounts within a week.')).toBeTruthy();
    fireEvent.click(screen.getByText('From an account not connected'));
    expect(externalMutate).toHaveBeenCalledWith('out', expect.objectContaining({ onSuccess: onSaved }));
  });

  it('says so for an external transfer instead of offering it again', () => {
    render(<TransferPairSection transaction={txn()} onSaved={onSaved} />);
    expect(screen.getByText('The other side is in an account not connected here.')).toBeTruthy();
    expect(screen.queryByText('From an account not connected')).toBeNull();
  });

  it('starts closed on a row that is not a transfer, and is absent on paybacks and pending rows', () => {
    const { rerender } = render(<TransferPairSection transaction={txn({ transaction_type: 'expense' })} onSaved={onSaved} />);
    expect(screen.getByText('This is a transfer between my accounts…')).toBeTruthy();
    rerender(<TransferPairSection transaction={txn({ is_venmo_settlement: true })} onSaved={onSaved} />);
    expect(screen.queryByText('Transfer between my accounts')).toBeNull();
    rerender(<TransferPairSection transaction={txn({ pending: true })} onSaved={onSaved} />);
    expect(screen.queryByText('Transfer between my accounts')).toBeNull();
  });
});
