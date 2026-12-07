import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { Transaction } from '../../../types';
import { TransactionRow } from '../TransactionRow';

const baseTransaction: Transaction = {
  id: 'txn-1',
  account_id: 'acc-1',
  plaid_transaction_id: null,
  amount: 50,
  date: '2026-10-05',
  merchant_name: 'Test Merchant',
  original_description: null,
  merchant_display_name: null,
  category_id: null,
  transaction_type: 'expense',
  is_split: false,
  parent_transaction_id: null,
  is_recurring: false,
  needs_review: false,
  pending: false,
  plaid_category: null,
  notes: null,
  created_at: '2026-10-05T00:00:00Z',
};

describe('TransactionRow', () => {
  it('shows an "Awaiting $X" badge when pendingSettlementAmount is set', () => {
    render(
      <TransactionRow
        transaction={{ ...baseTransaction, is_split: true }}
        onEdit={vi.fn()}
        onSplit={vi.fn()}
        onDelete={vi.fn()}
        pendingSettlementAmount={25}
      />,
    );
    expect(screen.getAllByText('Awaiting $25.00').length).toBeGreaterThan(0);
  });

  it('shows no settlement badge when pendingSettlementAmount is absent', () => {
    render(
      <TransactionRow
        transaction={{ ...baseTransaction, is_split: true }}
        onEdit={vi.fn()}
        onSplit={vi.fn()}
        onDelete={vi.fn()}
      />,
    );
    expect(screen.queryByText(/Awaiting/)).toBeNull();
  });

  const renderRow = (overrides: Partial<Transaction>) =>
    render(<TransactionRow transaction={{ ...baseTransaction, ...overrides }} onEdit={vi.fn()} onSplit={vi.fn()} onDelete={vi.fn()} />);

  it('labels a matched payback with what it pays for, instead of a bare Transfer', () => {
    renderRow({ amount: -84.25, transaction_type: 'transfer', is_venmo_settlement: true, repays: ['Con Edison'] });
    expect(screen.getAllByText('Payback for Con Edison').length).toBeGreaterThan(0);
    expect(screen.queryByText('Transfer')).toBeNull();
  });

  it('counts the purchases when a payback covers several', () => {
    renderRow({ amount: -68.33, transaction_type: 'transfer', is_venmo_settlement: true, repays: ['Duane Reade', 'New Fine Wine'] });
    expect(screen.getAllByText('Payback for 2 purchases').length).toBeGreaterThan(0);
  });

  it('still says Transfer for an ordinary transfer', () => {
    renderRow({ amount: -993, transaction_type: 'transfer' });
    expect(screen.getAllByText('Transfer').length).toBeGreaterThan(0);
  });

  it('marks a row a payback created (extra or netted) as part of it', () => {
    renderRow({ amount: -4.99, transaction_type: 'income', settlement_extra_of: 'pay-1' });
    expect(screen.getAllByText('Part of a payback').length).toBeGreaterThan(0);
  });
});
