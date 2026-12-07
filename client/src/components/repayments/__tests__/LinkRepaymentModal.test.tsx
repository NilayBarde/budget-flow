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
  useCategories: () => ({ data: [{ id: 'dining', name: 'Dining' }, { id: 'income', name: 'Income' }] }),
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
const emptyPlan: RepaymentPlan = { settlements: [], splitChanges: [], extraIncome: 0, owedToPayer: 0 };

const renderModal = (p = payment, initialSplitId: string | null = null) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <LinkRepaymentModal payment={p} initialSplitId={initialSplitId} onClose={() => {}} />
    </QueryClientProvider>,
  );

const confirmButton = () => screen.getByRole('button', { name: 'Confirm' }) as HTMLButtonElement;

describe('LinkRepaymentModal', () => {
  beforeEach(() => {
    linkMutate.mockReset();
    dismissMutate.mockReset();
    unlinkMutate.mockReset();
    previewMock.mockReset();
    previewMock.mockResolvedValue(emptyPlan);
    state.suggestions = [
      suggestion({}),
      suggestion({ splitId: 'split-natalie', splitDescription: 'Natalie M', namesSender: false }),
    ];
  });

  it('lists the ranked splits with why they were suggested', () => {
    renderModal();
    expect(screen.getByText('Thomas H')).toBeTruthy();
    expect(screen.getByText('Their name')).toBeTruthy();
  });

  it('opens with the guess already picked, so the usual case is just Confirm', async () => {
    renderModal(payment, 'split-thomas');
    expect((screen.getByLabelText('Thomas H on Kent Ale House') as HTMLInputElement).checked).toBe(true);
    await waitFor(() => expect(confirmButton().disabled).toBe(false), { timeout: 2000 });
    fireEvent.click(confirmButton());
    expect(linkMutate).toHaveBeenCalledWith(
      { venmoTransactionId: 'venmo-1', allocations: [{ splitId: 'split-thomas', amount: 39 }] },
      expect.anything(),
    );
  });

  it('hides amounts and partial payments until More options is opened', () => {
    renderModal(payment, 'split-thomas');
    expect(screen.queryByLabelText('Amount for Thomas H')).toBeNull();
    expect(screen.getByText(/counts \$39\.00/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /More options/ }));
    expect((screen.getByLabelText('Amount for Thomas H') as HTMLInputElement).value).toBe('39.00');
  });

  it('previews the split changes before confirming', async () => {
    previewMock.mockResolvedValue({
      ...emptyPlan,
      splitChanges: [
        { splitId: 'split-thomas', parentTransactionId: 'kent', from: 38.32, to: 39 },
        { splitId: 'mine', parentTransactionId: 'kent', from: 38.33, to: 37.65 },
      ],
    });
    renderModal();
    fireEvent.click(screen.getByLabelText('Thomas H on Kent Ale House'));
    await waitFor(() => expect(screen.getByText('Your share of Kent Ale House')).toBeTruthy(), { timeout: 2000 });
    expect(previewMock).toHaveBeenCalledWith('venmo-1', [{ splitId: 'split-thomas', amount: 39 }]);
  });

  it('keeps Confirm disabled while the amounts do not add up to the payment', async () => {
    renderModal(payment, 'split-thomas');
    fireEvent.click(screen.getByRole('button', { name: /More options/ }));
    fireEvent.change(screen.getByLabelText('Amount for Thomas H'), { target: { value: '20' } });

    expect(screen.getByText(/\$20\.00 of \$39\.00 assigned/)).toBeTruthy();
    await new Promise((r) => setTimeout(r, 400));
    // The preselected guess previews on open; the invalid $20 must never be sent.
    expect(previewMock).not.toHaveBeenCalledWith('venmo-1', [{ splitId: 'split-thomas', amount: 20 }]);
    expect(confirmButton().disabled).toBe(true);
  });

  it('gives a second pick only what is left of the payment', () => {
    renderModal(payment, 'split-thomas');
    fireEvent.click(screen.getByRole('button', { name: /More options/ }));
    fireEvent.change(screen.getByLabelText('Amount for Thomas H'), { target: { value: '30' } });
    fireEvent.click(screen.getByLabelText('Natalie M on Kent Ale House'));
    expect((screen.getByLabelText('Amount for Natalie M') as HTMLInputElement).value).toBe('9.00');
  });

  it('nets out what the user owed them: the split covers payment plus owed, and asks what it was for', async () => {
    renderModal(payment, 'split-thomas');
    fireEvent.click(screen.getByRole('button', { name: /More options/ }));
    fireEvent.change(screen.getByLabelText('I owed them'), { target: { value: '10' } });
    // A single pick follows the owed amount, so nothing needs retyping.
    expect((screen.getByLabelText('Amount for Thomas H') as HTMLInputElement).value).toBe('49.00');
    expect(screen.getByText('Pick what you owed them for.')).toBeTruthy();
    expect(confirmButton().disabled).toBe(true);

    previewMock.mockResolvedValue({ ...emptyPlan, owedToPayer: 10 });
    fireEvent.change(screen.getByLabelText('What you owed them for'), { target: { value: 'dining' } });
    await waitFor(() => expect(screen.getByText(/\$10\.00 you owed them counts as your spending/)).toBeTruthy(), { timeout: 2000 });
    expect(previewMock).toHaveBeenLastCalledWith('venmo-1', [{ splitId: 'split-thomas', amount: 49 }], { amount: 10, categoryId: 'dining' });

    fireEvent.click(confirmButton());
    expect(linkMutate).toHaveBeenCalledWith(
      { venmoTransactionId: 'venmo-1', allocations: [{ splitId: 'split-thomas', amount: 49 }], owed: { amount: 10, categoryId: 'dining' } },
      expect.anything(),
    );
  });

  it('only offers spending categories for what was owed', () => {
    renderModal(payment, 'split-thomas');
    fireEvent.click(screen.getByRole('button', { name: /More options/ }));
    const options = [...(screen.getByLabelText('What you owed them for') as HTMLSelectElement).options].map((o) => o.text);
    expect(options).toEqual(['For…', 'Dining']);
  });

  it('sends "they still owe the rest" with the allocation', async () => {
    renderModal({ ...payment, amount: -20 }, 'split-thomas');
    fireEvent.click(screen.getByRole('button', { name: /More options/ }));
    fireEvent.click(screen.getByLabelText('They still owe the rest'));
    await waitFor(
      () => expect(previewMock).toHaveBeenLastCalledWith('venmo-1', [{ splitId: 'split-thomas', amount: 20, stillOwesRest: true }]),
      { timeout: 2000 },
    );
  });

  it('says when part of the payment is extra that will count as income', async () => {
    previewMock.mockResolvedValue({ ...emptyPlan, extraIncome: 0.68 });
    renderModal(payment, 'split-thomas');
    await waitFor(() => expect(screen.getByText(/\$0\.68 more than the whole purchase/)).toBeTruthy(), { timeout: 2000 });
  });

  it('dismisses a payment that is not a payback', () => {
    renderModal();
    fireEvent.click(screen.getByRole('button', { name: 'Not a payback' }));
    expect(dismissMutate).toHaveBeenCalledWith('venmo-1', expect.anything());
  });

  it('offers only Unmatch for a payment that is already matched', () => {
    renderModal({ ...payment, isLinked: true });
    expect(screen.queryByRole('button', { name: 'Confirm' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Unmatch' }));
    expect(unlinkMutate).toHaveBeenCalledWith('venmo-1', expect.anything());
  });
});
