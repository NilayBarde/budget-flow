import { describe, it, expect, vi, beforeEach } from 'vitest';

// Minimal chainable Supabase stand-in, same style as venmo-settlement-reconciliation.test.ts.
const state = {
  accounts: [] as { id: string; institution_name: string | null; account_name: string | null }[],
  transactions: [] as Record<string, unknown>[],
  updates: [] as { id: string; values: Record<string, unknown> }[],
};

const resetState = () => {
  state.accounts = [];
  state.transactions = [];
  state.updates = [];
};

const tableData = (table: string): Record<string, unknown>[] => {
  if (table === 'accounts') return state.accounts;
  if (table === 'transactions') return state.transactions;
  throw new Error(`unexpected table ${table}`);
};

vi.mock('../../db/supabase.js', () => ({
  supabase: {
    from: (table: string) => {
      let filtered = [...tableData(table)];
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: (col: string, val: unknown) => {
          filtered = filtered.filter((r) => r[col] === val);
          return builder;
        },
        in: (col: string, vals: unknown[]) => {
          filtered = filtered.filter((r) => vals.includes(r[col]));
          return builder;
        },
        order: () => builder,
        range: () => Promise.resolve({ data: filtered, error: null }),
        update: (values: Record<string, unknown>) => ({
          eq: (col: string, val: unknown) => {
            const row = tableData(table).find((r) => r[col] === val);
            if (row) Object.assign(row, values);
            state.updates.push({ id: val as string, values });
            return Promise.resolve({ data: null, error: null });
          },
        }),
        then: (resolve: (v: { data: unknown; error: null }) => void) => resolve({ data: filtered, error: null }),
      };
      return builder;
    },
  },
}));

const { findMistypedVenmoTransactions, applyVenmoTypeFixes } = await import('../venmo-type-backfill.js');

const venmoAccount = { id: 'acct-venmo', institution_name: 'Venmo', account_name: 'Venmo' };
const transferRow = (overrides: Record<string, unknown> = {}) => ({
  id: 'txn-1',
  account_id: 'acct-venmo',
  date: '2026-11-01',
  amount: -25,
  merchant_name: 'Venmo',
  original_description: 'Venmo payment',
  transaction_type: 'transfer',
  type_manually_set: false,
  is_venmo_settlement: false,
  plaid_category: { primary: 'TRANSFER_IN' },
  ...overrides,
});

describe('findMistypedVenmoTransactions', () => {
  beforeEach(resetState);

  it('finds an unmatched Venmo transfer that would now be typed differently', async () => {
    state.accounts = [venmoAccount];
    state.transactions = [transferRow()];

    const fixes = await findMistypedVenmoTransactions();

    expect(fixes).toEqual([
      { id: 'txn-1', date: '2026-11-01', amount: -25, merchant_name: 'Venmo', next_type: 'return' },
    ]);
  });

  it('skips a manually-typed row', async () => {
    state.accounts = [venmoAccount];
    state.transactions = [transferRow({ type_manually_set: true })];

    expect(await findMistypedVenmoTransactions()).toEqual([]);
  });

  it('skips a matched settlement (is_venmo_settlement true)', async () => {
    state.accounts = [venmoAccount];
    state.transactions = [transferRow({ is_venmo_settlement: true })];

    expect(await findMistypedVenmoTransactions()).toEqual([]);
  });

  it('skips a transfer that is still correctly a transfer under the fixed logic', async () => {
    state.accounts = [venmoAccount];
    // Explicit transfer wording still wins even inside a Venmo account.
    state.transactions = [transferRow({ merchant_name: 'Venmo Autopay' })];

    expect(await findMistypedVenmoTransactions()).toEqual([]);
  });

  it('ignores transfers outside any linked Venmo account', async () => {
    state.accounts = [{ id: 'acct-chase', institution_name: 'Chase', account_name: 'Checking' }];
    state.transactions = [transferRow({ account_id: 'acct-chase' })];

    expect(await findMistypedVenmoTransactions()).toEqual([]);
  });

  it('returns nothing when no Venmo account is linked', async () => {
    state.accounts = [];
    state.transactions = [transferRow()];

    expect(await findMistypedVenmoTransactions()).toEqual([]);
  });
});

describe('applyVenmoTypeFixes', () => {
  beforeEach(resetState);

  it('writes the new type and flags the row for review', async () => {
    state.transactions = [transferRow()];

    await applyVenmoTypeFixes([{ id: 'txn-1', date: '2026-11-01', amount: -25, merchant_name: 'Venmo', next_type: 'return' }]);

    expect(state.transactions[0]).toMatchObject({ transaction_type: 'return', needs_review: true });
  });
});
