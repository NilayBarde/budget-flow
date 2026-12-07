import { describe, it, expect, vi, beforeEach } from 'vitest';

type Row = Record<string, unknown> & { id: string };
const db = { rows: [] as Row[] };

// A small in-memory stand-in for the supabase query builder: eq filters, maybeSingle, update.
vi.mock('../../db/supabase.js', () => {
  const from = () => {
    const filters: [string, unknown][] = [];
    let patch: Record<string, unknown> | null = null;
    const matching = () => db.rows.filter(r => filters.every(([k, v]) => r[k] === v));
    const builder: Record<string, unknown> = {
      select: () => builder,
      update: (values: Record<string, unknown>) => { patch = values; return builder; },
      eq: (k: string, v: unknown) => { filters.push([k, v]); return builder; },
      maybeSingle: () => Promise.resolve({ data: matching()[0] ?? null, error: null }),
      then: (resolve: (v: unknown) => unknown) => {
        if (patch) for (const r of matching()) Object.assign(r, patch);
        return resolve({ data: null, error: null });
      },
    };
    return builder;
  };
  return { supabase: { from } };
});

const { pairTransactions, markExternalTransfer, unpairTransaction, TransferPairError } = await import('../transfer-pairs.js');

const leg = (over: Partial<Row> & { id: string }): Row => ({
  account_id: 'capone', amount: 500, date: '2026-03-10', pending: false, is_venmo_settlement: false,
  paired_transaction_id: null, transaction_type: 'investment', type_source: 'keyword', type_manually_set: false,
  category_id: 'cat', needs_review: true, ...over,
});
const row = (id: string) => db.rows.find(r => r.id === id)!;

describe('transfer pairs', () => {
  beforeEach(() => {
    db.rows = [
      leg({ id: 'out' }),
      leg({ id: 'in', account_id: 'wf', amount: -500, date: '2026-03-12', transaction_type: 'return' }),
    ];
  });

  it('pairs two legs as transfers the user typed, each pointing at the other', async () => {
    await pairTransactions('out', 'in');
    for (const [id, partner] of [['out', 'in'], ['in', 'out']]) {
      expect(row(id)).toMatchObject({
        transaction_type: 'transfer', type_source: 'user', type_manually_set: true,
        category_id: null, needs_review: false, paired_transaction_id: partner,
      });
    }
  });

  it('moves a link: the old partner no longer points back', async () => {
    db.rows.push(leg({ id: 'old', account_id: 'amex', amount: -500, paired_transaction_id: 'out' }));
    row('out').paired_transaction_id = 'old';
    await pairTransactions('out', 'in');
    expect(row('old').paired_transaction_id).toBeNull();
    expect(row('out').paired_transaction_id).toBe('in');
  });

  it('refuses rows that cannot be one move', async () => {
    await expect(pairTransactions('out', 'out')).rejects.toBeInstanceOf(TransferPairError);
    row('in').account_id = 'capone';
    await expect(pairTransactions('out', 'in')).rejects.toThrow('same account');
    row('in').account_id = 'wf';
    row('in').amount = -499;
    await expect(pairTransactions('out', 'in')).rejects.toThrow('amounts must match');
    row('in').amount = 500;
    await expect(pairTransactions('out', 'in')).rejects.toThrow('amounts must match');
    row('in').amount = -500;
    row('in').is_venmo_settlement = true;
    await expect(pairTransactions('out', 'in')).rejects.toThrow('payback');
    await expect(pairTransactions('out', 'missing')).rejects.toThrow('not found');
  });

  it('marks a transfer from an account not connected, dropping any partner', async () => {
    await pairTransactions('out', 'in');
    await markExternalTransfer('out');
    expect(row('out')).toMatchObject({ transaction_type: 'transfer', type_source: 'user', paired_transaction_id: null });
    expect(row('in').paired_transaction_id).toBeNull();
  });

  it('unpairs both sides and keeps their types', async () => {
    await pairTransactions('out', 'in');
    await unpairTransaction('in');
    expect(row('out')).toMatchObject({ paired_transaction_id: null, transaction_type: 'transfer' });
    expect(row('in')).toMatchObject({ paired_transaction_id: null, transaction_type: 'transfer' });
  });
});
