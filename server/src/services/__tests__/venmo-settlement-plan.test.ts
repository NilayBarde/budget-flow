import { describe, it, expect } from 'vitest';
import {
  VenmoSettlementValidationError,
  parseVenmoSender,
  planSettlementLink,
  rankSettlementSuggestions,
  splitNamesSender,
  type PlanSplit,
} from '../venmo-settlement-plan.js';

describe('parseVenmoSender', () => {
  it('takes the name before the note', () => {
    expect(parseVenmoSender('Matt Vieira "oct Wifi"')).toBe('Matt Vieira');
  });
  it('uses the whole name when there is no note, and null when there is nothing', () => {
    expect(parseVenmoSender('MARISSA PARAGANO')).toBe('MARISSA PARAGANO');
    expect(parseVenmoSender('"just a note"')).toBeNull();
    expect(parseVenmoSender(null)).toBeNull();
  });
});

describe('splitNamesSender', () => {
  it.each([
    ['Matt V', 'Matt Vieira', true],
    ['Natalie M', 'Natalie Mcaleer', true],
    ['Diva', 'Diva Kc', true],
    ['Thomas Hodge', 'Thomas Hodge', true],
    ['Matt V', 'Matt Smith', false],
    ['Griffin B', 'Matt Vieira', false],
    ['Other', 'Matt Vieira', false],
    ['Your portion', 'Matt Vieira', false],
  ])('%s names %s: %s', (label, sender, expected) => {
    expect(splitNamesSender(label, sender)).toBe(expected);
  });
});

describe('rankSettlementSuggestions', () => {
  const split = (splitId: string, splitDescription: string, remainingAmount: number, date = '2026-11-10') => ({
    splitId,
    transactionId: `p-${splitId}`,
    splitDescription,
    date,
    remainingAmount,
  });

  it('puts the split named for the sender ahead of one that only matches the amount', () => {
    const ranked = rankSettlementSuggestions({ amount: -39, date: '2026-11-11', merchantName: 'Thomas Hodge "kent"' }, [
      split('exact', 'Other', 39),
      split('named', 'Thomas H', 38.32),
    ]);
    expect(ranked.map((r) => r.split.splitId)).toEqual(['named', 'exact']);
    expect(ranked[1]).toMatchObject({ exactAmount: true, namesSender: false });
  });

  it('never ranks a name match weeks away above a split close in time', () => {
    const ranked = rankSettlementSuggestions({ amount: -15, date: '2026-10-26', merchantName: 'Matt Vieira "Pot"' }, [
      split('december-coned', 'Matt Vieira', 84.25, '2026-12-05'),
      split('october-other', 'Other', 15, '2026-10-25'),
    ]);
    expect(ranked.map((r) => r.split.splitId)).toEqual(['october-other', 'december-coned']);
  });

  it('then prefers splits within the window, the closest amount, then the closest date', () => {
    const ranked = rankSettlementSuggestions({ amount: -24, date: '2026-11-11', merchantName: 'Gabrielle West "za"' }, [
      split('far-away', 'Other', 24.5, '2026-08-01'),
      split('close-amount-later', 'Other', 23.4, '2026-11-20'),
      split('close-amount-sooner', 'Other', 23.4, '2026-11-12'),
      split('worse-amount', 'Other', 10, '2026-11-11'),
    ]);
    expect(ranked.map((r) => r.split.splitId)).toEqual(['close-amount-sooner', 'close-amount-later', 'worse-amount', 'far-away']);
  });
});

describe('planSettlementLink', () => {
  // Spunto: $327.55, the user's $23.35 and 13 others at $23.40.
  const spunto = (overrides: Partial<Record<string, Partial<PlanSplit>>> = {}): PlanSplit[] => [
    { id: 'mine', parentTransactionId: 'spunto', amount: 23.35, isMyShare: true, settledAmount: 0, ...overrides.mine },
    { id: 'gabrielle', parentTransactionId: 'spunto', amount: 23.4, isMyShare: false, settledAmount: 0, ...overrides.gabrielle },
    { id: 'rob', parentTransactionId: 'spunto', amount: 23.4, isMyShare: false, settledAmount: 0, ...overrides.rob },
  ];

  it('closes a split at exactly what it owed with no adjustment', () => {
    expect(planSettlementLink(-23.4, [{ splitId: 'gabrielle', amount: 23.4 }], spunto())).toEqual({
      settlements: [{ split_id: 'gabrielle', amount: 23.4, amount_adjustment: 0, my_share_split_id: null }],
      splitChanges: [],
      extraIncome: 0,
      owedToPayer: 0,
    });
  });

  it('resizes the split to a rounded-up payment and takes the difference off the user share', () => {
    expect(planSettlementLink(-24, [{ splitId: 'gabrielle', amount: 24 }], spunto())).toEqual({
      settlements: [{ split_id: 'gabrielle', amount: 24, amount_adjustment: 0.6, my_share_split_id: 'mine' }],
      splitChanges: [
        { splitId: 'gabrielle', parentTransactionId: 'spunto', from: 23.4, to: 24 },
        { splitId: 'mine', parentTransactionId: 'spunto', from: 23.35, to: 22.75 },
      ],
      extraIncome: 0,
      owedToPayer: 0,
    });
  });

  it('grows the user share when someone paid less than the split said', () => {
    const plan = planSettlementLink(-20, [{ splitId: 'gabrielle', amount: 20 }], spunto());
    expect(plan.settlements[0].amount_adjustment).toBe(-3.4);
    expect(plan.splitChanges).toContainEqual({ splitId: 'mine', parentTransactionId: 'spunto', from: 23.35, to: 26.75 });
  });

  it('handles Rob: $23 cash with the rest still owed, then $5 by Venmo closing his split at $28', () => {
    const cash = planSettlementLink(-23, [{ splitId: 'rob', amount: 23, stillOwesRest: true }], spunto());
    expect(cash).toEqual({
      settlements: [{ split_id: 'rob', amount: 23, amount_adjustment: 0, my_share_split_id: null }],
      splitChanges: [],
      extraIncome: 0,
      owedToPayer: 0,
    });

    const venmo = planSettlementLink(-5, [{ splitId: 'rob', amount: 5 }], spunto({ rob: { settledAmount: 23 } }));
    expect(venmo.settlements).toEqual([{ split_id: 'rob', amount: 5, amount_adjustment: 4.6, my_share_split_id: 'mine' }]);
    expect(venmo.splitChanges).toEqual([
      { splitId: 'rob', parentTransactionId: 'spunto', from: 23.4, to: 28 },
      { splitId: 'mine', parentTransactionId: 'spunto', from: 23.35, to: 18.75 },
    ]);
  });

  it('adds adjustments up when one payment covers several splits on the same purchase', () => {
    const plan = planSettlementLink(
      -50,
      [
        { splitId: 'gabrielle', amount: 25 },
        { splitId: 'rob', amount: 25 },
      ],
      spunto(),
    );
    expect(plan.splitChanges).toContainEqual({ splitId: 'mine', parentTransactionId: 'spunto', from: 23.35, to: 20.15 });
  });

  it('splits one payment across purchases, each adjusting its own user share', () => {
    const splits: PlanSplit[] = [
      ...spunto(),
      { id: 'mine-2', parentTransactionId: 'kent', amount: 38.33, isMyShare: true, settledAmount: 0 },
      { id: 'natalie', parentTransactionId: 'kent', amount: 38.32, isMyShare: false, settledAmount: 0 },
    ];
    const plan = planSettlementLink(
      -81,
      [
        { splitId: 'natalie', amount: 40 },
        { splitId: 'gabrielle', amount: 41 },
      ],
      splits,
    );
    expect(plan.settlements.map((s) => s.my_share_split_id)).toEqual(['mine-2', 'mine']);
  });

  const expectRefused = (fn: () => unknown, message: RegExp) => {
    expect(fn).toThrow(VenmoSettlementValidationError);
    expect(fn).toThrow(message);
  };

  it('refuses money going out', () => {
    expectRefused(() => planSettlementLink(24, [{ splitId: 'gabrielle', amount: 24 }], spunto()), /money coming in/);
  });

  it('refuses amounts that do not add up to the payment', () => {
    expectRefused(() => planSettlementLink(-24, [{ splitId: 'gabrielle', amount: 20 }], spunto()), /add up to 20.00/);
  });

  it('refuses no splits, a split twice, a non-positive amount, or a missing split', () => {
    expectRefused(() => planSettlementLink(-24, [], spunto()), /at least one/);
    expectRefused(
      () => planSettlementLink(-24, [{ splitId: 'gabrielle', amount: 12 }, { splitId: 'gabrielle', amount: 12 }], spunto()),
      /twice/,
    );
    expectRefused(() => planSettlementLink(-24, [{ splitId: 'gabrielle', amount: 24 }, { splitId: 'rob', amount: 0 }], spunto()), /positive/);
    expectRefused(() => planSettlementLink(-24, [{ splitId: 'nobody', amount: 24 }], spunto()), /not found/);
  });

  it("refuses the user's own share and a split that is already settled", () => {
    expectRefused(() => planSettlementLink(-5, [{ splitId: 'mine', amount: 5 }], spunto()), /own share/);
    expectRefused(
      () => planSettlementLink(-5, [{ splitId: 'gabrielle', amount: 5 }], spunto({ gabrielle: { settledAmount: 23.4 } })),
      /already settled/,
    );
  });

  it('refuses "still owes the rest" when the payment covers everything owed', () => {
    expectRefused(() => planSettlementLink(-23.4, [{ splitId: 'gabrielle', amount: 23.4, stillOwesRest: true }], spunto()), /nothing is left/);
  });

  it('refuses a different amount when the purchase has no single split for the user share', () => {
    const noMine = spunto().filter((s) => s.id !== 'mine');
    expectRefused(() => planSettlementLink(-24, [{ splitId: 'gabrielle', amount: 24 }], noMine), /no split for your own portion/);
    // An exact amount needs no adjustment, so it still links.
    expect(() => planSettlementLink(-23.4, [{ splitId: 'gabrielle', amount: 23.4 }], noMine)).not.toThrow();

    const twoMine = [...spunto(), { id: 'mine-b', parentTransactionId: 'spunto', amount: 1, isMyShare: true, settledAmount: 0 }];
    expectRefused(() => planSettlementLink(-24, [{ splitId: 'gabrielle', amount: 24 }], twoMine), /more than one split/);
  });

  describe('paying more than the whole purchase', () => {
    // Empower: $66.01, the user's $0.01 and Diva's $66. Diva sent $71.
    const empower: PlanSplit[] = [
      { id: 'mine', parentTransactionId: 'empower', amount: 0.01, isMyShare: true, settledAmount: 0 },
      { id: 'diva', parentTransactionId: 'empower', amount: 66, isMyShare: false, settledAmount: 0 },
    ];

    it('closes their split at the whole bill, takes the user share to 0, and makes the rest income', () => {
      expect(planSettlementLink(-71, [{ splitId: 'diva', amount: 71 }], empower, { allowExtraIncome: true })).toEqual({
        settlements: [{ split_id: 'diva', amount: 66.01, amount_adjustment: 0.01, my_share_split_id: 'mine' }],
        splitChanges: [
          { splitId: 'diva', parentTransactionId: 'empower', from: 66, to: 66.01 },
          { splitId: 'mine', parentTransactionId: 'empower', from: 0.01, to: 0 },
        ],
        extraIncome: 4.99,
        owedToPayer: 0,
      });
    });

    it('takes the extra off the last pick first when several splits share the purchase', () => {
      const plan = planSettlementLink(
        -60,
        [
          { splitId: 'gabrielle', amount: 30 },
          { splitId: 'rob', amount: 30 },
        ],
        spunto(),
        { allowExtraIncome: true },
      );
      // 23.35 of the user's share can absorb 13.20 of overpayment, so 0 is left over.
      expect(plan.extraIncome).toBe(0);

      const big = planSettlementLink(
        -100,
        [
          { splitId: 'gabrielle', amount: 30 },
          { splitId: 'rob', amount: 70 },
        ],
        spunto(),
        { allowExtraIncome: true },
      );
      // Adjustments 6.60 + 46.60 = 53.20; the share absorbs 23.35, so 29.85 is extra, all from Rob's pick.
      expect(big.extraIncome).toBe(29.85);
      expect(big.settlements).toEqual([
        { split_id: 'gabrielle', amount: 30, amount_adjustment: 6.6, my_share_split_id: 'mine' },
        { split_id: 'rob', amount: 40.15, amount_adjustment: 16.75, my_share_split_id: 'mine' },
      ]);
      expect(big.splitChanges).toContainEqual({ splitId: 'mine', parentTransactionId: 'spunto', from: 23.35, to: 0 });
    });

    it('refuses it for cash, which has no account to hold income', () => {
      expectRefused(() => planSettlementLink(-71, [{ splitId: 'diva', amount: 71 }], empower), /Cash beyond the bill/);
    });
  });

  describe('netting out what the user owed the payer', () => {
    it('closes the splits at the full amount when the payer subtracted what the user owed', () => {
      // Gabrielle owed 23.40, the user owed her 3.40, she sent 20.
      const plan = planSettlementLink(-20, [{ splitId: 'gabrielle', amount: 23.4 }], spunto(), { owedToPayer: 3.4 });
      expect(plan).toEqual({
        settlements: [{ split_id: 'gabrielle', amount: 23.4, amount_adjustment: 0, my_share_split_id: null }],
        splitChanges: [],
        extraIncome: 0,
        owedToPayer: 3.4,
      });
    });

    it('expects the amounts to cover the payment plus what was owed', () => {
      expectRefused(
        () => planSettlementLink(-20, [{ splitId: 'gabrielle', amount: 20 }], spunto(), { owedToPayer: 3.4 }),
        /payment plus what you owed them \(23\.40\)/,
      );
    });

    it('refuses a negative amount owed', () => {
      expectRefused(() => planSettlementLink(-20, [{ splitId: 'gabrielle', amount: 20 }], spunto(), { owedToPayer: -1 }), /zero or more/);
    });
  });

  it('keeps the purchase total the same', () => {
    const splits = spunto();
    const before = splits.reduce((sum, s) => sum + s.amount, 0);
    const { splitChanges } = planSettlementLink(-24, [{ splitId: 'gabrielle', amount: 24 }], splits);
    const after = splits.reduce((sum, s) => sum + (splitChanges.find((c) => c.splitId === s.id)?.to ?? s.amount), 0);
    expect(after).toBeCloseTo(before, 2);
  });
});
