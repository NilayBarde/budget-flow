import { describe, it, expect, vi, beforeEach } from 'vitest';

// A minimal chainable stand-in for the Supabase query builder, tracking inserts/updates by table
// so assertions can check exactly what was written without a real database.
const state = {
  accounts: [] as { id: string; institution_name: string | null; account_name: string | null }[],
  transactions: [] as Record<string, unknown>[],
  splits: [] as Record<string, unknown>[],
  settlements: [] as Record<string, unknown>[],
  categories: [] as Record<string, unknown>[],
  appSettings: [] as Record<string, unknown>[],
  inserts: [] as { table: string; rows: Record<string, unknown>[] }[],
  updates: [] as { table: string; values: Record<string, unknown>; id: string }[],
  gteCalls: [] as { table: string; col: string; val: string }[],
  rangeCalls: [] as { table: string; from: number; to: number }[],
  /** Every write, in order, as `table:op`. */
  writes: [] as string[],
  /** Every supabase.rpc call, in order. */
  rpcCalls: [] as { fn: string; args: Record<string, unknown> }[],
};

const resetState = () => {
  state.accounts = [];
  state.transactions = [];
  state.splits = [];
  state.settlements = [];
  state.categories = [];
  state.appSettings = [];
  state.inserts = [];
  state.updates = [];
  state.gteCalls = [];
  state.rangeCalls = [];
  state.writes = [];
  state.rpcCalls = [];
};

// The real PostgREST default: a SELECT returns at most this many rows, without saying so.
const SUPABASE_ROW_CAP = 1000;

const daysAgo = (n: number) => new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

const tableData = (table: string): Record<string, unknown>[] => {
  if (table === 'accounts') return state.accounts;
  if (table === 'transactions') return state.transactions;
  if (table === 'transaction_splits') return state.splits;
  if (table === 'transaction_split_settlements') return state.settlements;
  if (table === 'categories') return state.categories;
  if (table === 'app_settings') return state.appSettings;
  throw new Error(`unexpected table ${table}`);
};

vi.mock('../../db/supabase.js', () => ({
  supabase: {
    rpc: (fn: string, args: Record<string, unknown>) => {
      state.writes.push(`rpc:${fn}`);
      state.rpcCalls.push({ fn, args });
      return Promise.resolve({ data: null, error: null });
    },
    from: (table: string) => {
      let filtered = [...tableData(table)];
      const orders: { col: string; ascending: boolean }[] = [];
      let range: [number, number] | null = null;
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
        gte: (col: string, val: string) => {
          state.gteCalls.push({ table, col, val });
          filtered = filtered.filter((r) => (r[col] as string) >= val);
          return builder;
        },
        lt: (col: string, val: number) => {
          filtered = filtered.filter((r) => (r[col] as number) < val);
          return builder;
        },
        is: (col: string, val: unknown) => {
          filtered = filtered.filter((r) => (r[col] ?? null) === val);
          return builder;
        },
        order: (col: string, opts?: { ascending?: boolean }) => {
          orders.push({ col, ascending: opts?.ascending ?? true });
          return builder;
        },
        // Like the real client, a page is cut from the filtered, ordered rows, and a query with no
        // .range is silently capped at 1000 rows — so a loader that forgets to page loses rows here
        // exactly as it would in production.
        range: (from: number, to: number) => {
          state.rangeCalls.push({ table, from, to });
          range = [from, to];
          return builder;
        },
        insert: (rows: Record<string, unknown>[]) => {
          state.writes.push(`${table}:insert`);
          state.inserts.push({ table, rows });
          tableData(table).push(...rows);
          return Promise.resolve({ data: rows, error: null });
        },
        upsert: (row: Record<string, unknown>) => {
          state.writes.push(`${table}:upsert`);
          const rows = tableData(table);
          const existing = rows.find((r) => r.key === row.key);
          if (existing) Object.assign(existing, row);
          else rows.push({ ...row });
          return Promise.resolve({ data: null, error: null });
        },
        delete: () => ({
          eq: (col: string, val: unknown) => {
            state.writes.push(`${table}:delete`);
            const remaining = tableData(table).filter((r) => r[col] !== val);
            tableData(table).length = 0;
            tableData(table).push(...remaining);
            return Promise.resolve({ data: null, error: null });
          },
        }),
        update: (values: Record<string, unknown>) => ({
          eq: (col: string, val: unknown) => {
            state.writes.push(`${table}:update`);
            const row = tableData(table).find((r) => r[col] === val);
            if (row) {
              Object.assign(row, values);
              state.updates.push({ table, values, id: val as string });
            }
            return Promise.resolve({ data: null, error: null });
          },
        }),
        then: (resolve: (v: { data: unknown; error: null }) => void) => {
          let rows = [...filtered];
          if (orders.length > 0) {
            rows.sort((a, b) => {
              for (const { col, ascending } of orders) {
                const av = a[col] as string;
                const bv = b[col] as string;
                if (av !== bv) return (av < bv ? -1 : 1) * (ascending ? 1 : -1);
              }
              return 0;
            });
          }
          rows = range ? rows.slice(range[0], range[1] + 1) : rows.slice(0, SUPABASE_ROW_CAP);
          return resolve({ data: rows, error: null });
        },
      };
      return builder;
    },
  },
}));

const {
  getSettlementSuggestions,
  loadPaybacksToMatch,
  healVenmoSettlementsAfterSync,
  linkVenmoSettlement,
  loadRepaymentsForTransaction,
  loadUnreviewedVenmoPayments,
  loadUnsettledSplits,
  recordCashSettlement,
  removeCashSettlement,
  setSenderIgnored,
  setVenmoPaymentDismissed,
  unlinkVenmoSettlement,
  CashSettlementNotFoundError,
  VenmoSettlementValidationError,
  VenmoTransactionNotFoundError,
} = await import('../venmo-settlement-reconciliation.js');

describe('venmo-settlement-reconciliation', () => {
  beforeEach(resetState);

  // Relative to today so the default lookback windows always include them.
  const DINNER_DATE = daysAgo(10);
  const DEPOSIT_DATE = daysAgo(8);

  const seedBasicScenario = () => {
    state.accounts = [
      { id: 'venmo-acct', institution_name: 'Venmo', account_name: null },
      { id: 'bank-acct', institution_name: 'Chase', account_name: 'Checking' },
    ];
    state.transactions = [
      {
        id: 'dinner-txn',
        account_id: 'bank-acct',
        amount: 75,
        date: DINNER_DATE,
        merchant_name: 'Kent Ale House',
        merchant_display_name: null,
        transaction_type: 'expense',
        is_venmo_settlement: false,
        venmo_settlement_dismissed: false,
      },
      {
        id: 'venmo-deposit',
        account_id: 'venmo-acct',
        amount: -26,
        date: DEPOSIT_DATE,
        merchant_name: 'Thomas Hodge "kent ale house"',
        original_description: 'Thomas Hodge "kent ale house"',
        plaid_category: { primary: 'TRANSFER_IN' },
        transaction_type: 'return',
        is_venmo_settlement: false,
        venmo_settlement_dismissed: false,
      },
    ];
    state.splits = [
      { id: 'split-mine', parent_transaction_id: 'dinner-txn', amount: 25, description: 'Your portion', is_my_share: true },
      { id: 'split-thomas', parent_transaction_id: 'dinner-txn', amount: 25, description: 'Thomas H', is_my_share: false },
      { id: 'split-other', parent_transaction_id: 'dinner-txn', amount: 25, description: 'Other', is_my_share: false },
    ];
  };

  describe('loadUnsettledSplits', () => {
    it('returns only the others-owe-me splits, with their labels', async () => {
      seedBasicScenario();
      expect(await loadUnsettledSplits()).toEqual([
        { splitId: 'split-other', transactionId: 'dinner-txn', splitDescription: 'Other', date: DINNER_DATE, remainingAmount: 25 },
        { splitId: 'split-thomas', transactionId: 'dinner-txn', splitDescription: 'Thomas H', date: DINNER_DATE, remainingAmount: 25 },
      ]);
    });

    it('counts cash and Venmo repayments alike toward what is settled', async () => {
      seedBasicScenario();
      state.settlements = [
        { id: 's1', split_id: 'split-thomas', venmo_transaction_id: null, amount: 20 },
        { id: 's2', split_id: 'split-other', venmo_transaction_id: 'venmo-deposit', amount: 25 },
      ];
      expect(await loadUnsettledSplits()).toEqual([
        expect.objectContaining({ splitId: 'split-thomas', remainingAmount: 5 }),
      ]);
    });

    it('leaves out splits older than the lookback window, and lists the rest newest first', async () => {
      state.transactions = [
        { id: 'ancient', account_id: 'bank-acct', amount: 40, date: daysAgo(400) },
        { id: 'older', account_id: 'bank-acct', amount: 40, date: daysAgo(30) },
        { id: 'newer', account_id: 'bank-acct', amount: 40, date: daysAgo(2) },
      ];
      // Inserted oldest-first, so a loader that does not sort returns them in the wrong order.
      state.splits = [
        { id: 'split-ancient', parent_transaction_id: 'ancient', amount: 20, is_my_share: false },
        { id: 'split-older', parent_transaction_id: 'older', amount: 20, is_my_share: false },
        { id: 'split-newer', parent_transaction_id: 'newer', amount: 20, is_my_share: false },
      ];

      expect((await loadUnsettledSplits()).map((s) => s.splitId)).toEqual(['split-newer', 'split-older']);
      expect((await loadUnsettledSplits(null)).map((s) => s.splitId)).toEqual(['split-newer', 'split-older', 'split-ancient']);
    });

    it('loads every unsettled split, not just the first 1000', async () => {
      state.transactions = [{ id: 'big-dinner', account_id: 'bank-acct', amount: 99999, date: DINNER_DATE }];
      state.splits = Array.from({ length: 1001 }, (_, i) => ({
        id: `split-${String(i).padStart(4, '0')}`,
        parent_transaction_id: 'big-dinner',
        amount: 1,
        is_my_share: false,
      }));
      expect(await loadUnsettledSplits()).toHaveLength(1001);
    });
  });

  describe('after a sync', () => {
    it('never links anything on its own', async () => {
      seedBasicScenario();
      // A payment that owes exactly a split's amount: the old matcher would have linked it.
      state.transactions[1].amount = -25;
      await healVenmoSettlementsAfterSync();
      expect(state.rpcCalls).toEqual([]);
      expect(state.inserts).toEqual([]);
      expect(state.transactions[1]).toMatchObject({ transaction_type: 'return', is_venmo_settlement: false });
    });

    it('resets a linked payment whose settlement rows were deleted with its split', async () => {
      seedBasicScenario();
      Object.assign(state.transactions[1], { transaction_type: 'transfer', is_venmo_settlement: true });
      await healVenmoSettlementsAfterSync();
      expect(state.transactions[1]).toMatchObject({ transaction_type: 'return', is_venmo_settlement: false, needs_review: true });
    });

    it('also deletes the income row a broken link made from money beyond the bill', async () => {
      seedBasicScenario();
      Object.assign(state.transactions[1], { transaction_type: 'transfer', is_venmo_settlement: true });
      state.transactions.push({ id: 'extra', amount: -5, transaction_type: 'income', settlement_extra_of: 'venmo-deposit' });
      await healVenmoSettlementsAfterSync();
      expect(state.transactions.map((t) => t.id)).not.toContain('extra');
    });

    it('does not touch a linked payment that still has its rows', async () => {
      seedBasicScenario();
      Object.assign(state.transactions[1], { transaction_type: 'transfer', is_venmo_settlement: true });
      state.settlements = [{ id: 's1', split_id: 'split-thomas', venmo_transaction_id: 'venmo-deposit', amount: 26 }];
      await healVenmoSettlementsAfterSync();
      expect(state.updates).toEqual([]);
    });
  });

  describe('loadUnreviewedVenmoPayments', () => {
    it('lists an incoming Venmo payment near an unsettled split, with its sender', async () => {
      seedBasicScenario();
      expect(await loadUnreviewedVenmoPayments()).toEqual([
        { id: 'venmo-deposit', date: DEPOSIT_DATE, amount: -26, merchantName: 'Thomas Hodge "kent ale house"', sender: 'Thomas Hodge' },
      ]);
    });

    it('leaves out linked, dismissed, outgoing, transfer and non-Venmo payments', async () => {
      seedBasicScenario();
      const base = { account_id: 'venmo-acct', date: DEPOSIT_DATE, merchant_name: 'X', is_venmo_settlement: false, venmo_settlement_dismissed: false, transaction_type: 'return' };
      state.transactions.push(
        { ...base, id: 'linked', amount: -10, is_venmo_settlement: true, transaction_type: 'transfer' },
        { ...base, id: 'dismissed', amount: -10, venmo_settlement_dismissed: true },
        { ...base, id: 'sent', amount: 10, transaction_type: 'expense' },
        { ...base, id: 'top-up', amount: -100, transaction_type: 'transfer' },
        { ...base, id: 'bank', amount: -10, account_id: 'bank-acct' },
      );
      expect((await loadUnreviewedVenmoPayments()).map((p) => p.id)).toEqual(['venmo-deposit']);
    });

    it('includes a Zelle into a bank account, which Plaid only tags TRANSFER_IN', async () => {
      seedBasicScenario();
      state.transactions.push({
        id: 'zelle',
        account_id: 'bank-acct',
        amount: -30,
        date: DEPOSIT_DATE,
        merchant_name: 'MARISSA PARAGANO',
        plaid_category: { primary: 'TRANSFER_IN' },
        transaction_type: 'return',
        is_venmo_settlement: false,
        venmo_settlement_dismissed: false,
      });
      expect((await loadUnreviewedVenmoPayments()).map((p) => p.id).sort()).toEqual(['venmo-deposit', 'zelle']);
    });

    it('leaves out the income row a link made from money beyond the bill', async () => {
      seedBasicScenario();
      state.transactions.push({
        id: 'extra',
        account_id: 'venmo-acct',
        amount: -4.99,
        date: DEPOSIT_DATE,
        merchant_name: 'Diva KC "Bootleg" (extra over the bill)',
        transaction_type: 'income',
        is_venmo_settlement: false,
        venmo_settlement_dismissed: false,
        settlement_extra_of: 'venmo-deposit',
      });
      expect((await loadUnreviewedVenmoPayments()).map((p) => p.id)).toEqual(['venmo-deposit']);
    });

    it('leaves out a credit on a credit card, which is a refund rather than a friend paying back', async () => {
      seedBasicScenario();
      state.accounts.push({ id: 'amex', institution_name: 'American Express', account_name: 'Platinum', account_type: 'credit card' } as never);
      state.transactions.push({
        id: 'resy',
        account_id: 'amex',
        amount: -33.63,
        date: DEPOSIT_DATE,
        merchant_name: 'Platinum Resy Credit',
        plaid_category: { primary: 'TRANSFER_IN' },
        transaction_type: 'return',
        is_venmo_settlement: false,
        venmo_settlement_dismissed: false,
      });
      expect((await loadUnreviewedVenmoPayments()).map((p) => p.id)).toEqual(['venmo-deposit']);
    });

    it('leaves out every payment from a sender the user always ignores, whatever the case', async () => {
      seedBasicScenario();
      await setSenderIgnored('thomas hodge', true);
      expect(await loadUnreviewedVenmoPayments()).toEqual([]);

      await setSenderIgnored('Thomas Hodge', false);
      expect((await loadUnreviewedVenmoPayments()).map((p) => p.id)).toEqual(['venmo-deposit']);
    });

    it('treats a stored ignore list that is not JSON as ignoring nobody', async () => {
      seedBasicScenario();
      state.appSettings = [{ key: 'payback_ignored_senders', value: 'not json' }];
      expect((await loadUnreviewedVenmoPayments()).map((p) => p.id)).toEqual(['venmo-deposit']);
    });

    it('leaves out a payment with no unsettled split within the window', async () => {
      seedBasicScenario();
      state.transactions[1].date = daysAgo(60);
      expect(await loadUnreviewedVenmoPayments()).toEqual([]);
    });
  });

  describe('loadPaybacksToMatch', () => {
    it('offers a one-tap confirm only when the split names the sender and owes exactly the payment', async () => {
      seedBasicScenario();
      state.transactions[1].amount = -25;
      const [match] = await loadPaybacksToMatch();
      expect(match.guess).toMatchObject({ splitId: 'split-thomas', purchaseDescription: 'Kent Ale House', confident: true });
    });

    it('still guesses, but asks the user to check, when the amount differs', async () => {
      seedBasicScenario();
      const [match] = await loadPaybacksToMatch();
      expect(match.guess).toMatchObject({ splitId: 'split-thomas', confident: false });
    });

    it('makes no guess from a split outside the window, even one with their name', async () => {
      seedBasicScenario();
      // Thomas's split (10 days ago) is 23 days from the payment; an unrelated split is 17 days away.
      state.transactions[1].date = daysAgo(33);
      state.transactions.push({ id: 'old-dinner', account_id: 'bank-acct', amount: 10, date: daysAgo(50), merchant_name: 'Old' });
      state.splits.push({ id: 'split-old', parent_transaction_id: 'old-dinner', amount: 10, description: 'Nobody', is_my_share: false });
      const [match] = await loadPaybacksToMatch();
      expect(match.guess).toBeNull();
    });

    it('makes no guess when nothing names the sender or owes the amount', async () => {
      seedBasicScenario();
      state.splits = state.splits.map((sp) => (sp.id === 'split-thomas' ? { ...sp, description: 'Other' } : sp));
      const [match] = await loadPaybacksToMatch();
      expect(match.guess).toBeNull();
    });
  });

  describe('netting', () => {
    it('refuses a category that does not exist', async () => {
      seedBasicScenario();
      await expect(
        linkVenmoSettlement('venmo-deposit', [{ splitId: 'split-thomas', amount: 30 }], { amount: 4, categoryId: 'no-such-category' }),
      ).rejects.toThrow('That category does not exist');
    });

    it('passes the netted amount and category to the database function', async () => {
      seedBasicScenario();
      state.categories = [{ id: 'dining' }];
      await linkVenmoSettlement('venmo-deposit', [{ splitId: 'split-thomas', amount: 30 }], { amount: 4, categoryId: 'dining' });
      expect(state.rpcCalls[0].args).toMatchObject({ p_owed_amount: 4, p_owed_category_id: 'dining' });
    });
  });

  describe('getSettlementSuggestions', () => {
    it('ranks the split labelled with the sender first and reports the user share', async () => {
      seedBasicScenario();
      const suggestions = await getSettlementSuggestions('venmo-deposit');
      expect(suggestions.map((s) => s.splitId)).toEqual(['split-thomas', 'split-other']);
      expect(suggestions[0]).toMatchObject({ purchaseDescription: 'Kent Ale House', namesSender: true, myShareAmount: 25 });
    });

    it('refuses a payment that is already linked', async () => {
      seedBasicScenario();
      state.transactions[1].is_venmo_settlement = true;
      await expect(getSettlementSuggestions('venmo-deposit')).rejects.toBeInstanceOf(VenmoSettlementValidationError);
    });
  });

  describe('linkVenmoSettlement', () => {
    it('records the planned rows in one database call, resizing the split to what was paid', async () => {
      seedBasicScenario();
      const plan = await linkVenmoSettlement('venmo-deposit', [{ splitId: 'split-thomas', amount: 26 }]);
      expect(state.rpcCalls).toEqual([
        {
          fn: 'record_split_settlement',
          args: {
            p_venmo_transaction_id: 'venmo-deposit',
            p_settlements: [{ split_id: 'split-thomas', amount: 26, amount_adjustment: 1, my_share_split_id: 'split-mine' }],
            p_extra_income: 0,
            p_income_category_id: null,
            p_owed_amount: 0,
            p_owed_category_id: null,
          },
        },
      ]);
      expect(plan.splitChanges).toEqual([
        { splitId: 'split-thomas', parentTransactionId: 'dinner-txn', from: 25, to: 26 },
        { splitId: 'split-mine', parentTransactionId: 'dinner-txn', from: 25, to: 24 },
      ]);
      // The function does the writes; nothing else touches the tables directly.
      expect(state.writes).toEqual(['rpc:record_split_settlement']);
    });

    it('uses what earlier repayments covered when working out the difference', async () => {
      seedBasicScenario();
      state.settlements = [{ id: 'cash', split_id: 'split-thomas', venmo_transaction_id: null, amount: 20 }];
      await linkVenmoSettlement('venmo-deposit', [{ splitId: 'split-thomas', amount: 26 }]);
      // 5 was still owed and 26 came in, so Thomas's share grows by 21.
      expect(state.rpcCalls[0].args.p_settlements).toEqual([
        { split_id: 'split-thomas', amount: 26, amount_adjustment: 21, my_share_split_id: 'split-mine' },
      ]);
    });

    it('refuses a payment that is already linked, before writing anything', async () => {
      seedBasicScenario();
      state.transactions[1].is_venmo_settlement = true;
      await expect(linkVenmoSettlement('venmo-deposit', [{ splitId: 'split-thomas', amount: 26 }])).rejects.toBeInstanceOf(
        VenmoSettlementValidationError,
      );
      expect(state.rpcCalls).toEqual([]);
    });

    it('refuses a split that does not exist', async () => {
      seedBasicScenario();
      await expect(linkVenmoSettlement('venmo-deposit', [{ splitId: 'nope', amount: 26 }])).rejects.toBeInstanceOf(
        VenmoSettlementValidationError,
      );
    });

    it('answers a missing payment with not found', async () => {
      seedBasicScenario();
      await expect(linkVenmoSettlement('missing', [{ splitId: 'split-thomas', amount: 26 }])).rejects.toBeInstanceOf(
        VenmoTransactionNotFoundError,
      );
    });
  });

  describe('cash repayments', () => {
    it('records cash with no Venmo transaction, leaving the split open when they still owe the rest', async () => {
      seedBasicScenario();
      await recordCashSettlement({ splitId: 'split-thomas', amount: 20, stillOwesRest: true });
      expect(state.rpcCalls).toEqual([
        {
          fn: 'record_split_settlement',
          args: {
            p_venmo_transaction_id: null,
            p_settlements: [{ split_id: 'split-thomas', amount: 20, amount_adjustment: 0, my_share_split_id: null }],
            p_extra_income: 0,
            p_income_category_id: null,
            p_owed_amount: 0,
            p_owed_category_id: null,
          },
        },
      ]);
    });

    it('removes a cash repayment through its database function', async () => {
      seedBasicScenario();
      state.settlements = [{ id: 'cash', split_id: 'split-thomas', venmo_transaction_id: null, amount: 20 }];
      await removeCashSettlement('cash');
      expect(state.rpcCalls).toEqual([{ fn: 'remove_cash_settlement', args: { p_settlement_id: 'cash' } }]);
    });

    it('will not remove a Venmo link as if it were cash', async () => {
      seedBasicScenario();
      state.settlements = [{ id: 'venmo', split_id: 'split-thomas', venmo_transaction_id: 'venmo-deposit', amount: 25 }];
      await expect(removeCashSettlement('venmo')).rejects.toBeInstanceOf(CashSettlementNotFoundError);
      expect(state.rpcCalls).toEqual([]);
    });
  });

  describe('unlinkVenmoSettlement', () => {
    it('reverses the link in one database call, giving the payment its own type back', async () => {
      seedBasicScenario();
      Object.assign(state.transactions[1], { transaction_type: 'transfer', is_venmo_settlement: true });
      await unlinkVenmoSettlement('venmo-deposit');
      // isVenmo: TRANSFER_IN on a Venmo payment falls through to the amount sign: money in is a return.
      expect(state.rpcCalls).toEqual([
        { fn: 'unlink_venmo_settlement', args: { p_venmo_transaction_id: 'venmo-deposit', p_reverted_type: 'return' } },
      ]);
    });

    it('puts back the type the payment had before it was linked', async () => {
      seedBasicScenario();
      Object.assign(state.transactions[1], { transaction_type: 'transfer', is_venmo_settlement: true, pre_settlement_type: 'income' });
      await unlinkVenmoSettlement('venmo-deposit');
      expect(state.rpcCalls[0].args.p_reverted_type).toBe('income');
    });

    it('refuses a payment that is not linked', async () => {
      seedBasicScenario();
      await expect(unlinkVenmoSettlement('venmo-deposit')).rejects.toBeInstanceOf(VenmoSettlementValidationError);
      expect(state.rpcCalls).toEqual([]);
    });
  });

  describe('setVenmoPaymentDismissed', () => {
    it('marks and unmarks a payment as not a repayment', async () => {
      seedBasicScenario();
      await setVenmoPaymentDismissed('venmo-deposit', true);
      expect(state.transactions[1].venmo_settlement_dismissed).toBe(true);
      await setVenmoPaymentDismissed('venmo-deposit', false);
      expect(state.transactions[1].venmo_settlement_dismissed).toBe(false);
    });

    it('refuses to dismiss a linked payment', async () => {
      seedBasicScenario();
      state.transactions[1].is_venmo_settlement = true;
      await expect(setVenmoPaymentDismissed('venmo-deposit', true)).rejects.toBeInstanceOf(VenmoSettlementValidationError);
    });
  });

  it('loadRepaymentsForTransaction lists Venmo and cash repayments on a purchase', async () => {
    seedBasicScenario();
    state.settlements = [
      { id: 's-venmo', split_id: 'split-thomas', venmo_transaction_id: 'venmo-deposit', amount: 26, created_at: '2026-11-20T00:00:00Z' },
      { id: 's-cash', split_id: 'split-other', venmo_transaction_id: null, amount: 25, created_at: '2026-11-21T10:00:00Z' },
    ];
    expect(await loadRepaymentsForTransaction('dinner-txn')).toEqual([
      { settlementId: 's-venmo', splitId: 'split-thomas', amount: 26, venmoTransactionId: 'venmo-deposit', description: 'Thomas Hodge "kent ale house"', date: DEPOSIT_DATE },
      { settlementId: 's-cash', splitId: 'split-other', amount: 25, venmoTransactionId: null, description: null, date: '2026-11-21' },
    ]);
  });
});
