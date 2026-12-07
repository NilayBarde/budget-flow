import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { RepaymentPlan, RepaymentSuggestion } from '../../../types';

const linkMutate = vi.fn();
const dismissMutate = vi.fn();
const unlinkMutate = vi.fn();
const previewMock = vi.fn();

const state = { suggestions: [] as RepaymentSuggestion[] };

vi.mock('../../../hooks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../hooks')>()),
  useRepaymentSuggestions: () => ({ data: state.suggestions, isLoading: false, isError: false }),
  useLinkVenmoSettlement: () => ({ mutate: linkMutate, isPending: false }),
  useUnlinkVenmoSettlement: () => ({ mutate: unlinkMutate, isPending: false }),
  useDismissRepayment: () => ({ mutate: dismissMutate, isPending: false }),
}));

vi.mock('../../../services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../services/api')>()),
  previewRepaymentLink: (...args: unknown[]) => previewMock(...args),
}));

const { LinkRepaymentModal } = await import('../LinkRepaymentModal');

const suggestion = (overrides: Partial<RepaymentSuggestion>): RepaymentSuggestion => ({
  splitId: 'split-thomas',
  transactionId: 'kent',
  purchaseDescription: 'Kent Ale House',
  splitDescription: 'Thomas H',
  date: '2026-11-02',
  remainingAmount: 38.32,
  myShareAmount: 38.33,
  namesSender: true,
  exactAmount: false,
  withinWindow: true,
  ...overrides,
});

const payment = { id: 'venmo-1', amount: -39, date: '2026-11-02', name: 'Thomas Hodge "kent ale house"', isLinked: false };

const renderModal = (p = payment) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <LinkRepaymentModal payment={p} onClose={() => {}} />
    </QueryClientProvider>,
  );

describe('LinkRepaymentModal', () => {
  beforeEach(() => {
    linkMutate.mockReset();
    dismissMutate.mockReset();
    unlinkMutate.mockReset();
    previewMock.mockReset();
    state.suggestions = [
      suggestion({}),
      suggestion({ splitId: 'split-other', splitDescription: 'Natalie M', namesSender: false, remainingAmount: 38.32 }),
    ];
  });

  it('lists the ranked splits with why they were suggested', () => {
    renderModal();
    expect(screen.getByText('Thomas H')).toBeTruthy();
    expect(screen.getByText('Names sender')).toBeTruthy();
  });

  it('gives the first pick the whole payment, previews the changes, then links exactly that', async () => {
    const plan: RepaymentPlan = {
      settlements: [{ split_id: 'split-thomas', amount: 39, amount_adjustment: 0.68, my_share_split_id: 'mine' }],
      splitChanges: [
        { splitId: 'split-thomas', parentTransactionId: 'kent', from: 38.32, to: 39 },
        { splitId: 'mine', parentTransactionId: 'kent', from: 38.33, to: 37.65 },
      ],
      extraIncome: 0,
    };
    previewMock.mockResolvedValue(plan);
    renderModal();

    const linkButton = screen.getByRole('button', { name: 'Link' }) as HTMLButtonElement;
    expect(linkButton.disabled).toBe(true);

    fireEvent.click(screen.getByLabelText('Thomas H on Kent Ale House'));
    expect((screen.getByLabelText('Amount for Thomas H') as HTMLInputElement).value).toBe('39.00');

    await waitFor(() => expect(screen.getByText('Your share of Kent Ale House')).toBeTruthy(), { timeout: 2000 });
    expect(previewMock).toHaveBeenCalledWith('venmo-1', [{ splitId: 'split-thomas', amount: 39 }]);
    expect(screen.getByText('Thomas H on Kent Ale House')).toBeTruthy();

    expect(linkButton.disabled).toBe(false);
    fireEvent.click(linkButton);
    expect(linkMutate).toHaveBeenCalledWith(
      { venmoTransactionId: 'venmo-1', allocations: [{ splitId: 'split-thomas', amount: 39 }] },
      expect.anything(),
    );
  });

  it('keeps Link disabled while the amounts do not add up to the payment', async () => {
    renderModal();
    fireEvent.click(screen.getByLabelText('Thomas H on Kent Ale House'));
    fireEvent.change(screen.getByLabelText('Amount for Thomas H'), { target: { value: '20' } });

    expect(screen.getByText('$20.00 of $39.00 assigned')).toBeTruthy();
    await new Promise((r) => setTimeout(r, 400));
    expect(previewMock).not.toHaveBeenCalled();
    expect((screen.getByRole('button', { name: 'Link' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('gives a second pick only what is left of the payment', () => {
    renderModal();
    fireEvent.click(screen.getByLabelText('Thomas H on Kent Ale House'));
    fireEvent.change(screen.getByLabelText('Amount for Thomas H'), { target: { value: '30' } });
    fireEvent.click(screen.getByLabelText('Natalie M on Kent Ale House'));
    expect((screen.getByLabelText('Amount for Natalie M') as HTMLInputElement).value).toBe('9.00');
  });

  it('sends "they still owe the rest" with the allocation', async () => {
    previewMock.mockResolvedValue({ settlements: [], splitChanges: [], extraIncome: 0 });
    renderModal({ ...payment, amount: -20 });
    fireEvent.click(screen.getByLabelText('Thomas H on Kent Ale House'));
    fireEvent.click(screen.getByLabelText('They still owe the rest'));

    await waitFor(() => expect(previewMock).toHaveBeenCalled(), { timeout: 2000 });
    expect(previewMock).toHaveBeenLastCalledWith('venmo-1', [{ splitId: 'split-thomas', amount: 20, stillOwesRest: true }]);
  });

  it('says when part of the payment is extra that will count as income', async () => {
    previewMock.mockResolvedValue({
      settlements: [{ split_id: 'split-thomas', amount: 38.32, amount_adjustment: 0, my_share_split_id: null }],
      splitChanges: [],
      extraIncome: 0.68,
    });
    renderModal();
    fireEvent.click(screen.getByLabelText('Thomas H on Kent Ale House'));
    await waitFor(() => expect(screen.getByText(/\$0\.68 more than the whole purchase/)).toBeTruthy(), { timeout: 2000 });
  });

  it('dismisses a payment that is not a repayment', () => {
    renderModal();
    fireEvent.click(screen.getByRole('button', { name: 'Not a repayment' }));
    expect(dismissMutate).toHaveBeenCalledWith('venmo-1', expect.anything());
  });

  it('offers only Unlink for a payment that is already linked', () => {
    renderModal({ ...payment, isLinked: true });
    expect(screen.queryByRole('button', { name: 'Link' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Unlink' }));
    expect(unlinkMutate).toHaveBeenCalledWith('venmo-1', expect.anything());
  });
});
