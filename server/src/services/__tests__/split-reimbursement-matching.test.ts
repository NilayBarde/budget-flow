import { describe, it, expect } from 'vitest';
import {
  findMatchingSplitExpense,
  type SplitExpenseCandidate,
} from '../split-reimbursement-matching.js';

const candidate = (
  overrides: Partial<SplitExpenseCandidate> = {},
): SplitExpenseCandidate => ({
  id: 'expense-1',
  merchant: 'Olive Garden',
  date: '2026-11-01',
  othersShare: 75,
  ...overrides,
});

describe('findMatchingSplitExpense', () => {
  it('matches an exact amount shortly after the expense date', () => {
    const match = findMatchingSplitExpense(
      { amount: 75, date: '2026-11-03' },
      [candidate()],
    );
    expect(match?.id).toBe('expense-1');
  });

  it('matches within the small amount tolerance', () => {
    const match = findMatchingSplitExpense(
      { amount: 75.4, date: '2026-11-03' },
      [candidate({ othersShare: 75 })],
    );
    expect(match?.id).toBe('expense-1');
  });

  it('does not match when the amount is outside tolerance', () => {
    const match = findMatchingSplitExpense(
      { amount: 60, date: '2026-11-03' },
      [candidate({ othersShare: 75 })],
    );
    expect(match).toBeNull();
  });

  it('does not match a return that precedes the expense date', () => {
    const match = findMatchingSplitExpense(
      { amount: 75, date: '2026-10-30' },
      [candidate({ date: '2026-11-01' })],
    );
    expect(match).toBeNull();
  });

  it('does not match outside the 30-day window', () => {
    const match = findMatchingSplitExpense(
      { amount: 75, date: '2026-12-05' },
      [candidate({ date: '2026-11-01' })],
    );
    expect(match).toBeNull();
  });

  it('matches right at the 30-day window boundary', () => {
    const match = findMatchingSplitExpense(
      { amount: 75, date: '2026-12-01' },
      [candidate({ date: '2026-11-01' })],
    );
    expect(match?.id).toBe('expense-1');
  });

  it('ignores candidates with no "others" share', () => {
    const match = findMatchingSplitExpense(
      { amount: 0, date: '2026-11-03' },
      [candidate({ othersShare: 0 })],
    );
    expect(match).toBeNull();
  });

  it('prefers the closer amount when multiple candidates qualify', () => {
    const match = findMatchingSplitExpense(
      { amount: 75, date: '2026-11-05' },
      [
        candidate({ id: 'far-amount', othersShare: 74 }),
        candidate({ id: 'exact-amount', othersShare: 75 }),
      ],
    );
    expect(match?.id).toBe('exact-amount');
  });

  it('prefers the closer date when amounts tie', () => {
    const match = findMatchingSplitExpense(
      { amount: 75, date: '2026-11-10' },
      [
        candidate({ id: 'far-date', date: '2026-10-20', othersShare: 75 }),
        candidate({ id: 'near-date', date: '2026-11-05', othersShare: 75 }),
      ],
    );
    expect(match?.id).toBe('near-date');
  });

  it('returns null with no candidates', () => {
    expect(findMatchingSplitExpense({ amount: 75, date: '2026-11-03' }, [])).toBeNull();
  });
});
