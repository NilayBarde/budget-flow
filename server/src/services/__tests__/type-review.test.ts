import { describe, it, expect, vi } from 'vitest';

vi.mock('../../db/supabase.js', () => ({ supabase: {} }));
const { typeReviewReason } = await import('../type-review.js');
type Row = Parameters<typeof typeReviewReason>[0];

const row = (over: Partial<Row> = {}): Row => ({
  id: 't', date: '2026-12-01', amount: 20, account_id: 'a', merchant_name: 'X', merchant_display_name: null,
  original_description: 'X', transaction_type: 'expense', type_source: 'sign', type_manually_set: false,
  is_venmo_settlement: false, pending: false, paired_transaction_id: null, plaid_category: null, ...over,
});
const card = { isVenmo: false, isCreditCard: true };
const cash = { isVenmo: false, isCreditCard: false };

describe('typeReviewReason', () => {
  it('flags a type guessed only from the sign', () => {
    expect(typeReviewReason(row(), card)).toBe('sign');
  });

  it('never flags what the user decided, a payback, a pending charge, Venmo or a paired transfer', () => {
    expect(typeReviewReason(row({ type_manually_set: true }), card)).toBeNull();
    expect(typeReviewReason(row({ is_venmo_settlement: true }), card)).toBeNull();
    expect(typeReviewReason(row({ pending: true }), card)).toBeNull();
    expect(typeReviewReason(row(), { isVenmo: true, isCreditCard: false })).toBeNull();
    expect(typeReviewReason(row({ paired_transaction_id: 'other' }), card)).toBeNull();
  });

  it('flags a keyword that contradicts Plaid', () => {
    const k = { type_source: 'keyword' as const };
    expect(typeReviewReason(row({ ...k, transaction_type: 'transfer', plaid_category: { primary: 'RENT_AND_UTILITIES' } }), cash)).toBe('keyword_vs_plaid');
    expect(typeReviewReason(row({ ...k, transaction_type: 'income', amount: -5, plaid_category: { primary: 'TRANSFER_IN' } }), cash)).toBe('keyword_vs_plaid');
    expect(typeReviewReason(row({ ...k, transaction_type: 'transfer', amount: -5, plaid_category: { primary: 'INCOME' } }), cash)).toBe('keyword_vs_plaid');
  });

  it('accepts the known good overrides', () => {
    const k = { type_source: 'keyword' as const };
    // A broker purchase is a kind of money out
    expect(typeReviewReason(row({ ...k, transaction_type: 'investment', plaid_category: { primary: 'TRANSFER_OUT' } }), cash)).toBeNull();
    // A card statement credit is a refund Plaid files as a transfer in
    expect(typeReviewReason(row({ ...k, transaction_type: 'return', amount: -34, plaid_category: { primary: 'TRANSFER_IN' } }), card)).toBeNull();
    // Agreeing with Plaid, or Plaid with no category
    expect(typeReviewReason(row({ ...k, transaction_type: 'expense', plaid_category: { primary: 'FOOD_AND_DRINK' } }), card)).toBeNull();
    expect(typeReviewReason(row({ ...k, transaction_type: 'transfer' }), card)).toBeNull();
  });

  it('still flags a statement credit style row that is not on a card', () => {
    expect(typeReviewReason(row({ type_source: 'keyword', transaction_type: 'return', amount: -34, plaid_category: { primary: 'TRANSFER_IN' } }), cash)).toBe('keyword_vs_plaid');
  });

  it('flags medium confidence Plaid income and transfers only', () => {
    const p = (type: Row['transaction_type'], confidence_level: string) =>
      row({ type_source: 'plaid', transaction_type: type, plaid_category: { primary: 'INCOME', confidence_level } });
    expect(typeReviewReason(p('income', 'MEDIUM'), cash)).toBe('plaid_unsure');
    expect(typeReviewReason(p('transfer', 'MEDIUM'), cash)).toBe('plaid_unsure');
    expect(typeReviewReason(p('income', 'HIGH'), cash)).toBeNull();
    expect(typeReviewReason(p('expense', 'MEDIUM'), cash)).toBeNull();
  });

  it('leaves rule and pair sources alone', () => {
    expect(typeReviewReason(row({ type_source: 'rule' }), card)).toBeNull();
    expect(typeReviewReason(row({ type_source: 'pair' }), card)).toBeNull();
  });
});
