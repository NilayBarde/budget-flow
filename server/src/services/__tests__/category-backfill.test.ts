import { describe, it, expect } from 'vitest';
import { planCategoryBackfill, type BackfillRow } from '../category-backfill.js';

const categoryIdByName = new Map([
  ['Dining', 'cat-dining'],
  ['Groceries', 'cat-groceries'],
  ['Transportation', 'cat-transport'],
  ['Shopping', 'cat-shopping'],
  ['Subscriptions', 'cat-subs'],
  ['Income', 'cat-income'],
  ['Investment', 'cat-invest'],
  ['Utilities', 'cat-utilities'],
  ['Housing', 'cat-housing'],
  ['Entertainment', 'cat-entertainment'],
  ['Bars', 'cat-bars'],
  ['Coffee', 'cat-coffee'],
]);

let nextId = 0;
const row = (overrides: Partial<BackfillRow> = {}): BackfillRow => ({
  id: `r${++nextId}`,
  account_id: 'acct-card',
  merchant_name: 'Uber',
  transaction_type: 'expense',
  category_id: null,
  plaid_category: null,
  original_description: null,
  ...overrides,
});

const plan = (rows: BackfillRow[], rules: [string, string][] = [], noteKeywordAccountIds?: Set<string>) =>
  planCategoryBackfill({ rows, ruleCategoryByMerchant: new Map(rules), categoryIdByName, noteKeywordAccountIds });

// The P2P note tests below opt specific rows into this account; everything else in the suite uses the
// plain 'acct-card' default above, which is never in this set, so it never gets keyword treatment.
const VENMO_ACCOUNT = 'acct-venmo';

describe('planCategoryBackfill', () => {
  it('uses the category from the merchant\'s rule first', () => {
    const blank = row({ merchant_name: 'Uber' });
    // Even when the merchant\'s history and Plaid both say otherwise.
    const history = [row({ merchant_name: 'Uber', category_id: 'cat-dining' }), row({ merchant_name: 'Uber', category_id: 'cat-dining' })];
    const blankWithPlaid = row({
      merchant_name: 'Uber',
      plaid_category: { primary: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_RESTAURANT' },
    });

    const result = plan([blank, blankWithPlaid, ...history], [['uber', 'cat-transport']]);

    expect(result).toEqual([
      { id: blank.id, categoryId: 'cat-transport', source: 'rule' },
      { id: blankWithPlaid.id, categoryId: 'cat-transport', source: 'rule' },
    ]);
  });

  it('matches a rule regardless of the merchant name\'s letter case', () => {
    const blank = row({ merchant_name: 'UBER' });

    expect(plan([blank], [['uber', 'cat-transport']])[0]).toMatchObject({ categoryId: 'cat-transport', source: 'rule' });
  });

  it('then follows the merchant\'s own history when it is consistent', () => {
    const blank = row({ merchant_name: 'Trader Joe\'s' });
    const history = Array.from({ length: 5 }, () => row({ merchant_name: 'Trader Joe\'s', category_id: 'cat-groceries' }));

    expect(plan([blank, ...history])).toEqual([{ id: blank.id, categoryId: 'cat-groceries', source: 'history' }]);
  });

  it('does not trust a history of one transaction, or one that is mixed', () => {
    const lone = row({ merchant_name: 'Zara' });
    const loneHistory = row({ merchant_name: 'Zara', category_id: 'cat-shopping' });
    const mixed = row({ merchant_name: 'Apple' });
    const mixedHistory = [
      row({ merchant_name: 'Apple', category_id: 'cat-subs' }),
      row({ merchant_name: 'Apple', category_id: 'cat-shopping' }),
    ];

    expect(plan([lone, loneHistory, mixed, ...mixedHistory])).toEqual([]);
  });

  it('takes a mostly consistent history when the rest are rare exceptions', () => {
    const blank = row({ merchant_name: 'Uber Eats' });
    const history = [
      ...Array.from({ length: 19 }, () => row({ merchant_name: 'Uber Eats', category_id: 'cat-dining' })),
      row({ merchant_name: 'Uber Eats', category_id: 'cat-transport' }),
    ];

    expect(plan([blank, ...history])[0]).toMatchObject({ categoryId: 'cat-dining', source: 'history' });
  });

  it('falls back to Plaid\'s category last, using the user\'s own names', () => {
    const blank = row({
      merchant_name: 'Corner Bistro',
      plaid_category: { primary: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_RESTAURANT' },
    });

    expect(plan([blank])).toEqual([{ id: blank.id, categoryId: 'cat-dining', source: 'plaid' }]);
  });

  it('uses the broader category for Coffee and Bars when the user has no such category', () => {
    const noCoffeeOrBars = new Map([...categoryIdByName].filter(([name]) => name !== 'Coffee' && name !== 'Bars'));
    const blank = row({
      merchant_name: 'Blue Bottle',
      plaid_category: { primary: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_COFFEE' },
    });

    const result = planCategoryBackfill({ rows: [blank], ruleCategoryByMerchant: new Map(), categoryIdByName: noCoffeeOrBars });

    expect(result[0]).toMatchObject({ categoryId: 'cat-dining', source: 'plaid' });
  });

  describe('note-keyword fallback (scoped to a confirmed P2P account)', () => {
    const p2pRow = (overrides: Partial<BackfillRow> = {}) => row({ account_id: VENMO_ACCOUNT, ...overrides });
    const planWithVenmo = (rows: BackfillRow[], rules: [string, string][] = []) =>
      plan(rows, rules, new Set([VENMO_ACCOUNT]));

    it('falls back to note-keyword matching when Plaid has nothing useful, inside a P2P account', () => {
      const electric = p2pRow({ merchant_name: 'Jason Burke', original_description: 'Jason Burke "electric 9/27-10/28"' });
      const dinner = p2pRow({ merchant_name: 'Natalie McAleer', original_description: 'Natalie McAleer "orzo dinner"' });
      const rentSplit = p2pRow({ merchant_name: 'Griffin Byer', original_description: 'Griffin Byer "march rent"' });
      const drinks = p2pRow({ merchant_name: 'Caroline Thibault', original_description: 'Caroline Thibault "sauced wine bar"' });
      const coffee = p2pRow({ merchant_name: 'Someone', original_description: 'Someone "coffee run"' });

      const result = planWithVenmo([electric, dinner, rentSplit, drinks, coffee]);

      expect(result).toEqual([
        { id: electric.id, categoryId: 'cat-utilities', source: 'note' },
        { id: dinner.id, categoryId: 'cat-dining', source: 'note' },
        { id: rentSplit.id, categoryId: 'cat-housing', source: 'note' },
        { id: drinks.id, categoryId: 'cat-bars', source: 'note' },
        { id: coffee.id, categoryId: 'cat-coffee', source: 'note' },
      ]);
    });

    it('never applies a note-keyword match outside the opted-in accounts, even with an identical note', () => {
      // Same text as the passing case above, but this row's account was never passed as a
      // noteKeywordAccountIds — e.g. it lives on a normal card, not a linked P2P account.
      const blank = row({ account_id: 'acct-card', merchant_name: 'Jason Burke', original_description: 'Jason Burke "electric 9/27-10/28"' });

      expect(plan([blank])).toEqual([]);
    });

    it('does not let "rent" misfire on a real merchant like "Budget Rent a Car" outside a P2P account', () => {
      // The exact collision this scoping restriction exists to prevent: "rent" would otherwise match
      // Housing on a transaction that should go to Travel (or whatever Plaid/a rule actually says).
      const blank = row({ account_id: 'acct-card', merchant_name: 'Budget Rent a Car', original_description: 'Budget Rent a Car' });

      expect(plan([blank])).toEqual([]);
      // Even if this account were passed in, it's not: only a confirmed P2P account should ever be.
      expect(planWithVenmo([blank])).toEqual([]);
    });

    it('prefers a merchant rule or history over a note-keyword match', () => {
      const blank = p2pRow({ merchant_name: 'Jason Burke', original_description: 'Jason Burke "electric"' });

      expect(planWithVenmo([blank], [['jason burke', 'cat-housing']])[0]).toMatchObject({ categoryId: 'cat-housing', source: 'rule' });
    });

    it('prefers Plaid over a note-keyword match when Plaid has a real answer', () => {
      // Text says "dinner", but this is an actual restaurant charge Plaid already knows how to categorize.
      const blank = p2pRow({
        merchant_name: 'Dinner Party Cafe',
        original_description: 'Dinner Party Cafe NYC',
        plaid_category: { primary: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_RESTAURANT' },
      });

      expect(planWithVenmo([blank])[0]).toMatchObject({ categoryId: 'cat-dining', source: 'plaid' });
    });

    it('does not file a note-keyword match under a category the user removed', () => {
      const noUtilities = new Map([...categoryIdByName].filter(([name]) => name !== 'Utilities'));
      const blank = p2pRow({ merchant_name: 'Someone', original_description: 'Someone "electric"' });

      const result = planCategoryBackfill({
        rows: [blank],
        ruleCategoryByMerchant: new Map(),
        categoryIdByName: noUtilities,
        noteKeywordAccountIds: new Set([VENMO_ACCOUNT]),
      });

      expect(result).toEqual([]);
    });
  });

  it('leaves a row alone when nothing says what it is', () => {
    expect(plan([row({ merchant_name: 'Mystery Vendor' })])).toEqual([]);
    // Plaid\'s catch all is "I do not know", so it stays for review.
    expect(
      plan([row({ merchant_name: 'Other Thing', plaid_category: { primary: 'OTHER', detailed: 'OTHER_OTHER' } })]),
    ).toEqual([]);
  });

  it('only fills expenses and returns that have no category', () => {
    const categorized = row({ merchant_name: 'Uber', category_id: 'cat-dining' });
    const income = row({ merchant_name: 'Uber', transaction_type: 'income' });
    const transfer = row({ merchant_name: 'Uber', transaction_type: 'transfer' });
    const aReturn = row({ merchant_name: 'Uber', transaction_type: 'return' });

    const result = plan([categorized, income, transfer, aReturn], [['uber', 'cat-transport']]);

    expect(result.map(r => r.id)).toEqual([aReturn.id]);
  });

  it('never files spending under Income or Investment, whatever the history or a rule says', () => {
    // Real case: the only categorized Zara rows were refunds someone put under Income, so five Zara purchases
    // would have been filed as Income.
    const purchase = row({ merchant_name: 'Zara' });
    const refunds = [
      row({ merchant_name: 'Zara', transaction_type: 'return', category_id: 'cat-income' }),
      row({ merchant_name: 'Zara', transaction_type: 'return', category_id: 'cat-income' }),
    ];
    const ruled = row({ merchant_name: 'Payroll Thing' });

    expect(plan([purchase, ...refunds, ruled], [['payroll thing', 'cat-income']])).toEqual([]);
  });

  it('decides from what the merchant\'s purchases were filed under, and applies it to its refunds too', () => {
    const blankRefund = row({ merchant_name: 'Zara', transaction_type: 'return' });
    const purchases = [
      row({ merchant_name: 'Zara', category_id: 'cat-shopping' }),
      row({ merchant_name: 'Zara', category_id: 'cat-shopping' }),
    ];

    expect(plan([blankRefund, ...purchases])).toEqual([{ id: blankRefund.id, categoryId: 'cat-shopping', source: 'history' }]);
  });

  it('does not let a merchant\'s refunds decide where its purchases go', () => {
    const purchase = row({ merchant_name: 'Apple' });
    const refunds = [
      row({ merchant_name: 'Apple', transaction_type: 'return', category_id: 'cat-shopping' }),
      row({ merchant_name: 'Apple', transaction_type: 'return', category_id: 'cat-shopping' }),
    ];

    expect(plan([purchase, ...refunds])).toEqual([]);
  });

  it('does not pool rows with no merchant name into one history, or give them the rule of another', () => {
    // A blank name is not a merchant: unrelated rows would otherwise share one bucket and inherit its majority.
    const blank = row({ merchant_name: '' });
    const whitespace = row({ merchant_name: '   ' });
    const nameless = [
      row({ merchant_name: '', category_id: 'cat-shopping' }),
      row({ merchant_name: '', category_id: 'cat-shopping' }),
      row({ merchant_name: null, category_id: 'cat-shopping' }),
    ];

    expect(plan([blank, whitespace, ...nameless], [['', 'cat-dining']])).toEqual([]);
  });

  it('ignores a rule that points at no category', () => {
    const blank = row({ merchant_name: 'Uber' });

    expect(plan([blank], [])).toEqual([]);
  });
});
