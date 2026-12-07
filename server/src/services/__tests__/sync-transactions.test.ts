import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SyncResult } from '../plaid.js';
import type { MerchantMapping } from '../merchant-mappings.js';

// A recording stand in for the supabase query builder. Every operation is logged with the filters
// it ended up with, and results come from `db`, so tests can assert both what was written and when.
interface Op {
  table: string;
  op: 'select' | 'insert' | 'update' | 'delete';
  payload?: unknown;
  filters: [string, unknown][];
}
const db = {
  ops: [] as Op[],
  categories: [
    { id: 'cat-dining', name: 'Dining' },
    { id: 'cat-groceries', name: 'Groceries' },
    { id: 'cat-income', name: 'Income' },
    { id: 'cat-invest', name: 'Investment' },
  ],
  existingByPlaidId: new Map<string, { id: string; account_id: string; merchant_name?: string; merchant_display_name?: string } & Record<string, unknown>>(),
  failInsertFor: new Set<string>(),
  /** Inserts that hit the unique constraint, because another sync stored the row first. */
  duplicateInsertFor: new Set<string>(),
  failUpdateFor: new Set<string>(),
  /** Updates that hit the unique constraint, because another sync gave the row that id first. */
  duplicateUpdateFor: new Set<string>(),
  failDeleteFor: new Set<string>(),
  /** Make every row lookup fail like a dropped connection, instead of "no rows". */
  lookupFails: false,
  /** Accounts on the item still adopting a re-linked bank's history. */
  relinkedAccounts: [] as { id: string; relinked_at: string }[],
  /** Rows stored before the re-link, returned to the adoption lookup. */
  adoptCandidates: [] as { id: string; date: string; amount: number; plaid_transaction_id: string | null; original_description: string | null }[],
};

const makeBuilder = (table: string) => {
  const entry: Op & { rangeFrom?: number } = { table, op: 'select', filters: [] };
  const plaidIdOfEntry = () =>
    (entry.payload as { plaid_transaction_id?: string } | undefined)?.plaid_transaction_id ??
    (entry.filters.find(([column]) => column === 'plaid_transaction_id')?.[1] as string | undefined);
  const result = () => {
    if (entry.op === 'select' && table === 'categories') return { data: db.categories, error: null };
    if (entry.op === 'select' && table === 'accounts' && entry.filters.some(([column]) => column === 'relinked_at')) {
      return { data: db.relinkedAccounts, error: null };
    }
    if (entry.op === 'select' && table === 'transactions' && entry.filters.some(([column]) => column === 'created_at')) {
      return { data: (entry.rangeFrom ?? 0) === 0 ? db.adoptCandidates : [], error: null };
    }
    const plaidId = plaidIdOfEntry() ?? '';
    if (entry.op === 'insert') {
      if (db.duplicateInsertFor.has(plaidId)) return { data: null, error: { code: '23505', message: 'duplicate key value' } };
      return { data: null, error: db.failInsertFor.has(plaidId) ? { code: 'P0001', message: 'insert failed' } : null };
    }
    if (entry.op === 'update' && db.failUpdateFor.has(plaidId)) return { data: null, error: { code: 'P0001', message: 'update failed' } };
    if (entry.op === 'update' && db.duplicateUpdateFor.has(plaidId)) return { data: null, error: { code: '23505', message: 'duplicate key value' } };
    if (entry.op === 'delete' && db.failDeleteFor.has(plaidId)) return { data: null, error: { code: 'P0001', message: 'delete failed' } };
    return { data: null, error: null };
  };
  const builder: Record<string, unknown> = {
    select: () => builder,
    insert: (payload: unknown) => {
      entry.op = 'insert';
      entry.payload = payload;
      db.ops.push(entry);
      return builder;
    },
    update: (payload: unknown) => {
      entry.op = 'update';
      entry.payload = payload;
      db.ops.push(entry);
      return builder;
    },
    delete: () => {
      entry.op = 'delete';
      db.ops.push(entry);
      return builder;
    },
    eq: (column: string, value: unknown) => {
      entry.filters.push([column, value]);
      return builder;
    },
    lt: (column: string, value: unknown) => {
      entry.filters.push([column, value]);
      return builder;
    },
    not: (column: string) => {
      entry.filters.push([column, 'not null']);
      return builder;
    },
    range: (from: number) => {
      entry.rangeFrom = from;
      return builder;
    },
    single: async () => {
      db.ops.push(entry);
      if (db.lookupFails) return { data: null, error: { code: '08006', message: 'connection failure' } };
      const plaidId = entry.filters.find(([column]) => column === 'plaid_transaction_id')?.[1] as string;
      const found = db.existingByPlaidId.get(plaidId);
      // PostgREST reports "no rows" from .single() as an error with this code.
      return found ? { data: found, error: null } : { data: null, error: { code: 'PGRST116', message: 'no rows' } };
    },
    then: (resolve: (value: unknown) => unknown) => {
      if (entry.op === 'select' && !db.ops.includes(entry)) db.ops.push(entry);
      return resolve(result());
    },
  };
  return builder;
};

vi.mock('../../db/supabase.js', () => ({ supabase: { from: (table: string) => makeBuilder(table) } }));

// The helpers below are tested on their own, so here they are stubs with a recorded call.
const rules = { list: [] as MerchantMapping[], lockedIds: new Set<string>() };
vi.mock('../merchant-mappings.js', async () => {
  const actual = await vi.importActual<typeof import('../merchant-mappings.js')>('../merchant-mappings.js');
  return {
    ...actual,
    loadMerchantMappings: async () => ({
      find: (...names: (string | null | undefined)[]) =>
        rules.list.find(rule => names.some(name => name && name.toLowerCase() === rule.original_name.toLowerCase())),
    }),
    loadManuallyTypedIds: async () => rules.lockedIds,
  };
});
const reconcilePending = vi.fn(async () => false);
vi.mock('../pending-reconciliation.js', () => ({ reconcilePendingTransaction: (...args: unknown[]) => (reconcilePending as (...a: unknown[]) => unknown)(...args) }));
const reconcileCardPayments = vi.fn(async () => undefined);
vi.mock('../card-payment-reconciliation.js', () => ({
  reconcileCardPaymentsAfterSync: (...args: unknown[]) => (reconcileCardPayments as (...a: unknown[]) => unknown)(...args),
}));
const healVenmoSettlements = vi.fn(async () => undefined);
vi.mock('../venmo-settlement-reconciliation.js', () => ({
  healVenmoSettlementsAfterSync: (...args: unknown[]) => (healVenmoSettlements as (...a: unknown[]) => unknown)(...args),
}));

const { buildNewTransactionRow, buildTransactionUpdate, applySyncResult } = await import('../sync-transactions.js');

type PlaidTx = SyncResult['added'][number];

const tx = (overrides: Partial<PlaidTx> = {}): PlaidTx => ({
  transaction_id: 't1',
  account_id: 'plaid-acct',
  amount: 12.5,
  date: '2026-10-01',
  name: 'STARBUCKS #123',
  merchant_name: 'Starbucks',
  pending: false,
  original_description: 'STARBUCKS #123 NEW YORK',
  personal_finance_category: { primary: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_COFFEE' },
  ...overrides,
});

const mapping = (overrides: Partial<MerchantMapping> = {}): MerchantMapping => ({
  id: 'm1',
  original_name: 'Starbucks',
  display_name: 'My Cafe',
  default_category_id: null,
  default_transaction_type: null,
  ...overrides,
});

const categoryMap = new Map([
  ['Dining', 'cat-dining'],
  ['Income', 'cat-income'],
  ['Investment', 'cat-invest'],
]);

const newRow = (t: PlaidTx, overrides: Partial<Parameters<typeof buildNewTransactionRow>[1]> = {}) =>
  buildNewTransactionRow(t, { accountId: 'acct-1', accountType: 'checking', mapping: undefined, categoryMap, ...overrides });

describe('buildNewTransactionRow', () => {
  it('records why the row got its type', () => {
    expect(newRow(tx()).type_source).toBe('plaid');
    expect(newRow(tx(), { mapping: mapping({ default_transaction_type: 'transfer' }) }).type_source).toBe('rule');
  });

  it('builds an expense row with the Plaid category, cleaned display name and stored Plaid category', () => {
    const row = newRow(tx());

    expect(row).toMatchObject({
      account_id: 'acct-1',
      plaid_transaction_id: 't1',
      amount: 12.5,
      date: '2026-10-01',
      merchant_name: 'Starbucks',
      original_description: 'STARBUCKS #123 NEW YORK',
      merchant_display_name: 'Starbucks',
      transaction_type: 'expense',
      category_id: 'cat-dining',
      needs_review: false,
      type_manually_set: false,
      is_split: false,
      is_recurring: false,
      pending: false,
      plaid_category: { primary: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_COFFEE' },
    });
  });

  it('files coffee and beer under the user\'s own Coffee and Bars categories when they have them', () => {
    const withCustom = new Map([...categoryMap, ['Coffee', 'cat-coffee'], ['Bars', 'cat-bars']]);

    expect(newRow(tx(), { categoryMap: withCustom }).category_id).toBe('cat-coffee');
    expect(
      newRow(
        tx({ merchant_name: 'Wine Shop', name: 'WINE SHOP', personal_finance_category: { primary: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_BEER_WINE_AND_LIQUOR' } }),
        { categoryMap: withCustom },
      ).category_id,
    ).toBe('cat-bars');
  });

  it('uses Dining for them when the user has no Coffee or Bars category, instead of leaving the row blank', () => {
    const row = newRow(
      tx({ personal_finance_category: { primary: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_BEER_WINE_AND_LIQUOR' } }),
    );

    expect(row.category_id).toBe('cat-dining');
    expect(row.needs_review).toBe(false);
  });

  it('never files spending under Income or Investment, even when Plaid tags the row as income', () => {
    // The user typed this merchant as an expense with a rule that has no category, while Plaid calls it income.
    const row = newRow(
      tx({ personal_finance_category: { primary: 'INCOME', detailed: 'INCOME_WAGES' } }),
      { mapping: mapping({ default_transaction_type: 'expense' }) },
    );

    expect(row.transaction_type).toBe('expense');
    expect(row.category_id).toBeNull();
    expect(row.needs_review).toBe(true);
  });

  it('lets a merchant rule set the category, display name and type, and locks the type', () => {
    const row = newRow(tx(), { mapping: mapping({ default_category_id: 'cat-custom', default_transaction_type: 'expense' }) });

    expect(row.category_id).toBe('cat-custom');
    expect(row.merchant_display_name).toBe('My Cafe');
    expect(row.type_manually_set).toBe(true);
  });

  it('leaves a row uncategorized and flags it for review when Plaid gives no usable category', () => {
    const row = newRow(tx({ personal_finance_category: undefined }));

    expect(row.category_id).toBeNull();
    expect(row.needs_review).toBe(true);
    expect(row.plaid_category).toBeNull();
  });

  it('categorizes a return like an expense', () => {
    // Refunds from a first link used to be left uncategorized while webhooks categorized them.
    const row = newRow(tx({ amount: -12.5 }));

    expect(row.transaction_type).toBe('return');
    expect(row.category_id).toBe('cat-dining');
  });

  it('gives income and investments their own categories', () => {
    // Manual sync used to skip these while webhooks and the first link assigned them.
    const income = newRow(tx({ amount: -3000, merchant_name: 'Employer', name: 'Employer', personal_finance_category: { primary: 'INCOME', detailed: 'INCOME_WAGES' } }));
    expect(income.transaction_type).toBe('income');
    expect(income.category_id).toBe('cat-income');

    const investment = newRow(
      tx({
        amount: 500,
        merchant_name: 'Robinhood',
        name: 'Robinhood',
        original_description: 'Robinhood - Debits Withdrawal WITHDRAWAL',
        personal_finance_category: { primary: 'TRANSFER_OUT', detailed: 'TRANSFER_OUT_INVESTMENT_AND_RETIREMENT_FUNDS' },
      }),
    );
    expect(investment.transaction_type).toBe('investment');
    expect(investment.category_id).toBe('cat-invest');
  });

  it('gives a transfer no category and no review flag', () => {
    const row = newRow(tx({ merchant_name: 'Zelle', name: 'Zelle payment', original_description: 'Zelle payment to Sam', personal_finance_category: undefined }));

    expect(row.transaction_type).toBe('transfer');
    expect(row.category_id).toBeNull();
    expect(row.needs_review).toBe(false);
  });

  it('an unmatched Venmo payment is a return/expense, not a transfer, when isVenmo is passed through', () => {
    const incoming = tx({
      amount: -25,
      merchant_name: 'Venmo',
      name: 'Venmo payment',
      original_description: 'Venmo payment',
      personal_finance_category: { primary: 'TRANSFER_IN' },
    });
    expect(newRow(incoming, { isVenmo: true }).transaction_type).toBe('return');
    // Regression guard: without isVenmo it still becomes a transfer.
    expect(newRow(incoming, { isVenmo: false }).transaction_type).toBe('transfer');
  });

  it('types an INCOME tagged inflow on a credit card as a transfer, using the account type', () => {
    const payment = tx({
      amount: -2497.49,
      merchant_name: 'Payment - Bilt Housing',
      name: 'Payment - Bilt Housing',
      personal_finance_category: { primary: 'INCOME', detailed: 'INCOME_RENTAL' },
    });

    expect(newRow(payment, { accountType: 'credit card' }).transaction_type).toBe('transfer');
    expect(newRow(payment, { accountType: 'checking' }).transaction_type).toBe('income');
  });

  it('falls back to the transaction name when Plaid gives no merchant or original description', () => {
    const row = newRow(tx({ merchant_name: null, original_description: undefined, name: 'ACH DEBIT ACME' }));

    expect(row.merchant_name).toBe('ACH DEBIT ACME');
    expect(row.original_description).toBe('ACH DEBIT ACME');
  });

  it('finds a merchant rule keyed on the transaction name when there is no merchant name', () => {
    const row = newRow(tx({ merchant_name: null, name: 'ACH DEBIT ACME' }), {
      mapping: mapping({ original_name: 'ACH DEBIT ACME', display_name: 'Acme' }),
    });

    expect(row.merchant_display_name).toBe('Acme');
  });
});

const update = (t: PlaidTx, overrides: Partial<Parameters<typeof buildTransactionUpdate>[1]> = {}) =>
  buildTransactionUpdate(t, {
    accountId: 'acct-1',
    accountType: 'checking',
    mapping: undefined,
    typeLocked: false,
    categoryMap,
    existing: { merchant_name: 'Starbucks', merchant_display_name: 'Starbucks' },
    ...overrides,
  });

describe('buildTransactionUpdate', () => {
  it('records the source with a re-detected type, and leaves it alone on a locked row', () => {
    expect(update(tx(), { mapping: mapping({ default_transaction_type: 'transfer' }) }).type_source).toBe('rule');
    expect(update(tx(), { typeLocked: true })).not.toHaveProperty('type_source');
  });

  it('keeps a date the user moved by hand', () => {
    const result = update(tx({ amount: 20, date: '2026-11-05' }), {
      existing: { merchant_name: 'Starbucks', merchant_display_name: 'Starbucks', date_manually_set: true },
    });

    expect(result).not.toHaveProperty('date');
    expect(result.amount).toBe(20);
  });

  it('refreshes the fields Plaid owns and re-detects the type', () => {
    const result = update(tx({ amount: 20, date: '2026-10-02', pending: true }));

    expect(result).toMatchObject({
      account_id: 'acct-1',
      amount: 20,
      date: '2026-10-02',
      merchant_name: 'Starbucks',
      original_description: 'STARBUCKS #123 NEW YORK',
      pending: true,
      transaction_type: 'expense',
    });
  });

  it('never overwrites a type the user set by hand', () => {
    expect(update(tx(), { typeLocked: true })).not.toHaveProperty('transaction_type');
  });

  it('applies a merchant rule type when the type is not locked', () => {
    expect(update(tx(), { mapping: mapping({ default_transaction_type: 'transfer' }) }).transaction_type).toBe('transfer');
  });

  it('keeps a display name the user customized', () => {
    const result = update(tx(), { existing: { merchant_name: 'Starbucks', merchant_display_name: 'Morning coffee' } });

    expect(result).not.toHaveProperty('merchant_display_name');
  });

  it('refreshes a display name that still equals the cleaned form of the merchant name', () => {
    const result = update(tx({ merchant_name: 'Starbucks #55' }), {
      existing: { merchant_name: 'Starbucks', merchant_display_name: 'Starbucks' },
    });

    expect(result.merchant_display_name).toBe('Starbucks');
  });

  it('uses the merchant rule display name when the user has not customized it', () => {
    expect(update(tx(), { mapping: mapping() }).merchant_display_name).toBe('My Cafe');
  });

  it('treats a missing existing row as not customized', () => {
    expect(update(tx(), { existing: null }).merchant_display_name).toBe('Starbucks');
  });

  it('re-detects an unmatched Venmo payment as a return, not a transfer, when isVenmo is passed through', () => {
    const incoming = tx({
      amount: -25,
      merchant_name: 'Venmo',
      name: 'Venmo payment',
      original_description: 'Venmo payment',
      personal_finance_category: { primary: 'TRANSFER_IN' },
    });
    expect(update(incoming, { isVenmo: true }).transaction_type).toBe('return');
    expect(update(incoming, { isVenmo: false }).transaction_type).toBe('transfer');
  });
});

describe('refreshing the category of a modified transaction', () => {
  const richMap = new Map([
    ['Dining', 'cat-dining'],
    ['Groceries', 'cat-groceries'],
    ['Coffee', 'cat-coffee'],
    ['Income', 'cat-income'],
    ['Investment', 'cat-invest'],
  ]);
  const restaurant = { primary: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_RESTAURANT' };
  const groceries = { primary: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_GROCERIES' };

  const stored = (overrides: Record<string, unknown> = {}) => ({
    merchant_name: 'Whole Foods',
    merchant_display_name: 'Whole Foods',
    category_id: 'cat-dining',
    needs_review: false,
    plaid_category: restaurant,
    ...overrides,
  });
  const modify = (overrides: Partial<PlaidTx> = {}) =>
    tx({ merchant_name: 'Whole Foods', name: 'WHOLE FOODS', original_description: 'WHOLE FOODS', personal_finance_category: groceries, ...overrides });
  const refresh = (t: PlaidTx, existing: Record<string, unknown>, overrides: Partial<Parameters<typeof buildTransactionUpdate>[1]> = {}) =>
    update(t, { categoryMap: richMap, existing: existing as never, ...overrides });

  it('moves a row to Plaid\'s improved category when the user never changed it', () => {
    // Plaid first said restaurant (stored as Dining, which is what that gives) and now says groceries.
    const result = refresh(modify(), stored());

    expect(result.category_id).toBe('cat-groceries');
    expect(result.needs_review).toBe(false);
    expect(result.plaid_category).toEqual(groceries);
  });

  it('leaves the category alone when the user changed it, but still keeps the newer Plaid data', () => {
    const result = refresh(modify(), stored({ category_id: 'cat-coffee' }));

    expect(result).not.toHaveProperty('category_id');
    expect(result).not.toHaveProperty('needs_review');
    expect(result.plaid_category).toEqual(groceries);
  });

  it('gives a category to a row that was blank because Plaid had nothing before', () => {
    const result = refresh(modify(), stored({ category_id: null, needs_review: true, plaid_category: null }));

    expect(result.category_id).toBe('cat-groceries');
    expect(result.needs_review).toBe(false);
  });

  it('does not override a merchant rule, which already decides the category', () => {
    const result = refresh(modify(), stored(), { mapping: mapping({ default_category_id: 'cat-coffee' }) });

    expect(result).not.toHaveProperty('category_id');
  });

  it('judges "untouched" by Plaid\'s old data, so a user\'s deliberate Dining stays when Plaid now says Coffee', () => {
    // Plaid first said coffee (auto: Coffee), the user moved it to Dining, then Plaid changes its mind again.
    const result = refresh(
      modify({ personal_finance_category: groceries }),
      stored({ category_id: 'cat-dining', plaid_category: { primary: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_COFFEE' } }),
    );

    expect(result).not.toHaveProperty('category_id');
  });

  it('keeps the stored Plaid data when the modification carries none', () => {
    const result = refresh(modify({ personal_finance_category: undefined }), stored());

    expect(result).not.toHaveProperty('plaid_category');
    expect(result).not.toHaveProperty('category_id');
  });

  it('leaves the category alone when the row is no longer spending', () => {
    const result = refresh(modify({ amount: -3000, merchant_name: 'Employer', name: 'Employer', personal_finance_category: { primary: 'INCOME', detailed: 'INCOME_WAGES' } }), stored());

    expect(result.transaction_type).toBe('income');
    expect(result).not.toHaveProperty('category_id');
  });

  it('never moves spending into Income or Investment', () => {
    const result = refresh(
      modify({ personal_finance_category: { primary: 'INCOME', detailed: 'INCOME_WAGES' } }),
      stored(),
      { mapping: mapping({ default_transaction_type: 'expense' }) },
    );

    expect(result.category_id).toBeNull();
    expect(result.needs_review).toBe(true);
  });

  it('compares with what Plaid\'s OLD data gave, not its new data', () => {
    // Stored Groceries, old data said restaurant (so Dining was the automatic choice), new data says groceries.
    // The stored value was not the automatic one, so someone chose it and it stays, even though it equals the new one.
    const result = refresh(modify(), stored({ category_id: 'cat-groceries' }));

    expect(result).not.toHaveProperty('category_id');
  });

  it('still refreshes the category of a row whose type the user fixed, and of a return', () => {
    const lockedExpense = refresh(modify(), stored({ transaction_type: 'expense' }), { typeLocked: true });
    const lockedReturn = refresh(modify({ amount: -20 }), stored({ transaction_type: 'return' }), { typeLocked: true });

    expect(lockedExpense.category_id).toBe('cat-groceries');
    expect(lockedExpense).not.toHaveProperty('transaction_type');
    expect(lockedReturn.category_id).toBe('cat-groceries');
  });

  it('leaves a type locked row alone when its stored type is not known to be spending', () => {
    expect(refresh(modify(), stored(), { typeLocked: true })).not.toHaveProperty('category_id');
    expect(refresh(modify(), stored({ transaction_type: 'transfer' }), { typeLocked: true })).not.toHaveProperty('category_id');
  });

  it('treats a rule with no category like no rule at all', () => {
    expect(refresh(modify(), stored(), { mapping: mapping({ default_category_id: null }) }).category_id).toBe('cat-groceries');
  });

  it('does not put a row the user dismissed without a category back in the review queue', () => {
    // The user cleared the review flag on a blank row, and Plaid still has nothing to say about it.
    const other = { primary: 'OTHER', detailed: 'OTHER_OTHER' };
    const result = refresh(modify({ personal_finance_category: other }), stored({ category_id: null, needs_review: false, plaid_category: other }));

    expect(result).not.toHaveProperty('category_id');
    expect(result).not.toHaveProperty('needs_review');
  });

  it('recognizes an untouched row filed by the betting site rule, which depends on the original description', () => {
    const map = new Map([...richMap, ['Entertainment', 'cat-entertainment']]);
    // The merchant name alone (a payment processor) says nothing; only the description names the site.
    const existing = stored({
      merchant_name: 'Nuvei',
      original_description: 'Fliff Credit via Nuv',
      category_id: 'cat-entertainment',
      plaid_category: { primary: 'INCOME', detailed: 'INCOME_CONTRACTOR' },
    });

    const result = refresh(modify({ merchant_name: 'Nuvei', name: 'Nuvei', original_description: 'Fliff Credit via Nuv' }), existing, { categoryMap: map });

    // Compared without the description, the old data would read as Income, not match, and the row would freeze.
    expect(result.category_id).toBe('cat-entertainment');
    expect(result.needs_review).toBe(false);
  });

  it('does nothing about the category when the stored row has no category fields to compare', () => {
    const result = refresh(modify(), { merchant_name: 'Whole Foods', merchant_display_name: 'Whole Foods' });

    expect(result).not.toHaveProperty('category_id');
  });
});

const emptySync = (overrides: Partial<SyncResult> = {}): SyncResult => ({
  added: [],
  modified: [],
  removed: [],
  nextCursor: 'cursor-2',
  hasMore: false,
  ...overrides,
});

const apply = (syncResult: SyncResult, overrides: Partial<Parameters<typeof applySyncResult>[0]> = {}) =>
  applySyncResult({
    plaidItemId: 'item-1',
    syncResult,
    resolveAccountId: (plaidAccountId: string) => (plaidAccountId === 'plaid-acct' ? 'acct-1' : undefined),
    accountTypeById: new Map([['acct-1', 'checking']]),
    ...overrides,
  });

const opsOf = (table: string, op: Op['op']) => db.ops.filter(o => o.table === table && o.op === op);
const filterValue = (o: Op, column: string) => o.filters.find(([c]) => c === column)?.[1];

describe('applySyncResult', () => {
  beforeEach(() => {
    db.ops = [];
    db.existingByPlaidId = new Map();
    db.failInsertFor = new Set();
    db.duplicateInsertFor = new Set();
    db.failUpdateFor = new Set();
    db.duplicateUpdateFor = new Set();
    db.failDeleteFor = new Set();
    db.lookupFails = false;
    db.relinkedAccounts = [];
    db.adoptCandidates = [];
    rules.list = [];
    rules.lockedIds = new Set();
    reconcilePending.mockReset().mockResolvedValue(false);
    reconcileCardPayments.mockReset().mockResolvedValue(undefined);
  });

  it('inserts each added transaction on the account its Plaid account resolves to', async () => {
    const counts = await apply(emptySync({ added: [tx({ transaction_id: 'a' }), tx({ transaction_id: 'b', amount: 40 })] }));

    const inserts = opsOf('transactions', 'insert').map(o => o.payload as Record<string, unknown>);
    expect(inserts.map(i => [i.plaid_transaction_id, i.account_id, i.category_id])).toEqual([
      ['a', 'acct-1', 'cat-dining'],
      ['b', 'acct-1', 'cat-dining'],
    ]);
    expect(inserts[0].id).toEqual(expect.any(String));
    expect(counts).toMatchObject({ added: 2, modified: 0, removed: 0, reattributed: 0, skipped: 0 });
  });

  it('inserts an unmatched Venmo payment as a return, not a transfer, when its account is in venmoAccountIds', async () => {
    const venmoTx = tx({
      transaction_id: 'v1',
      amount: -25,
      merchant_name: 'Venmo',
      name: 'Venmo payment',
      original_description: 'Venmo payment',
      personal_finance_category: { primary: 'TRANSFER_IN' },
    });

    const counts = await apply(emptySync({ added: [venmoTx] }), { venmoAccountIds: new Set(['acct-1']) });

    const [insert] = opsOf('transactions', 'insert').map(o => o.payload as Record<string, unknown>);
    expect(insert.transaction_type).toBe('return');
    expect(counts).toMatchObject({ added: 1 });
  });

  it('still inserts an unmatched Venmo-like payment as a transfer when the account is not in venmoAccountIds', async () => {
    const venmoTx = tx({
      transaction_id: 'v2',
      amount: -25,
      merchant_name: 'Venmo',
      name: 'Venmo payment',
      original_description: 'Venmo payment',
      personal_finance_category: { primary: 'TRANSFER_IN' },
    });

    await apply(emptySync({ added: [venmoTx] }));

    const [insert] = opsOf('transactions', 'insert').map(o => o.payload as Record<string, unknown>);
    expect(insert.transaction_type).toBe('transfer');
  });

  it('does not insert a transaction twice, and moves it when it was filed under the wrong account', async () => {
    db.existingByPlaidId.set('same', { id: 'row-1', account_id: 'acct-1' });
    db.existingByPlaidId.set('moved', { id: 'row-2', account_id: 'acct-OTHER' });

    const counts = await apply(emptySync({ added: [tx({ transaction_id: 'same' }), tx({ transaction_id: 'moved' })] }));

    expect(opsOf('transactions', 'insert')).toHaveLength(0);
    const moves = opsOf('transactions', 'update');
    expect(moves).toHaveLength(1);
    expect(moves[0].payload).toEqual({ account_id: 'acct-1' });
    expect(filterValue(moves[0], 'id')).toBe('row-2');
    expect(counts).toMatchObject({ added: 0, reattributed: 1 });
  });

  describe('after a bank is re-linked', () => {
    const stored = { id: 'row-old', date: '2026-10-01', amount: 12.5, plaid_transaction_id: 'old-id', original_description: 'STARBUCKS #123 NEW YORK' };

    it('re-keys the stored copy of a transaction instead of inserting it again', async () => {
      db.relinkedAccounts = [{ id: 'acct-1', relinked_at: '2026-10-11T00:00:00Z' }];
      db.adoptCandidates = [stored];

      const counts = await apply(emptySync({ added: [tx({ transaction_id: 'new-id' })] }));

      expect(opsOf('transactions', 'insert')).toHaveLength(0);
      const rekeys = opsOf('transactions', 'update');
      expect(rekeys).toHaveLength(1);
      expect(rekeys[0].payload).toEqual({ plaid_transaction_id: 'new-id', pending: false });
      expect(filterValue(rekeys[0], 'id')).toBe('row-old');
      expect(counts).toMatchObject({ added: 0, adopted: 1 });
    });

    it('only offers rows stored before the re-link, so new rows never adopt each other', async () => {
      db.relinkedAccounts = [{ id: 'acct-1', relinked_at: '2026-10-11T00:00:00Z' }];

      await apply(emptySync({ added: [tx({ transaction_id: 'new-id' })] }));

      const lookup = opsOf('transactions', 'select').find(o => filterValue(o, 'created_at') !== undefined);
      expect(filterValue(lookup!, 'created_at')).toBe('2026-10-11T00:00:00Z');
      expect(filterValue(lookup!, 'account_id')).toBe('acct-1');
    });

    it('keeps two identical charges on one day as two rows, adopting each stored copy once', async () => {
      db.relinkedAccounts = [{ id: 'acct-1', relinked_at: '2026-10-11T00:00:00Z' }];
      db.adoptCandidates = [stored];

      const counts = await apply(emptySync({ added: [tx({ transaction_id: 'new-1' }), tx({ transaction_id: 'new-2' })] }));

      expect(opsOf('transactions', 'insert').map(o => (o.payload as { plaid_transaction_id: string }).plaid_transaction_id)).toEqual(['new-2']);
      expect(counts).toMatchObject({ added: 1, adopted: 1 });
    });

    it('does not adopt a stored row on another day or for another amount', async () => {
      db.relinkedAccounts = [{ id: 'acct-1', relinked_at: '2026-10-11T00:00:00Z' }];
      db.adoptCandidates = [stored];

      const counts = await apply(emptySync({ added: [tx({ transaction_id: 'new-id', amount: 13 })] }));

      expect(opsOf('transactions', 'insert')).toHaveLength(1);
      expect(counts).toMatchObject({ added: 1, adopted: 0 });
    });

    it('inserts normally when no account on the item was re-linked', async () => {
      db.adoptCandidates = [stored];

      const counts = await apply(emptySync({ added: [tx({ transaction_id: 'new-id' })] }));

      expect(opsOf('transactions', 'insert')).toHaveLength(1);
      expect(counts).toMatchObject({ added: 1, adopted: 0 });
    });

    it('never offers a row Plaid is sending under its own id in the same batch', async () => {
      db.relinkedAccounts = [{ id: 'acct-1', relinked_at: '2026-10-11T00:00:00Z' }];
      // Two identical fares: one kept its id (and is in the batch), the other's id changed
      db.adoptCandidates = [
        { ...stored, id: 'row-kept', plaid_transaction_id: 'kept-id' },
        { ...stored, id: 'row-changed', plaid_transaction_id: 'old-id' },
      ];
      db.existingByPlaidId.set('kept-id', { id: 'row-kept', account_id: 'acct-1' });

      const counts = await apply(emptySync({ added: [tx({ transaction_id: 'new-id' }), tx({ transaction_id: 'kept-id' })] }));

      const rekeys = opsOf('transactions', 'update');
      expect(rekeys).toHaveLength(1);
      expect(filterValue(rekeys[0], 'id')).toBe('row-changed');
      expect(counts).toMatchObject({ added: 0, adopted: 1 });
    });

    it('treats a re-key that another sync already made as stored, not a failure', async () => {
      db.relinkedAccounts = [{ id: 'acct-1', relinked_at: '2026-10-11T00:00:00Z' }];
      db.adoptCandidates = [stored];
      db.duplicateUpdateFor.add('new-id');

      const counts = await apply(emptySync({ added: [tx({ transaction_id: 'new-id' })] }));

      expect(counts).toMatchObject({ added: 0, adopted: 0 });
      // The sync still records success, so the cursor moves on
      expect(opsOf('accounts', 'update').length).toBeGreaterThan(0);
    });

    it('stops adopting once the history is complete', async () => {
      await apply(emptySync(), { historicalComplete: true });

      const historyUpdate = opsOf('accounts', 'update').find(o => (o.payload as Record<string, unknown>).historical_sync_complete);
      expect(historyUpdate?.payload).toEqual({ historical_sync_complete: true, relinked_at: null });
    });
  });

  it('skips a transaction whose Plaid account cannot be resolved and counts it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const counts = await apply(emptySync({ added: [tx({ transaction_id: 'x', account_id: 'unknown-plaid-acct' })] }));

    expect(opsOf('transactions', 'insert')).toHaveLength(0);
    expect(counts.skipped).toBe(1);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('applies merchant rules, and runs the pending reconciliation for every new row', async () => {
    rules.list = [{ id: 'm1', original_name: 'Starbucks', display_name: 'My Cafe', default_category_id: 'cat-custom', default_transaction_type: null }];
    reconcilePending.mockResolvedValueOnce(true).mockResolvedValue(false);

    const counts = await apply(emptySync({ added: [tx({ transaction_id: 'a', pending_transaction_id: 'p1' }), tx({ transaction_id: 'b' })] }));

    const insert = opsOf('transactions', 'insert')[0].payload as Record<string, unknown>;
    expect(insert.category_id).toBe('cat-custom');
    expect(insert.merchant_display_name).toBe('My Cafe');
    expect(reconcilePending).toHaveBeenCalledTimes(2);
    expect(reconcilePending).toHaveBeenCalledWith(insert.id, 12.5, 'p1');
    expect(counts.reconciled).toBe(1);
  });

  it('refreshes modified transactions by Plaid id, keeping a hand typed type', async () => {
    rules.lockedIds = new Set(['locked']);

    const counts = await apply(emptySync({ modified: [tx({ transaction_id: 'open', amount: 20 }), tx({ transaction_id: 'locked', amount: 30 })] }));

    const updates = opsOf('transactions', 'update').filter(o => filterValue(o, 'plaid_transaction_id'));
    const byId = Object.fromEntries(updates.map(o => [filterValue(o, 'plaid_transaction_id') as string, o.payload as Record<string, unknown>]));
    expect(byId.open).toMatchObject({ account_id: 'acct-1', amount: 20, transaction_type: 'expense' });
    expect(byId.locked).toMatchObject({ amount: 30 });
    expect(byId.locked).not.toHaveProperty('transaction_type');
    expect(counts.modified).toBe(2);
  });

  it('keeps a matched Venmo settlement a transfer when Plaid modifies it, so its money is not counted twice', async () => {
    // A Venmo deposit (money in) that the matcher linked to a split. Fresh detection would call it
    // a return, which would count the repayment again on top of the split that already excludes it.
    db.existingByPlaidId.set('venmo-in', {
      id: 'row-v',
      account_id: 'acct-1',
      merchant_name: 'Venmo',
      merchant_display_name: 'Venmo',
      transaction_type: 'transfer',
      original_description: 'VENMO CASHOUT',
      category_id: null,
      plaid_category: null,
      is_venmo_settlement: true,
    });
    const deposit = { transaction_id: 'venmo-in', amount: -25, merchant_name: 'Venmo', name: 'Venmo', original_description: 'VENMO', personal_finance_category: undefined };

    await apply(emptySync({ modified: [tx(deposit)] }));

    const update = opsOf('transactions', 'update').find(o => filterValue(o, 'plaid_transaction_id') === 'venmo-in')!.payload as Record<string, unknown>;
    expect(update).toMatchObject({ amount: -25 });
    expect(update).not.toHaveProperty('transaction_type');
    expect(update).not.toHaveProperty('is_venmo_settlement');

    // The same modification on a row that is not a settlement is re-detected as usual.
    db.ops = [];
    db.existingByPlaidId.set('venmo-in', { ...db.existingByPlaidId.get('venmo-in')!, is_venmo_settlement: false });
    await apply(emptySync({ modified: [tx(deposit)] }));
    const reDetected = opsOf('transactions', 'update').find(o => filterValue(o, 'plaid_transaction_id') === 'venmo-in')!.payload as Record<string, unknown>;
    expect(reDetected.transaction_type).toBe('return');
  });

  it('deletes removed transactions by Plaid id', async () => {
    const counts = await apply(emptySync({ removed: [{ transaction_id: 'gone-1' }, { transaction_id: 'gone-2' }] }));

    expect(opsOf('transactions', 'delete').map(o => filterValue(o, 'plaid_transaction_id'))).toEqual(['gone-1', 'gone-2']);
    expect(counts.removed).toBe(2);
  });

  describe('refreshing the category of a modified transaction', () => {
    const restaurant = { primary: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_RESTAURANT' };
    const groceries = { primary: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_GROCERIES' };
    const storedRow = (overrides: Record<string, unknown> = {}) => ({
      id: 'row-1',
      account_id: 'acct-1',
      merchant_name: 'Whole Foods',
      merchant_display_name: 'Whole Foods',
      transaction_type: 'expense',
      category_id: 'cat-dining',
      plaid_category: restaurant,
      ...overrides,
    });
    const modified = (overrides: Partial<PlaidTx> = {}) =>
      tx({ transaction_id: 'm1', merchant_name: 'Whole Foods', name: 'WHOLE FOODS', personal_finance_category: groceries, ...overrides });
    const saved = () => opsOf('transactions', 'update').find(o => filterValue(o, 'plaid_transaction_id') === 'm1')!.payload as Record<string, unknown>;

    it('saves Plaid\'s improved category on an untouched row, going through the real sync', async () => {
      db.existingByPlaidId.set('m1', storedRow());

      await apply(emptySync({ modified: [modified()] }));

      expect(saved()).toMatchObject({ category_id: 'cat-groceries', needs_review: false, plaid_category: groceries });
    });

    it('leaves a category the user chose, while keeping the newer Plaid data', async () => {
      db.existingByPlaidId.set('m1', storedRow({ category_id: 'cat-income' }));

      await apply(emptySync({ modified: [modified()] }));

      expect(saved()).not.toHaveProperty('category_id');
      expect(saved().plaid_category).toEqual(groceries);
    });

    it('finds the user\'s rule by the name stored, even when Plaid renames the merchant in the same change', async () => {
      // The rule was learned under the stored name; Plaid now calls the merchant something else.
      rules.list = [{ id: 'm9', original_name: 'Whole Foods', display_name: 'Whole Foods', default_category_id: 'cat-dining', default_transaction_type: null }];
      db.existingByPlaidId.set('m1', storedRow());

      await apply(emptySync({ modified: [modified({ merchant_name: 'Whole Foods Market', name: 'WHOLE FOODS MARKET' })] }));

      expect(saved()).not.toHaveProperty('category_id');
    });
  });

  describe('recording a successful sync', () => {
    const stateWrites = () => opsOf('accounts', 'update');

    it('saves the cursor on every account of the item, stamps the sync time and clears the reconnect flag', async () => {
      await apply(emptySync({ nextCursor: 'cursor-9' }));

      const [write] = stateWrites();
      expect(filterValue(write, 'plaid_item_id')).toBe('item-1');
      expect(write.payload).toMatchObject({ plaid_cursor: 'cursor-9', needs_reauth: false, reauth_detected_at: null });
      expect(Date.parse((write.payload as { last_synced_at: string }).last_synced_at)).not.toBeNaN();
    });

    it('clears the last failure, since this sync proved the item works', async () => {
      await apply(emptySync());

      const [write] = stateWrites();
      expect(write.payload).toMatchObject({ last_sync_error: null, last_sync_error_at: null });
    });

    it('marks the history complete only when told, and never writes false', async () => {
      await apply(emptySync());
      expect(stateWrites()).toHaveLength(1);
      expect(JSON.stringify(stateWrites().map(w => w.payload))).not.toContain('historical_sync_complete');

      db.ops = [];
      await apply(emptySync(), { historicalComplete: true });
      expect(stateWrites().map(w => w.payload)).toContainEqual({ historical_sync_complete: true, relinked_at: null });
    });

    it('runs after every transaction is saved, and the card payment pairing after that', async () => {
      await apply(emptySync({ added: [tx()], removed: [{ transaction_id: 'gone' }] }));

      const order = db.ops.map(o => `${o.table}:${o.op}`).filter(step => !step.endsWith(':select'));
      expect(order).toEqual(['transactions:insert', 'transactions:delete', 'accounts:update']);
      expect(reconcileCardPayments).toHaveBeenCalledTimes(1);
    });

    it('passes the pairing look back through, so a first link can scan its whole history', async () => {
      await apply(emptySync(), { reconcileSinceDate: null });

      expect(reconcileCardPayments).toHaveBeenCalledWith({ sinceDate: null });
    });

    it('runs the Venmo cleanup pass after every sync (it never links anything)', async () => {
      healVenmoSettlements.mockClear();

      await apply(emptySync(), { reconcileSinceDate: '2026-09-01' });

      expect(healVenmoSettlements).toHaveBeenCalledTimes(1);
      expect(healVenmoSettlements).toHaveBeenCalledWith();
    });
  });

  it('passes no look back by default, so the pairing uses its own short window', async () => {
    await apply(emptySync());

    expect(reconcileCardPayments).toHaveBeenCalledWith({});
  });

  describe('when a save fails', () => {
    let error: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      error = vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    it('finishes the rest of the batch, then throws without advancing the cursor', async () => {
      db.failInsertFor = new Set(['bad']);

      await expect(
        apply(emptySync({ added: [tx({ transaction_id: 'bad' }), tx({ transaction_id: 'good' })] })),
      ).rejects.toThrow(/1 transaction/);

      // The good row was still attempted, but the cursor was not saved, so the next sync retries.
      expect(opsOf('transactions', 'insert')).toHaveLength(2);
      expect(opsOf('accounts', 'update')).toHaveLength(0);
      expect(reconcileCardPayments).not.toHaveBeenCalled();
    });

    it('does not reconcile a pending row for a transaction that failed to save', async () => {
      db.failInsertFor = new Set(['bad']);

      await expect(apply(emptySync({ added: [tx({ transaction_id: 'bad', pending_transaction_id: 'p1' })] }))).rejects.toThrow();

      expect(reconcilePending).not.toHaveBeenCalled();
    });

    it('logs which transaction failed and the error code, so a stuck row can be found', async () => {
      db.failInsertFor = new Set(['bad']);

      await expect(apply(emptySync({ added: [tx({ transaction_id: 'bad' })] }))).rejects.toThrow();

      const logged = JSON.stringify(error.mock.calls);
      expect(logged).toContain('bad');
      expect(logged).toContain('insert failed');
    });

    it('does not advance the cursor when a modified row or a removed row fails either', async () => {
      db.failUpdateFor = new Set(['m1']);
      await expect(apply(emptySync({ modified: [tx({ transaction_id: 'm1' })] }))).rejects.toThrow(/1 transaction/);
      expect(opsOf('accounts', 'update')).toHaveLength(0);

      db.ops = [];
      db.failDeleteFor = new Set(['r1']);
      await expect(apply(emptySync({ removed: [{ transaction_id: 'r1' }] }))).rejects.toThrow(/1 transaction/);
      expect(opsOf('accounts', 'update')).toHaveLength(0);
    });

    it('counts a pending reconciliation that throws as one failure instead of aborting the batch', async () => {
      reconcilePending.mockRejectedValueOnce(new Error('splits could not be copied'));

      // The first row's reconciliation throws; the second row must still be saved.
      await expect(
        apply(emptySync({ added: [tx({ transaction_id: 'a', pending_transaction_id: 'p1' }), tx({ transaction_id: 'b' })] })),
      ).rejects.toThrow(/1 transaction/);

      expect(opsOf('transactions', 'insert')).toHaveLength(2);
      expect(opsOf('accounts', 'update')).toHaveLength(0);
    });

    it('does the same when the reconciliation of an already stored row throws', async () => {
      db.existingByPlaidId.set('posted', { id: 'row-9', account_id: 'acct-1' });
      reconcilePending.mockRejectedValueOnce(new Error('tags could not be copied'));

      await expect(
        apply(emptySync({ added: [tx({ transaction_id: 'posted', pending_transaction_id: 'p9' })] })),
      ).rejects.toThrow(/1 transaction/);

      expect(opsOf('accounts', 'update')).toHaveLength(0);
    });

    it('counts only the rows that really saved', async () => {
      db.failDeleteFor = new Set(['r1']);

      await expect(apply(emptySync({ removed: [{ transaction_id: 'r1' }, { transaction_id: 'r2' }] }))).rejects.toThrow();

      // Both deletes were attempted; the second one went through.
      expect(opsOf('transactions', 'delete')).toHaveLength(2);
    });
  });

  describe('when two syncs race on the same transaction', () => {
    it('treats a duplicate key error as already stored, not a failure', async () => {
      // Another sync (a webhook, or a manual one) inserted this row between our check and our insert.
      db.duplicateInsertFor = new Set(['raced']);

      const counts = await apply(emptySync({ added: [tx({ transaction_id: 'raced', pending_transaction_id: 'p1' }), tx({ transaction_id: 'other' })] }));

      expect(counts.added).toBe(1);
      // The sync still succeeds and records its cursor.
      expect(opsOf('accounts', 'update')).toHaveLength(1);
      // The other sync owns that row, so this one does not reconcile its pending predecessor.
      expect(reconcilePending).toHaveBeenCalledTimes(1);
    });
  });

  describe('when a lookup of a stored row fails', () => {
    beforeEach(() => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    it('does not treat a database error as "not stored" and insert, since the row may exist', async () => {
      db.lookupFails = true;

      await expect(apply(emptySync({ added: [tx({ transaction_id: 'a' })] }))).rejects.toThrow(/1 transaction/);

      expect(opsOf('transactions', 'insert')).toHaveLength(0);
      expect(opsOf('accounts', 'update')).toHaveLength(0);
    });

    it('does not overwrite a customized display name when the stored row could not be read', async () => {
      db.lookupFails = true;

      await expect(apply(emptySync({ modified: [tx({ transaction_id: 'm1' })] }))).rejects.toThrow(/1 transaction/);

      expect(opsOf('transactions', 'update')).toHaveLength(0);
    });

    it('still inserts when the lookup simply finds no rows', async () => {
      // The fake reports PGRST116, the error PostgREST uses for "no rows".
      await apply(emptySync({ added: [tx({ transaction_id: 'new' })] }));

      expect(opsOf('transactions', 'insert')).toHaveLength(1);
    });
  });

  describe('when a retry meets a row that is already stored', () => {
    it('still reconciles its pending predecessor, which an interrupted earlier attempt may have left behind', async () => {
      db.existingByPlaidId.set('posted', { id: 'row-9', account_id: 'acct-1' });

      const counts = await apply(emptySync({ added: [tx({ transaction_id: 'posted', pending_transaction_id: 'p9' })] }));

      expect(opsOf('transactions', 'insert')).toHaveLength(0);
      expect(reconcilePending).toHaveBeenCalledWith('row-9', 12.5, 'p9');
      expect(counts.added).toBe(0);
    });

    it('does not look for a pending predecessor when the stored row has none', async () => {
      db.existingByPlaidId.set('posted', { id: 'row-9', account_id: 'acct-1' });

      await apply(emptySync({ added: [tx({ transaction_id: 'posted' })] }));

      expect(reconcilePending).not.toHaveBeenCalled();
    });
  });
});
