import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { PaybackToMatch, PendingVenmoSettlement } from '../../../types';

const linkMutate = vi.fn();
const dismissMutate = vi.fn();
const ignoreMutate = vi.fn();
const state = {
  inbox: [] as PaybackToMatch[],
  owed: [] as PendingVenmoSettlement[],
};

vi.mock('../../../hooks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../hooks')>()),
  usePaybackInbox: () => ({ data: state.inbox, isLoading: false, isError: false }),
  usePendingVenmoSettlements: () => ({ data: state.owed, isLoading: false, isError: false }),
  useLinkVenmoSettlement: () => ({ mutate: linkMutate, isPending: false }),
  useDismissRepayment: () => ({ mutate: dismissMutate, isPending: false }),
  useIgnorePaybackSender: () => ({ mutate: ignoreMutate, isPending: false }),
}));

// The dialogs have their own tests; here it is enough to see which one opens.
vi.mock('../LinkRepaymentModal', () => ({
  LinkRepaymentModal: ({ initialSplitId }: { initialSplitId: string | null }) => <div>match dialog for {String(initialSplitId)}</div>,
}));
vi.mock('../PurchaseRepaymentsModal', () => ({
  CashForm: ({ split }: { split: { id: string } }) => <div>cash form for {split.id}</div>,
}));

const { PaybacksCard } = await import('../PaybacksCard');

const griffin: PaybackToMatch = {
  id: 'pay-griffin',
  date: '2026-12-05',
  amount: -84.25,
  merchantName: 'Griffin Byer "Electric Nov"',
  sender: 'Griffin Byer',
  guess: {
    splitId: 'split-griffin',
    transactionId: 'coned',
    purchaseDescription: 'Con Edison',
    splitDescription: 'Griffin Byer',
    remainingAmount: 84.25,
    confident: true,
  },
};

const renderCard = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <PaybacksCard />
    </QueryClientProvider>,
  );

describe('PaybacksCard', () => {
  beforeEach(() => {
    linkMutate.mockReset();
    dismissMutate.mockReset();
    ignoreMutate.mockReset();
    state.inbox = [];
    state.owed = [];
  });

  it('confirms a certain match in one tap, for the whole payment', () => {
    state.inbox = [griffin];
    renderCard();
    expect(screen.getByText('Con Edison · Griffin Byer')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(linkMutate).toHaveBeenCalledWith(
      { venmoTransactionId: 'pay-griffin', allocations: [{ splitId: 'split-griffin', amount: 84.25 }] },
      expect.anything(),
    );
  });

  it('asks to Match, with the guess picked, when the match is not certain', () => {
    state.inbox = [{ ...griffin, amount: -90, guess: { ...griffin.guess!, confident: false } }];
    renderCard();
    expect(screen.queryByRole('button', { name: 'Confirm' })).toBeNull();
    expect(screen.getByText(/owes \$84\.25/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Match' }));
    expect(screen.getByText('match dialog for split-griffin')).toBeTruthy();
  });

  it('opens Match with nothing picked when there is no guess', () => {
    state.inbox = [{ ...griffin, guess: null }];
    renderCard();
    expect(screen.getByText('No match found yet')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Match' }));
    expect(screen.getByText('match dialog for null')).toBeTruthy();
  });

  it('dismisses a payment that is not a payback', () => {
    state.inbox = [griffin];
    renderCard();
    fireEvent.click(screen.getByRole('button', { name: 'Not a payback' }));
    expect(dismissMutate).toHaveBeenCalledWith('pay-griffin', expect.anything());
  });

  it('offers to always ignore a sender after a payment is marked not a payback', () => {
    state.inbox = [{ ...griffin, sender: 'OPTUM BANK', merchantName: 'OPTUM BANK', guess: null }];
    dismissMutate.mockImplementation((_id: string, opts: { onSuccess?: () => void }) => opts.onSuccess?.());
    renderCard();
    fireEvent.click(screen.getByRole('button', { name: 'Not a payback' }));
    expect(screen.getByText('Always ignore payments from OPTUM BANK?')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Always ignore' }));
    expect(ignoreMutate).toHaveBeenCalledWith('OPTUM BANK', expect.anything());
  });

  it('says so when ignoring the sender fails, and keeps the offer up', () => {
    state.inbox = [griffin];
    dismissMutate.mockImplementation((_id: string, opts: { onSuccess?: () => void }) => opts.onSuccess?.());
    ignoreMutate.mockImplementation((_s: string, opts: { onError?: (e: Error) => void }) => opts.onError?.(new Error('Network down')));
    renderCard();
    fireEvent.click(screen.getByRole('button', { name: 'Not a payback' }));
    fireEvent.click(screen.getByRole('button', { name: 'Always ignore' }));
    expect(screen.getByText('Network down')).toBeTruthy();
    expect(screen.getByText('Always ignore payments from Griffin Byer?')).toBeTruthy();
  });

  it('lets the user keep seeing that sender instead', () => {
    state.inbox = [griffin];
    dismissMutate.mockImplementation((_id: string, opts: { onSuccess?: () => void }) => opts.onSuccess?.());
    renderCard();
    fireEvent.click(screen.getByRole('button', { name: 'Not a payback' }));
    fireEvent.click(screen.getByRole('button', { name: 'Keep showing their payments' }));
    expect(screen.queryByText(/Always ignore payments from/)).toBeNull();
    expect(ignoreMutate).not.toHaveBeenCalled();
  });

  it('lists who still owes, with the total, and records cash from there', () => {
    state.owed = [
      { splitId: 'split-matt', transactionId: 'coned', description: 'Con Edison', splitDescription: 'Matt Vieira', date: '2026-12-05', remainingAmount: 84.25 },
      { splitId: 'split-x', transactionId: 'spunto', description: 'Spunto', splitDescription: 'Other', date: '2026-11-12', remainingAmount: 23.4 },
    ];
    renderCard();
    expect(screen.getByText('$107.65')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Got cash from Matt Vieira' }));
    expect(screen.getByText('cash form for split-matt')).toBeTruthy();
  });

  it('says when everything is caught up', () => {
    renderCard();
    expect(screen.getByText('All caught up')).toBeTruthy();
    expect(screen.getByText('Nobody owes you')).toBeTruthy();
  });
});
