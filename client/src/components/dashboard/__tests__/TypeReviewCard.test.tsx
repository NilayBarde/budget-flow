import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TypeReviewItem } from '../../../types';

const confirmMutate = vi.fn();
const changeMutate = vi.fn();
const state = { items: [] as TypeReviewItem[], isError: false };

vi.mock('../../../hooks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../hooks')>()),
  useTypeReview: () => ({ data: state.items, isLoading: false, isError: state.isError }),
  useConfirmTransactionType: () => ({ mutate: confirmMutate, isPending: false }),
  useChangeTransactionType: () => ({ mutate: changeMutate, isPending: false }),
}));

const { TypeReviewCard } = await import('../TypeReviewCard');

const fee: TypeReviewItem = {
  id: 'fee',
  date: '2026-12-05',
  amount: 14.4,
  description: 'Mem Rwds Airline Tax Offset Fee',
  accountName: 'American Express Platinum Card',
  transactionType: 'expense',
  reason: 'sign',
  plaidPrimary: 'BANK_FEES',
};

const renderCard = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <TypeReviewCard />
    </QueryClientProvider>,
  );

describe('TypeReviewCard', () => {
  beforeEach(() => {
    state.items = [];
    state.isError = false;
    confirmMutate.mockReset();
    changeMutate.mockReset();
  });

  it('shows nothing when every type was clear', () => {
    const { container } = renderCard();
    expect(container.innerHTML).toBe("");
  });

  it('lists a flagged transaction with why it is flagged', () => {
    state.items = [fee];
    renderCard();
    expect(screen.getByText('Mem Rwds Airline Tax Offset Fee')).toBeTruthy();
    expect(screen.getByText('1 to check')).toBeTruthy();
    expect(screen.getByText(/guessed from the money going in or out/)).toBeTruthy();
  });

  it('explains a keyword that overrode Plaid', () => {
    state.items = [{ ...fee, reason: 'keyword_vs_plaid', transactionType: 'transfer', plaidPrimary: 'GENERAL_MERCHANDISE' }];
    renderCard();
    expect(screen.getByText('The description says transfer, Plaid says spending')).toBeTruthy();
  });

  it('names loan and other transfer categories, not spending', () => {
    state.items = [{ ...fee, reason: 'keyword_vs_plaid', transactionType: 'expense', plaidPrimary: 'LOAN_DISBURSEMENTS' }];
    renderCard();
    expect(screen.getByText('The description says spending, Plaid says a loan or card payment')).toBeTruthy();
  });

  it('confirms the type with Looks right', () => {
    state.items = [fee];
    renderCard();
    fireEvent.click(screen.getByText('Looks right'));
    expect(confirmMutate).toHaveBeenCalledWith('fee', expect.anything());
  });

  it('changes the type, offering only the other types', () => {
    state.items = [fee];
    renderCard();
    const select = screen.getByLabelText('Change type of Mem Rwds Airline Tax Offset Fee') as HTMLSelectElement;
    expect([...select.options].map(o => o.value)).toEqual(['', 'return', 'income', 'transfer', 'investment']);
    fireEvent.change(select, { target: { value: 'transfer' } });
    expect(changeMutate).toHaveBeenCalledWith({ id: 'fee', type: 'transfer' }, expect.anything());
  });

  it('shows five rows and a toggle for the rest', () => {
    state.items = Array.from({ length: 7 }, (_, i) => ({ ...fee, id: `f${i}`, description: `Fee ${i}` }));
    renderCard();
    expect(screen.getAllByText('Looks right')).toHaveLength(5);
    fireEvent.click(screen.getByText('+2 more'));
    expect(screen.getAllByText('Looks right')).toHaveLength(7);
  });

  it('says so when the list cannot load', () => {
    state.isError = true;
    renderCard();
    expect(screen.getByText('Could not load transactions to review.')).toBeTruthy();
  });
});
