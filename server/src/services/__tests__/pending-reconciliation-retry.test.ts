import { describe, it, expect, vi, beforeEach } from 'vitest';

// A recording fake of the supabase calls the reconciliation makes.
interface Op {
  table: string;
  op: 'select' | 'insert' | 'update' | 'delete' | 'upsert';
  payload?: unknown;
  filters: [string, unknown][];
}
const db = {
  ops: [] as Op[],
  pending: null as Record<string, unknown> | null,
  /** How many splits each posted row already has, for example from an interrupted earlier attempt. */
  splitCountByParent: {} as Record<string, number>,
  /** Repayment rows recorded against splits: split_id per row. */
  settlementSplitIds: [] as string[],
  /** Splits already on each posted row (from an earlier attempt), plus any the code inserts. */
  postedSplits: {} as Record<string, { id: string; description: string; is_my_share: boolean }[]>,
  /** Calls that should fail, by name. */
  fail: new Set<'lookup' | 'carry_fields' | 'split_count' | 'mark_split' | 'insert_splits' | 'tags_select' | 'upsert_tags' | 'delete'>(),
};
const error = { code: 'XX000', message: 'boom' };

const makeBuilder = (table: string) => {
  const entry: Op = { table, op: 'select', filters: [] };
  const record = (op: Op['op'], payload?: unknown) => {
    entry.op = op;
    entry.payload = payload;
    db.ops.push(entry);
    return builder;
  };
  const builder: Record<string, unknown> = {
    select: () => builder,
    insert: (payload: unknown) => record('insert', payload),
    update: (payload: unknown) => record('update', payload),
    upsert: (payload: unknown) => record('upsert', payload),
    delete: () => record('delete'),
    eq: (column: string, value: unknown) => {
      entry.filters.push([column, value]);
      return builder;
    },
    in: (column: string, values: unknown[]) => {
      entry.filters.push([column, values]);
      return builder;
    },
    maybeSingle: async () => (db.fail.has('lookup') ? { data: null, error } : { data: db.pending, error: null }),
    then: (resolve: (value: unknown) => unknown) => {
      if (table === 'transaction_splits' && entry.op === 'select') {
        if (db.fail.has('split_count')) return resolve({ data: null, count: null, error });
        // Honors the parent filter, so a query that forgot it would read the wrong row's count.
        const parent = entry.filters.find(([column]) => column === 'parent_transaction_id')?.[1] as string;
        const rows = db.postedSplits[parent] ?? [];
        return resolve({ data: rows, count: db.splitCountByParent[parent] ?? rows.length, error: null });
      }
      if (table === 'transaction_split_settlements' && entry.op === 'select') {
        const ids = entry.filters.find(([column]) => column === 'split_id')?.[1] as string[];
        return resolve({ data: db.settlementSplitIds.filter((id) => ids.includes(id)).map((split_id) => ({ split_id })), error: null });
      }
      if (table === 'transaction_splits' && entry.op === 'insert') {
        if (db.fail.has('insert_splits')) return resolve({ data: null, error });
        for (const row of entry.payload as { id: string; parent_transaction_id: string; description: string; is_my_share: boolean }[]) {
          (db.postedSplits[row.parent_transaction_id] ??= []).push(row);
        }
        return resolve({ data: null, error: null });
      }
      if (table === 'transactions' && entry.op === 'update') {
        // The update that marks the row as split is told apart from the one that carries fields over.
        const markingSplit = Boolean((entry.payload as { is_split?: boolean }).is_split);
        return resolve({ data: null, error: db.fail.has(markingSplit ? 'mark_split' : 'carry_fields') ? error : null });
      }
      if (table === 'transactions' && entry.op === 'delete') return resolve({ data: null, error: db.fail.has('delete') ? error : null });
      if (table === 'transaction_tags' && entry.op === 'select') {
        return resolve(db.fail.has('tags_select') ? { data: null, error } : { data: [{ tag_id: 'tag-1' }], error: null });
      }
      if (table === 'transaction_tags' && entry.op === 'upsert') return resolve({ data: null, error: db.fail.has('upsert_tags') ? error : null });
      return resolve({ data: null, error: null });
    },
  };
  return builder;
};

vi.mock('../../db/supabase.js', () => ({ supabase: { from: (table: string) => makeBuilder(table) } }));

const { reconcilePendingTransaction, postedSplitId } = await import('../pending-reconciliation.js');

const splitPending = {
  id: 'pending-row',
  amount: 40,
  category_id: 'cat-1',
  notes: null,
  merchant_display_name: null,
  merchant_name: 'Cafe',
  is_split: true,
  needs_review: false,
  splits: [
    { id: 'pending-mine', amount: 20, description: 'mine', is_my_share: true },
    { id: 'pending-friend', amount: 20, description: 'friend', is_my_share: false },
  ],
};

const opsOf = (table: string, op: Op['op']) => db.ops.filter(o => o.table === table && o.op === op);

describe('reconcilePendingTransaction', () => {
  beforeEach(() => {
    db.ops = [];
    db.pending = null;
    db.splitCountByParent = {};
    db.settlementSplitIds = [];
    db.postedSplits = {};
    db.fail = new Set();
  });

  describe('repayments linked while the charge was pending', () => {
    it('moves them to the new splits before deleting the pending row, and keeps a repaid split at what was paid', async () => {
      db.pending = splitPending;
      db.settlementSplitIds = ['pending-friend'];

      await reconcilePendingTransaction('posted-row', 50, 'plaid-pending');

      const rows = opsOf('transaction_splits', 'insert')[0].payload as { id: string; amount: number; description: string }[];
      // The friend paid 20, so their split stays 20 and the user's share takes the 10 tip.
      expect(rows.map(r => [r.description, r.amount])).toEqual([['mine', 30], ['friend', 20]]);
      expect(rows.map(r => r.id)).toEqual([postedSplitId('posted-row', 'pending-mine'), postedSplitId('posted-row', 'pending-friend')]);

      const moves = opsOf('transaction_split_settlements', 'update');
      expect(moves).toContainEqual(
        expect.objectContaining({ payload: { split_id: postedSplitId('posted-row', 'pending-friend') }, filters: [['split_id', 'pending-friend']] }),
      );
      expect(moves).toContainEqual(
        expect.objectContaining({ payload: { my_share_split_id: postedSplitId('posted-row', 'pending-mine') }, filters: [['my_share_split_id', 'pending-mine']] }),
      );
      // Every move happens before the pending row (and with it the old splits) is deleted.
      const lastMove = Math.max(...moves.map(m => db.ops.indexOf(m)));
      expect(lastMove).toBeLessThan(db.ops.indexOf(opsOf('transactions', 'delete')[0]));
    });

    it('still moves them on a retry that skips copying the splits, using the same derived ids', async () => {
      db.pending = splitPending;
      db.settlementSplitIds = ['pending-friend'];
      db.postedSplits = {
        'posted-row': [
          { id: postedSplitId('posted-row', 'pending-mine'), description: 'mine', is_my_share: true },
          { id: postedSplitId('posted-row', 'pending-friend'), description: 'friend', is_my_share: false },
        ],
      };

      await reconcilePendingTransaction('posted-row', 50, 'plaid-pending');

      expect(opsOf('transaction_splits', 'insert')).toHaveLength(0);
      expect(opsOf('transaction_split_settlements', 'update')).toContainEqual(
        expect.objectContaining({ payload: { split_id: postedSplitId('posted-row', 'pending-friend') } }),
      );
    });
  });

  describe('review fixes', () => {
    it('matches on label and whose share it is when an older attempt copied the splits under random ids', async () => {
      db.pending = splitPending;
      db.settlementSplitIds = ['pending-friend'];
      db.postedSplits = {
        'posted-row': [
          { id: 'random-mine', description: 'mine', is_my_share: true },
          { id: 'random-friend', description: 'friend', is_my_share: false },
        ],
      };

      await reconcilePendingTransaction('posted-row', 50, 'plaid-pending');

      const moves = opsOf('transaction_split_settlements', 'update').map((o) => o.payload);
      expect(moves).toContainEqual({ split_id: 'random-friend' });
      expect(moves).toContainEqual({ my_share_split_id: 'random-mine' });
    });

    it('never points a repayment at a split that does not exist', async () => {
      db.pending = splitPending;
      db.settlementSplitIds = ['pending-friend'];
      db.postedSplits = { 'posted-row': [{ id: 'unrelated', description: 'someone else', is_my_share: false }] };

      await reconcilePendingTransaction('posted-row', 50, 'plaid-pending');

      expect(opsOf('transaction_split_settlements', 'update').filter((o) => 'split_id' in (o.payload as object))).toEqual([]);
    });

    it('copies and moves splits even when the pending row is not flagged as split', async () => {
      db.pending = { ...splitPending, is_split: false };
      db.settlementSplitIds = ['pending-friend'];

      await reconcilePendingTransaction('posted-row', 50, 'plaid-pending');

      expect(opsOf('transaction_splits', 'insert')).toHaveLength(1);
      expect(opsOf('transaction_split_settlements', 'update').map((o) => o.payload)).toContainEqual({
        split_id: postedSplitId('posted-row', 'pending-friend'),
      });
    });
  });

  it('derives a stable, well-formed uuid for each copied split', () => {
    const id = postedSplitId('posted-row', 'pending-friend');
    expect(id).toBe(postedSplitId('posted-row', 'pending-friend'));
    expect(id).not.toBe(postedSplitId('posted-row', 'pending-mine'));
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('copies the splits onto the posted row, scaled to its total, then removes the pending row', async () => {
    db.pending = splitPending;

    expect(await reconcilePendingTransaction('posted-row', 50, 'plaid-pending')).toBe(true);

    const [insert] = opsOf('transaction_splits', 'insert');
    const rows = insert.payload as { parent_transaction_id: string; amount: number }[];
    expect(rows.map(r => r.parent_transaction_id)).toEqual(['posted-row', 'posted-row']);
    expect(rows.reduce((total, r) => total + r.amount, 0)).toBeCloseTo(50, 2);
    expect(opsOf('transactions', 'delete').map(o => o.filters)).toEqual([[['id', 'pending-row']]]);
  });

  it('carries a "do not split" decision onto the posted row, so a dismissed charge does not come back when it posts', async () => {
    db.pending = { ...splitPending, is_split: false, splits: null, category_id: null, split_dismissed: true };

    await reconcilePendingTransaction('posted-row', 50, 'plaid-pending');

    const [carry] = opsOf('transactions', 'update');
    expect(carry.payload).toEqual({ split_dismissed: true });
    expect(carry.filters).toEqual([['id', 'posted-row']]);
  });

  it('does not write a dismissal when the pending row had none', async () => {
    db.pending = { ...splitPending, is_split: false, splits: null, category_id: null, split_dismissed: false };

    await reconcilePendingTransaction('posted-row', 50, 'plaid-pending');

    expect(opsOf('transactions', 'update')).toHaveLength(0);
  });

  it('does not copy the splits a second time when an interrupted attempt already did', async () => {
    // The first attempt copied the splits and stopped before deleting the pending row. The retry
    // must finish the job without leaving the posted row with doubled splits.
    db.pending = splitPending;
    db.splitCountByParent = { 'posted-row': 2 };

    expect(await reconcilePendingTransaction('posted-row', 50, 'plaid-pending')).toBe(true);

    expect(opsOf('transaction_splits', 'insert')).toHaveLength(0);
    expect(opsOf('transactions', 'delete')).toHaveLength(1);
  });

  it('only looks at the posted row\'s own splits, not another row\'s', async () => {
    db.pending = splitPending;
    db.splitCountByParent = { 'some-other-row': 5 };

    await reconcilePendingTransaction('posted-row', 50, 'plaid-pending');

    expect(opsOf('transaction_splits', 'insert')).toHaveLength(1);
  });

  describe('when a write fails, the pending row is kept so its edits are not lost', () => {
    const expectKeptAndThrown = async () => {
      await expect(reconcilePendingTransaction('posted-row', 50, 'plaid-pending')).rejects.toBeTruthy();
      expect(opsOf('transactions', 'delete')).toHaveLength(0);
    };

    it('when the pending row cannot be looked up, which must not read as "no pending row"', async () => {
      db.pending = splitPending;
      db.fail.add('lookup');
      await expect(reconcilePendingTransaction('posted-row', 50, 'plaid-pending')).rejects.toBeTruthy();
      expect(db.ops.filter(o => o.op !== 'select')).toEqual([]);
    });

    it('when the user fields cannot be carried over', async () => {
      db.pending = splitPending;
      db.fail.add('carry_fields');
      await expectKeptAndThrown();
    });

    it('when the pending row\'s tags cannot be read', async () => {
      db.pending = splitPending;
      db.fail.add('tags_select');
      await expectKeptAndThrown();
    });

    it('when the split count cannot be read', async () => {
      db.pending = splitPending;
      db.fail.add('split_count');
      await expectKeptAndThrown();
      // It also must not guess "no splits" and copy them again.
      expect(opsOf('transaction_splits', 'insert')).toHaveLength(0);
    });

    it('when the posted row cannot be marked as split', async () => {
      db.pending = splitPending;
      db.fail.add('mark_split');
      await expectKeptAndThrown();
    });

    it('when the splits cannot be copied', async () => {
      db.pending = splitPending;
      db.fail.add('insert_splits');
      await expectKeptAndThrown();
    });

    it('when the tags cannot be copied', async () => {
      db.pending = splitPending;
      db.fail.add('upsert_tags');
      await expectKeptAndThrown();
    });
  });

  it('reports a failed final delete instead of claiming success, so the retry removes the pending row', async () => {
    db.pending = splitPending;
    db.fail.add('delete');

    await expect(reconcilePendingTransaction('posted-row', 50, 'plaid-pending')).rejects.toBeTruthy();
  });

  it('does nothing once the pending row is gone, so running it again is harmless', async () => {
    db.pending = null;

    expect(await reconcilePendingTransaction('posted-row', 50, 'plaid-pending')).toBe(false);

    expect(db.ops.filter(o => o.op !== 'select')).toEqual([]);
  });

  it('does nothing when the posted transaction has no pending predecessor', async () => {
    expect(await reconcilePendingTransaction('posted-row', 50, null)).toBe(false);
    expect(db.ops).toEqual([]);
  });

  describe('decisions made while the charge was pending', () => {
    const plain = { id: 'pending-row', amount: 40, category_id: null, notes: null, merchant_display_name: null, merchant_name: 'Cafe', is_split: false, needs_review: false, splits: [] };
    const carried = () => opsOf('transactions', 'update').find(o => o.filters.some(([c, v]) => c === 'id' && v === 'posted-row'))?.payload as Record<string, unknown>;
    const deleteIndex = () => db.ops.findIndex(o => o.table === 'transactions' && o.op === 'delete');

    it('keeps a type the user set, and the record that they set it', async () => {
      db.pending = { ...plain, transaction_type: 'transfer', type_manually_set: true, type_source: 'user' };
      await reconcilePendingTransaction('posted-row', 40, 'plaid-pending');
      expect(carried()).toMatchObject({ transaction_type: 'transfer', type_manually_set: true, type_source: 'user' });
    });

    it('leaves a detected type to the posted row', async () => {
      db.pending = { ...plain, transaction_type: 'expense', type_manually_set: false, type_source: 'plaid' };
      await reconcilePendingTransaction('posted-row', 40, 'plaid-pending');
      expect(carried() ?? {}).not.toHaveProperty('transaction_type');
    });

    it('keeps a date moved by hand, and the recurring, duplicate and not a payback marks', async () => {
      db.pending = { ...plain, date: '2026-12-01', date_manually_set: true, is_recurring: true, possible_duplicate_dismissed: true, venmo_settlement_dismissed: true };
      await reconcilePendingTransaction('posted-row', 40, 'plaid-pending');
      expect(carried()).toMatchObject({ date: '2026-12-01', date_manually_set: true, is_recurring: true, possible_duplicate_dismissed: true, venmo_settlement_dismissed: true });
    });

    it('moves a payback link and the rows it added to the posted row before deleting the pending one', async () => {
      db.pending = { ...plain, amount: -98, transaction_type: 'transfer', type_manually_set: false, is_venmo_settlement: true, pre_settlement_type: 'return' };
      await reconcilePendingTransaction('posted-row', -98, 'plaid-pending');

      expect(carried()).toMatchObject({ is_venmo_settlement: true, transaction_type: 'transfer', pre_settlement_type: 'return', category_id: null });
      const link = db.ops.findIndex(o => o.table === 'transaction_split_settlements' && o.op === 'update' && (o.payload as Record<string, unknown>).venmo_transaction_id === 'posted-row');
      const extra = db.ops.findIndex(o => o.table === 'transactions' && o.op === 'update' && (o.payload as Record<string, unknown>).settlement_extra_of === 'posted-row');
      expect(db.ops[link].filters).toEqual([['venmo_transaction_id', 'pending-row']]);
      expect(db.ops[extra].filters).toEqual([['settlement_extra_of', 'pending-row']]);
      expect(link).toBeLessThan(deleteIndex());
      expect(extra).toBeLessThan(deleteIndex());
    });

    it('hands a transfer partner over to the posted row before deleting the pending one', async () => {
      db.pending = { ...plain, paired_transaction_id: 'partner' };
      await reconcilePendingTransaction('posted-row', 40, 'plaid-pending');

      const toPosted = db.ops.findIndex(o => o.op === 'update' && (o.payload as Record<string, unknown>).paired_transaction_id === 'partner');
      const back = db.ops.findIndex(o => o.op === 'update' && (o.payload as Record<string, unknown>).paired_transaction_id === 'posted-row');
      expect(db.ops[back].filters).toEqual([['id', 'partner'], ['paired_transaction_id', 'pending-row']]);
      expect(toPosted).toBeLessThan(deleteIndex());
      expect(back).toBeLessThan(deleteIndex());
    });
  });
});
