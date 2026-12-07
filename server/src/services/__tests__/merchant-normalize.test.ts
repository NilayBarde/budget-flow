import { describe, it, expect, vi } from 'vitest';

vi.mock('../../db/supabase.js', () => ({ supabase: {} }));

const { normalizeMerchantName } = await import('../merchant-normalize.js');
const { buildMerchantMappingLookup } = await import('../merchant-mappings.js');
type MerchantMapping = import('../merchant-mappings.js').MerchantMapping;

describe('normalizeMerchantName', () => {
  it.each([
    ['Hyprn Cafe', 'hyprn cafe'],
    ['AplPay HYPRN CAFE 65NEW YORK NY', 'hyprn cafe'],
    ['HYPRN CAFE 65572    NEW YORK            NY', 'hyprn cafe'],
    ['AplPay TST* MARTHAS BROOKLYN            NY', 'marthas'],
    ['TST* REN 00196229   BROOKLYN            NY', 'ren'],
    ['AplPay CHIPOTLE 5059BROOKLYN NY', 'chipotle'],
    ['AplPay DUANE READE #BROOKLYN NY', 'duane reade'],
    ['AplPay FOODTOWN 0000BROOKLYN NY', 'foodtown'],
    ['AplPay GRUBHUB*CASACNEW YORK NY', 'casac'],
    ['AplPay PY *BLACK STABROOKLYN NY', 'black sta'],
    ['AplPay SQ *BLUE BOTTLE NEW YORK NY', 'blue bottle'],
    ['AplPay SP MOVING IMAASTORIA NY', 'moving ima'],
    ['AplPay SNACK* TIGER SAN FRANCISCO CA', 'tiger'],
    ['AplPay LULULEMON ATH(877)263-9300 CA', 'lululemon ath'],
    ['AplPay HOME SWEET HONew York City NY', 'home sweet ho'],
  ])('%s -> %s', (raw, expected) => {
    expect(normalizeMerchantName(raw)).toBe(expected);
  });

  it('keeps an unknown city rather than guess where the merchant ends', () => {
    expect(normalizeMerchantName('AplPay SARKU JAPAN MISSION VIEJ CA')).toBe('sarku japan mission viej ca');
  });

  it('keeps brand prefixes whose remainder is an order code', () => {
    expect(normalizeMerchantName('AplPay AMZ*TL5DZY0LLSTAMFORD CT')).toBe('amz*tl5dzy0llstamford ct');
  });

  it('keeps a short number that is part of the name', () => {
    expect(normalizeMerchantName('STUDIO 54 NEW YORK NY')).toBe('studio 54');
    expect(normalizeMerchantName('PIER 17 NEW YORK NY')).toBe('pier 17');
    expect(normalizeMerchantName('AplPay HYPRN CAFE 65NEW YORK NY')).toBe('hyprn cafe');
  });

  it('never returns an empty string', () => {
    expect(normalizeMerchantName('BROOKLYN NY')).toBe('brooklyn ny');
    expect(normalizeMerchantName('AplPay ')).toBe('aplpay');
    expect(normalizeMerchantName('12345')).toBe('12345');
  });

  it('keeps clearly different merchants apart', () => {
    expect(normalizeMerchantName('AplPay 7-ELEVEN 3739LINCOLN NH')).not.toBe(normalizeMerchantName('7 Eleven'));
    expect(normalizeMerchantName('AplPay AMC 0552 EMPINEW YORK NY')).not.toBe(
      normalizeMerchantName('AplPay AMC 2110 VILLNEW YORK NY'),
    );
  });
});

const rule = (overrides: Partial<MerchantMapping>): MerchantMapping => ({
  id: 'r',
  original_name: 'x',
  display_name: 'X',
  default_category_id: 'cat-food',
  default_transaction_type: null,
  ...overrides,
});

describe('MerchantMappingLookup.find', () => {
  it('matches a variant through the normalized name', () => {
    const lookup = buildMerchantMappingLookup([rule({ id: 'hyprn', original_name: 'Hyprn Cafe' })]);
    expect(lookup.find(null, 'AplPay HYPRN CAFE 65NEW YORK NY')?.id).toBe('hyprn');
    expect(lookup.findExact(null, 'AplPay HYPRN CAFE 65NEW YORK NY')).toBeUndefined();
  });

  it('prefers an exact match on any candidate over a normalized one', () => {
    const lookup = buildMerchantMappingLookup([
      rule({ id: 'norm', original_name: 'Hyprn Cafe', default_category_id: 'a' }),
      rule({ id: 'exact', original_name: 'AplPay HYPRN CAFE 65NEW YORK NY', default_category_id: 'b' }),
    ]);
    expect(lookup.find('Hyprn cafe 99', 'AplPay HYPRN CAFE 65NEW YORK NY')?.id).toBe('exact');
  });

  it('returns nothing when rules under one normalized name disagree', () => {
    const lookup = buildMerchantMappingLookup([
      rule({ id: 'a', original_name: 'AplPay TRADER JOE S NEW YORK NY', default_category_id: 'groceries' }),
      rule({ id: 'b', original_name: 'AplPay TRADER JOE S BROOKLYN NY', default_category_id: 'dining' }),
    ]);
    expect(lookup.find('AplPay TRADER JOE S LARCHMONT NY')).toBeUndefined();
    expect(lookup.find('AplPay TRADER JOE S BROOKLYN NY')?.id).toBe('b');
  });

  it('matches when rules under one normalized name agree', () => {
    const lookup = buildMerchantMappingLookup([
      rule({ id: 'a', original_name: 'AplPay TRADER JOE S NEW YORK NY' }),
      rule({ id: 'b', original_name: 'AplPay TRADER JOE S BROOKLYN NY' }),
    ]);
    expect(lookup.find('TRADER JOE S QUEENS NY')?.id).toBe('a');
  });

  it('returns undefined when nothing matches', () => {
    const lookup = buildMerchantMappingLookup([rule({ original_name: 'Hyprn Cafe' })]);
    expect(lookup.find(null, undefined, 'Blue Bottle')).toBeUndefined();
  });
});
