import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { SplitRepayment, Transaction } from '../../../types';

const recordMutate = vi.fn();
const removeMutate = vi.fn();
const unlinkMutate = vi.fn();
const previewMock = vi.fn();
const state = { repayments: [] as SplitRepayment[] };

vi.mock('../../../hooks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../hooks')>()),
  useRepaymentsForTransaction: () => ({ data: state.repayments, isLoading: false, isError: false }),
  useRecordCashRepayment: () => ({ mutate: recordMutate, isPending: false }),
  useRemoveCashRepayment: () => ({ mutate: removeMutate, isPending: false }),
  useUnlinkVenmoSettlement: () => ({ mutate: unlinkMutate, isPending: false }),
}));

vi.mock('../../../services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../services/api')>()),
  previewCashRepayment: (...args: unknown[]) => previewMock(...args),
}));

const { PurchaseRepaymentsModal } = await import('../PurchaseRepaymentsModal');

const split = (id: string, description: string, amount: number, isMine = false) => ({
  id,
  parent_transaction_id: 'spunto',
  amount,
  description,
  is_my_share: isMine,
  created_at: '2026-11-12',
});

const spunto = {
  id: 'spunto',
  amount: 327.55,
  merchant_name: 'Spunto',
  merchant_display_name: null,
  is_split: true,
  splits: [split('mine', 'Your portion', 23.35, true), split('rob', 'Rob', 23.4), split('gabrielle', 'Gabrielle', 23.4)],
} as unknown as Transaction;

const renderModal = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <PurchaseRepaymentsModal transaction={spunto} onClose={() => {}} />
    </QueryClientProvider>,
  );

describe('PurchaseRepaymentsModal', () => {
  beforeEach(() => {
    recordMutate.mockReset();
    removeMutate.mockReset();
    unlinkMutate.mockReset();
    previewMock.mockReset();
    state.repayments = [
      { settlementId: 's1', splitId: 'gabrielle', amount: 23.4, venmoTransactionId: 'v1', description: 'Gabrielle West "za"', date: '2026-11-11' },
    ];
  });

  it('shows who has paid and who still owes', () => {
    renderModal();
    expect(screen.getByText('Paid')).toBeTruthy();
    expect(screen.getByText('Owes $23.40')).toBeTruthy();
    expect(screen.getByText('$23.35')).toBeTruthy();
  });

  it("records Rob's $23 cash with the rest still owed", async () => {
    previewMock.mockResolvedValue({ settlements: [], splitChanges: [], extraIncome: 0, owedToPayer: 0 });
    renderModal();
    fireEvent.click(screen.getByRole('button', { name: /Got cash/ }));
    fireEvent.change(screen.getByLabelText('Cash from Rob'), { target: { value: '23' } });
    fireEvent.click(screen.getByLabelText('They still owe the rest'));

    await waitFor(() => expect(screen.getByText(/no amounts change/)).toBeTruthy(), { timeout: 2000 });
    expect(previewMock).toHaveBeenLastCalledWith({ splitId: 'rob', amount: 23, stillOwesRest: true });

    fireEvent.click(screen.getByRole('button', { name: 'Save cash' }));
    expect(recordMutate).toHaveBeenCalledWith({ splitId: 'rob', amount: 23, stillOwesRest: true }, expect.anything());
  });

  it('unlinks a Venmo repayment and removes a cash one', () => {
    state.repayments.push({ settlementId: 'cash-1', splitId: 'rob', amount: 23, venmoTransactionId: null, description: null, date: '2026-11-12' });
    renderModal();
    fireEvent.click(screen.getByRole('button', { name: 'Unmatch' }));
    expect(unlinkMutate).toHaveBeenCalledWith('v1', expect.anything());
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(removeMutate).toHaveBeenCalledWith('cash-1', expect.anything());
  });
});
