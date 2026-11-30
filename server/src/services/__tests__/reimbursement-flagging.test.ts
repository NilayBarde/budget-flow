import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock the supabase module before importing the module under test. The service chains
// a handful of query-builder methods (select/eq/is/gte/lte) before resolving — a single
// chainable mock that resolves to `queryResult` at every step covers every call shape
// without hard-coding each function's exact chain.
let queryResult: { data: unknown } = { data: null };
const mockUpdateEq = vi.fn().mockResolvedValue({ error: null });
const mockUpdate = vi.fn(() => ({ eq: mockUpdateEq }));

const chainable = (): Record<string, unknown> => {
  const builder: Record<string, unknown> = {
    select: vi.fn(() => builder),
    eq: vi.fn(() => builder),
    is: vi.fn(() => builder),
    gte: vi.fn(() => builder),
    lte: vi.fn(() => Promise.resolve(queryResult)),
    update: mockUpdate,
  };
  return builder;
};

const mockFrom = vi.fn(() => chainable());

vi.mock('../../db/supabase.js', () => ({
  supabase: { from: mockFrom },
}));

const { flagIfDuplicateReimbursement, flagExistingReturnForNewSplit } = await import(
  '../reimbursement-flagging.js'
);

describe('flagIfDuplicateReimbursement', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUpdateEq.mockResolvedValue({ error: null });
  });

  it('flags the return when a matching split expense is found', async () => {
    queryResult = {
      data: [
        {
          id: 'expense-1',
          merchant_name: 'Olive Garden',
          date: '2026-11-01',
          splits: [
            { amount: 25, is_my_share: true },
            { amount: 75, is_my_share: false },
          ],
        },
      ],
    };

    const flagged = await flagIfDuplicateReimbursement('return-1', 75, '2026-11-03');

    expect(flagged).toBe(true);
    expect(mockUpdate).toHaveBeenCalledWith({ possible_duplicate_of: 'expense-1' });
    expect(mockUpdateEq).toHaveBeenCalledWith('id', 'return-1');
  });

  it('does not flag when no split expense matches', async () => {
    queryResult = {
      data: [
        {
          id: 'expense-1',
          merchant_name: 'Olive Garden',
          date: '2026-11-01',
          splits: [{ amount: 10, is_my_share: false }],
        },
      ],
    };

    const flagged = await flagIfDuplicateReimbursement('return-1', 75, '2026-11-03');

    expect(flagged).toBe(false);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('does not flag when there are no candidate split expenses', async () => {
    queryResult = { data: [] };

    const flagged = await flagIfDuplicateReimbursement('return-1', 75, '2026-11-03');

    expect(flagged).toBe(false);
    expect(mockUpdate).not.toHaveBeenCalled();
  });
});

describe('flagExistingReturnForNewSplit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUpdateEq.mockResolvedValue({ error: null });
  });

  it('flags an existing Venmo return that matches a newly-split expense', async () => {
    queryResult = {
      data: [
        {
          id: 'return-1',
          amount: -75,
          date: '2026-11-03',
          merchant_name: 'Venmo',
          original_description: 'VENMO PAYMENT',
        },
      ],
    };

    const flagged = await flagExistingReturnForNewSplit('expense-1', 75, '2026-11-01');

    expect(flagged).toBe(true);
    expect(mockUpdate).toHaveBeenCalledWith({ possible_duplicate_of: 'expense-1' });
    expect(mockUpdateEq).toHaveBeenCalledWith('id', 'return-1');
  });

  it('ignores a matching return whose text is not a P2P app', async () => {
    queryResult = {
      data: [
        {
          id: 'return-1',
          amount: -75,
          date: '2026-11-03',
          merchant_name: 'Amazon',
          original_description: 'AMAZON.COM REFUND',
        },
      ],
    };

    const flagged = await flagExistingReturnForNewSplit('expense-1', 75, '2026-11-01');

    expect(flagged).toBe(false);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('does nothing when othersShare is zero', async () => {
    const flagged = await flagExistingReturnForNewSplit('expense-1', 0, '2026-11-01');

    expect(flagged).toBe(false);
    expect(mockFrom).not.toHaveBeenCalled();
  });

  it('does not flag when there are no candidate returns', async () => {
    queryResult = { data: [] };

    const flagged = await flagExistingReturnForNewSplit('expense-1', 75, '2026-11-01');

    expect(flagged).toBe(false);
    expect(mockUpdate).not.toHaveBeenCalled();
  });
});
