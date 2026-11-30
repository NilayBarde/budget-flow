import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock the supabase module before importing the module under test
const mockUpdateEq = vi.fn();
const mockUpdate = vi.fn(() => ({ eq: mockUpdateEq }));
const mockLte = vi.fn();
const mockGte = vi.fn(() => ({ lte: mockLte }));
const mockEq2 = vi.fn(() => ({ gte: mockGte }));
const mockEq1 = vi.fn(() => ({ eq: mockEq2 }));
const mockSelect = vi.fn(() => ({ eq: mockEq1 }));
const mockFrom = vi.fn(() => ({ select: mockSelect, update: mockUpdate }));

vi.mock('../../db/supabase.js', () => ({
  supabase: { from: mockFrom },
}));

const { flagIfDuplicateReimbursement } = await import('../reimbursement-flagging.js');

describe('flagIfDuplicateReimbursement', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUpdateEq.mockResolvedValue({ error: null });
  });

  it('flags the return when a matching split expense is found', async () => {
    mockLte.mockResolvedValue({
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
    });

    const flagged = await flagIfDuplicateReimbursement('return-1', 75, '2026-11-03');

    expect(flagged).toBe(true);
    expect(mockUpdate).toHaveBeenCalledWith({ possible_duplicate_of: 'expense-1' });
    expect(mockUpdateEq).toHaveBeenCalledWith('id', 'return-1');
  });

  it('does not flag when no split expense matches', async () => {
    mockLte.mockResolvedValue({
      data: [
        {
          id: 'expense-1',
          merchant_name: 'Olive Garden',
          date: '2026-11-01',
          splits: [{ amount: 10, is_my_share: false }],
        },
      ],
    });

    const flagged = await flagIfDuplicateReimbursement('return-1', 75, '2026-11-03');

    expect(flagged).toBe(false);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('does not flag when there are no candidate split expenses', async () => {
    mockLte.mockResolvedValue({ data: [] });

    const flagged = await flagIfDuplicateReimbursement('return-1', 75, '2026-11-03');

    expect(flagged).toBe(false);
    expect(mockUpdate).not.toHaveBeenCalled();
  });
});
