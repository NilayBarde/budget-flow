import { describe, it, expect } from 'vitest';
import { detectTransactionType, detectTransactionTypeWithSource, isVenmoAccount, venmoAccountIdsFrom } from '../transaction-type.js';

describe('detectTransactionType', () => {
  // ── Transfer detection via text patterns ──────────────────────────────

  describe('transfer detection (text patterns)', () => {
    const transferCases: [string, string][] = [
      ['Credit Card Auto Pay', 'credit card auto pay'],
      ['Credit Card-Payment', 'credit card payment'],
      ['Card Payment Thank You', 'card payment'],
      ['Payment Thank You', 'payment thank you'],
      ['AutoPay', 'autopay'],
      ['Auto-Pay Confirmation', 'auto-pay'],
      ['CREDIT CRD', 'credit crd'],
      ['CRD AUTOPAY', 'crd autopay'],
      ['EPAYMENT RECEIVED', 'epayment'],
      ['E-Payment ACH', 'e-payment'],
      ['Bank Transfer Out', 'transfer keyword'],
      ['Wire Transfer', 'wire transfer'],
      ['payment', 'exact "payment"'],
      ['Loan Payment', 'loan payment'],
      ['Mortgage Payment', 'mortgage payment'],
      ['Monthly PMT', 'pmt abbreviation'],
      ['Zelle Payment John', 'zelle'],
      ['Cash App Transfer', 'cash app'],
      ['AcctVerify Micro-Deposit', 'acctverify'],
      ['Account Verification', 'account verification'],
      ['Apple Cash-Bank Xfer', 'bank xfer'],
      ['Mobile PMT Received', 'mobile pmt'],
      ['Amex Epayment-Ach Pmt', 'ach pmt'],
      ['Emergency Fund Money Out Cash', 'money out cash'],
      ['Emergency Fund Money In Cash', 'money in cash'],
      ['Emergency Fund Money Out', 'fund money out'],
    ];

    for (const [text, label] of transferCases) {
      it(`detects "${text}" as transfer (${label})`, () => {
        expect(detectTransactionType(50, [text])).toBe('transfer');
      });
    }
  });

  // ── Investment detection via text patterns ────────────────────────────

  describe('investment detection (text patterns)', () => {
    const investmentCases: [string, string][] = [
      ['Robinhood-Debits-123', 'robinhood debits'],
      ['Robinhood Debit', 'robinhood debit'],
      ['Fidelity Investments', 'fidelity'],
      ['Vanguard Brokerage', 'vanguard'],
      ['Charles Schwab', 'schwab'],
      ['Etrade Purchase', 'etrade'],
      ['E-Trade Securities', 'e-trade'],
      ['TD Ameritrade', 'td ameritrade'],
      ['Coinbase Purchase', 'coinbase'],
      ['Webull Securities', 'webull'],
      ['Acorns Investing', 'acorns'],
      ['Betterment Auto-Invest', 'betterment'],
    ];

    for (const [text, label] of investmentCases) {
      it(`detects "${text}" as investment (${label})`, () => {
        expect(detectTransactionType(100, [text])).toBe('investment');
      });
    }
  });

  // ── Priority: transfer wins over investment ───────────────────────────

  describe('priority ordering', () => {
    it('transfer pattern wins over investment pattern (e.g., Robinhood Card Payment)', () => {
      // "Card Payment" matches transfer; "Robinhood" matches investment.
      // Transfer should win because it's checked first.
      expect(detectTransactionType(50, ['Robinhood Card Payment'])).toBe('transfer');
    });

    it('transfer pattern wins when texts array has both types', () => {
      expect(detectTransactionType(50, ['Zelle', 'Fidelity'])).toBe('transfer');
    });

    it('"Etrade Transfer" is transfer (transfer keyword takes priority)', () => {
      expect(detectTransactionType(100, ['Etrade Transfer'])).toBe('transfer');
    });

    it('plain "Robinhood" without debit(s) is expense (pattern requires debits?)', () => {
      expect(detectTransactionType(100, ['Robinhood'])).toBe('expense');
    });
  });

  // ── Plaid PFC-based detection ─────────────────────────────────────────

  describe('Plaid PFC detection', () => {
    it('detects TRANSFER_IN as transfer', () => {
      expect(
        detectTransactionType(50, ['Unknown Merchant'], { primary: 'TRANSFER_IN' }),
      ).toBe('transfer');
    });

    it('detects TRANSFER_OUT as transfer', () => {
      expect(
        detectTransactionType(50, ['Unknown Merchant'], { primary: 'TRANSFER_OUT' }),
      ).toBe('transfer');
    });

    it('detects LOAN_PAYMENTS as transfer', () => {
      expect(
        detectTransactionType(100, ['SoFi'], { primary: 'LOAN_PAYMENTS' }),
      ).toBe('transfer');
    });

    it('detects INCOME PFC as income (positive amount)', () => {
      expect(
        detectTransactionType(3000, ['Employer Inc'], { primary: 'INCOME' }),
      ).toBe('income');
    });

    it('detects investment via Plaid detailed category', () => {
      expect(
        detectTransactionType(500, ['Some Broker'], {
          primary: 'TRANSFER_OUT',
          detailed: 'TRANSFER_OUT_INVESTMENT_AND_RETIREMENT_FUNDS',
        }),
      ).toBe('investment');
    });

    it('detects retirement via Plaid detailed category', () => {
      expect(
        detectTransactionType(200, ['401k Contribution'], {
          primary: 'TRANSFER_OUT',
          detailed: 'RETIREMENT_CONTRIBUTION',
        }),
      ).toBe('investment');
    });

    it('does not treat BANK_FEES as a transfer', () => {
      expect(detectTransactionType(12, ['Monthly Service Fee'], { primary: 'BANK_FEES' })).toBe('expense');
    });
  });

  // ── isVenmo bypasses the PFC transfer check ─────────────────────────────

  describe('isVenmo bypasses TRANSFER_IN/TRANSFER_OUT', () => {
    it('an unmatched incoming Venmo payment is a return, not a transfer, when isVenmo is true', () => {
      expect(
        detectTransactionType(-25, ['Venmo'], { primary: 'TRANSFER_IN' }, undefined, true),
      ).toBe('return');
    });

    it('an unmatched outgoing Venmo payment is an expense, not a transfer, when isVenmo is true', () => {
      expect(
        detectTransactionType(25, ['Venmo'], { primary: 'TRANSFER_OUT' }, undefined, true),
      ).toBe('expense');
    });

    it('without isVenmo, the same payment still becomes a transfer (regression guard)', () => {
      expect(detectTransactionType(-25, ['Venmo'], { primary: 'TRANSFER_IN' })).toBe('transfer');
    });

    it('isVenmo does not override an explicit text transfer pattern', () => {
      expect(
        detectTransactionType(50, ['Venmo Autopay'], { primary: 'TRANSFER_IN' }, undefined, true),
      ).toBe('transfer');
    });

    it('isVenmo does not affect non-PFC detection paths (amount sign still applies)', () => {
      expect(detectTransactionType(-25, ['Venmo'], null, undefined, true)).toBe('return');
      expect(detectTransactionType(25, ['Venmo'], null, undefined, true)).toBe('expense');
    });

    it('still types an INVESTMENT detailed category as investment when the primary is INCOME', () => {
      expect(
        detectTransactionType(-40, ['Brokerage'], { primary: 'INCOME', detailed: 'INCOME_INVESTMENT_GAIN' }),
      ).toBe('investment');
    });

    it('treats pension income as income, not as a retirement investment', () => {
      // The detailed category contains RETIREMENT, but the primary says money is coming in as income.
      expect(
        detectTransactionType(-1800, ['State Pension'], {
          primary: 'INCOME',
          detailed: 'INCOME_RETIREMENT_PENSION',
        }),
      ).toBe('income');
    });
  });

  // ── Plaid spending category beats text patterns ───────────────────────

  describe('Plaid spending category overrides text patterns', () => {
    it('utility bill payment is an expense, not a transfer', () => {
      expect(
        detectTransactionType(394.21, ['Con Edison', 'CONED BILL PAYMENT'], {
          primary: 'RENT_AND_UTILITIES',
          detailed: 'RENT_AND_UTILITIES_GAS_AND_ELECTRICITY',
        }),
      ).toBe('expense');
    });

    it('phone bill payment is an expense', () => {
      expect(
        detectTransactionType(30.39, ['ATT* BILL PAYMENT'], {
          primary: 'RENT_AND_UTILITIES',
          detailed: 'RENT_AND_UTILITIES_OTHER_UTILITIES',
        }),
      ).toBe('expense');
    });

    it('card payment stays a transfer even when Plaid mislabels it as spending', () => {
      // Plaid returned RENT_AND_UTILITIES_RENT for a Bilt card payment
      expect(
        detectTransactionType(13.18, ['Bilt Card - PMT Withdrawal WITHDRAWAL'], {
          primary: 'RENT_AND_UTILITIES',
          detailed: 'RENT_AND_UTILITIES_RENT',
        }),
      ).toBe('transfer');
      expect(
        detectTransactionType(40, ['Zelle Cafe'], { primary: 'FOOD_AND_DRINK' }),
      ).toBe('transfer');
      expect(
        detectTransactionType(317.99, ['Amex Epayment - ACH Payment Withdrawal'], {
          primary: 'GENERAL_SERVICES',
        }),
      ).toBe('transfer');
    });

    it('direct debit and billpay wording also yield to a spending category', () => {
      expect(
        detectTransactionType(80, ['Direct Debit Insurance'], { primary: 'GENERAL_SERVICES' }),
      ).toBe('expense');
      expect(
        detectTransactionType(60, ['BillPay Water'], { primary: 'RENT_AND_UTILITIES' }),
      ).toBe('expense');
    });

    it('spending category beats an investment pattern', () => {
      expect(
        detectTransactionType(100, ['Fidelity Cafe'], { primary: 'FOOD_AND_DRINK' }),
      ).toBe('expense');
    });

    it('negative amount on a spending category is a return', () => {
      expect(
        detectTransactionType(-30, ['Bill Pay Refund'], { primary: 'GENERAL_MERCHANDISE' }),
      ).toBe('return');
    });

    it('vague Plaid categories still fall through to the text patterns', () => {
      expect(
        detectTransactionType(50, ['Zelle Payment'], { primary: 'OTHER' }),
      ).toBe('transfer');
      expect(
        detectTransactionType(100, ['Fidelity'], { primary: 'TRANSFER_OUT' }),
      ).toBe('investment');
      expect(
        detectTransactionType(520, ['Payment'], { primary: 'LOAN_PAYMENTS' }),
      ).toBe('transfer');
    });

    it('INCOME category does not override a transfer pattern', () => {
      expect(
        detectTransactionType(-63.45, ['Emergency fund Money in CASH_CATEGORY'], {
          primary: 'INCOME',
        }),
      ).toBe('transfer');
    });

    it('bill pay wording is spending even without a Plaid category', () => {
      expect(detectTransactionType(394.21, ['CONED BILL PAYMENT'], null)).toBe('expense');
      expect(detectTransactionType(80, ['Bill Pay Electric'], null)).toBe('expense');
      expect(detectTransactionType(60, ['BillPay Water'], null)).toBe('expense');
      expect(detectTransactionType(30.39, ['ATT* BILL PAYMENT DALLAS TX'], null)).toBe('expense');
    });
  });

  describe('card statement credits', () => {
    it('is a return even when Plaid files it as a transfer in', () => {
      const transferIn = { primary: 'TRANSFER_IN', detailed: 'TRANSFER_IN_OTHER_TRANSFER_IN' };
      expect(detectTransactionType(-34.14, ['AMEX RESY CREDIT'], transferIn, 'credit card')).toBe('return');
      expect(detectTransactionType(-300, ['AMEX Equinox Credit'], transferIn, 'credit card')).toBe('return');
      expect(detectTransactionType(-209, ['AMEX CLEAR PLUS CREDIT'], transferIn, 'credit card')).toBe('return');
    });

    it('leaves a card payment a transfer', () => {
      expect(detectTransactionType(-500, ['MOBILE PAYMENT - THANK YOU'], null, 'credit card')).toBe('transfer');
      expect(detectTransactionType(-500, ['Credit Card Payment'], null, 'credit card')).toBe('transfer');
      expect(
        detectTransactionType(-500, ['AMEX credit'], { primary: 'LOAN_PAYMENTS' }, 'credit card'),
      ).toBe('transfer');
    });

    it('only applies to credit card accounts', () => {
      expect(detectTransactionType(-25, ['Store credit'], null, 'checking')).toBe('return');
      expect(
        detectTransactionType(-25, ['Some credit'], { primary: 'TRANSFER_IN' }, 'checking'),
      ).toBe('transfer');
    });
  });

  describe('money coming in from a brokerage', () => {
    const fromInvestments = { primary: 'TRANSFER_IN', detailed: 'TRANSFER_IN_INVESTMENT_AND_RETIREMENT_FUNDS' };

    it('is a transfer into a cash account', () => {
      expect(detectTransactionType(-6878.97, ['MERRILL LYNCH'], fromInvestments, 'checking')).toBe('transfer');
      expect(detectTransactionType(-500, ['Fidelity withdrawal'], null, 'checking')).toBe('transfer');
    });

    it('money going to a brokerage is still investment', () => {
      expect(detectTransactionType(500, ['Fidelity'], null, 'checking')).toBe('investment');
      expect(
        detectTransactionType(1000, ['MERRILL LYNCH'], { primary: 'TRANSFER_OUT', detailed: 'TRANSFER_OUT_INVESTMENT_AND_RETIREMENT_FUNDS' }, 'checking'),
      ).toBe('investment');
    });
  });

  // ── Amount sign logic ─────────────────────────────────────────────────

  describe('interest earned', () => {
    it('is income even when the wording matches a transfer pattern (Wealthfront emergency fund)', () => {
      expect(
        detectTransactionType(-66.05, ['November interest (Emergency fund) Money in CASH_CATEGORY'], { primary: 'TRANSFER_IN' }, 'cash management'),
      ).toBe('income');
    });

    it('is income for a plain interest payment', () => {
      expect(detectTransactionType(-0.17, ['Monthly Interest Paid'], null, 'checking')).toBe('income');
    });

    it('leaves Wealthfront internal moves without interest as transfers', () => {
      expect(detectTransactionType(-500, ['Money in CASH_CATEGORY'], { primary: 'TRANSFER_IN' }, 'cash management')).toBe('transfer');
    });

    it('is not income on a credit card, where an interest credit is a refunded charge', () => {
      expect(detectTransactionType(-12.5, ['INTEREST CHARGE REVERSAL'], null, 'credit card')).toBe('return');
    });

    it('is not income when money leaves', () => {
      expect(detectTransactionType(12.5, ['INTEREST CHARGE ON PURCHASES'], null, 'credit card')).toBe('expense');
    });

    it('is not income when an account named for interest sends money', () => {
      expect(detectTransactionType(-500, ['Deposit from Interest Checking'], { primary: 'TRANSFER_IN' }, 'checking')).toBe('transfer');
      // No transfer wording or category either, so it falls through to the amount sign as before.
      expect(detectTransactionType(-500, ['Online Banking payment from INTEREST CHECKING 1234'], null, 'checking')).toBe('return');
    });

    it.each([
      'December interest Interest PAID_INTEREST',
      'January interest Interest payment PAID_INTEREST',
      'February interest (Emergency fund) Money in CASH_CATEGORY',
      'Monthly Interest Paid',
    ])('recognizes the payout wording "%s"', (text) => {
      expect(detectTransactionType(-10, [text], null, 'savings')).toBe('income');
    });

    it('stays a transfer when the text also says transfer', () => {
      expect(detectTransactionType(-200, ['Transfer from Interest Checking'], null, 'checking')).toBe('transfer');
    });
  });

  describe('amount sign logic', () => {
    it('positive amount with no patterns = expense', () => {
      expect(detectTransactionType(25.99, ['Target'])).toBe('expense');
    });

    it('negative amount with no PFC = return', () => {
      expect(detectTransactionType(-15.0, ['Amazon Refund'])).toBe('return');
    });

    it('negative amount with INCOME PFC = income', () => {
      expect(
        detectTransactionType(-3000, ['Employer'], { primary: 'INCOME' }),
      ).toBe('income');
    });

    it('negative amount with non-INCOME PFC = return', () => {
      expect(
        detectTransactionType(-20, ['Amazon'], { primary: 'SHOPPING' }),
      ).toBe('return');
    });
  });

  // ── Credit card inflows ───────────────────────────────────────────────

  describe('credit card inflows', () => {
    it('a payment into a credit card is a transfer even when Plaid tags it INCOME', () => {
      // Real Bilt row: the bank autopay landing on the card, tagged INCOME_RENTAL by Plaid.
      expect(
        detectTransactionType(
          -2497.49,
          ['Payment - Bilt Housing'],
          { primary: 'INCOME', detailed: 'INCOME_RENTAL' },
          'credit card',
        ),
      ).toBe('transfer');
    });

    it('still treats income as income on a checking account', () => {
      expect(
        detectTransactionType(-3000, ['Employer'], { primary: 'INCOME' }, 'checking'),
      ).toBe('income');
    });

    it('still treats a refund on a credit card as a return', () => {
      expect(
        detectTransactionType(-20, ['Amazon'], { primary: 'GENERAL_MERCHANDISE' }, 'credit card'),
      ).toBe('return');
    });

    it('does not change behavior when the account type is unknown', () => {
      expect(
        detectTransactionType(-2497.49, ['Payment - Bilt Housing'], { primary: 'INCOME' }),
      ).toBe('income');
    });
  });

  // ── Gambling cashouts ─────────────────────────────────────────────────

  describe('gambling cashouts', () => {
    // Money from a betting site is the return of what was deposited, not earnings. Counting it as
    // income inflates cash flow in a good month; a return nets against the deposits instead.
    it('a cashout Plaid tags as contractor income is a return', () => {
      // Real row: "Fliff Credit via Nuv" on a checking account.
      expect(
        detectTransactionType(
          -171,
          ['Fliff Credit via Nuv'],
          { primary: 'INCOME', detailed: 'INCOME_CONTRACTOR' },
          'checking',
        ),
      ).toBe('return');
    });

    it.each(['DraftKings', 'FanDuel', 'BetMGM', 'PrizePicks', 'Underdog Fantasy', 'ESPN BET', 'bet365'])(
      'recognises %s as a betting site',
      (operator) => {
        expect(detectTransactionType(-50, [operator], { primary: 'INCOME' }, 'checking')).toBe('return');
      },
    );

    it('a deposit to the site stays an expense', () => {
      expect(detectTransactionType(100, ['Fliff Credit via Nuv'], { primary: 'INCOME' }, 'checking')).toBe('expense');
    });

    it('does not mistake a payroll deposit for a cashout', () => {
      expect(detectTransactionType(-3000, ['GreenLight Workf'], { primary: 'INCOME', detailed: 'INCOME_SALARY' }, 'checking')).toBe('income');
    });

    it.each(['Draft Kings', 'Fan Duel', 'DK*DRAFTKINGS', 'FANDUEL*SPORTSBOOK'])(
      'recognises the spaced or descriptor form %s',
      (text) => {
        expect(detectTransactionType(-50, [text], { primary: 'INCOME' }, 'checking')).toBe('return');
      },
    );

    it('still types money moving between the user\'s own accounts as a transfer', () => {
      // The precedence guarantee: wording that says "transfer" wins over the operator name.
      expect(detectTransactionType(-50, ['DraftKings Transfer'], { primary: 'INCOME' }, 'checking')).toBe('transfer');
    });

    it('types a betting site refund the same way when Plaid gives a spending category', () => {
      expect(detectTransactionType(-50, ['DraftKings'], { primary: 'ENTERTAINMENT', detailed: 'ENTERTAINMENT_CASINOS_AND_GAMBLING' }, 'checking')).toBe('return');
      expect(detectTransactionType(50, ['DraftKings'], { primary: 'ENTERTAINMENT', detailed: 'ENTERTAINMENT_CASINOS_AND_GAMBLING' }, 'checking')).toBe('expense');
    });

    it('does not mistake a sports bar named like a betting app for one', () => {
      expect(detectTransactionType(30, ['Underdog Sports Bar'], { primary: 'FOOD_AND_DRINK' }, 'credit card')).toBe('expense');
      expect(detectTransactionType(-30, ['Underdog Sports Bar'], { primary: 'FOOD_AND_DRINK' }, 'credit card')).toBe('return');
    });

    it('does not match a word that merely contains an operator name', () => {
      expect(detectTransactionType(-40, ['Fanduelity Consulting'], { primary: 'INCOME' }, 'checking')).toBe('income');
    });
  });

  // ── Card bill wording on the bank side ────────────────────────────────

  describe('card bill payments from a bank account', () => {
    // Plaid shortens these to the card issuer's name and labels them as investment transfers,
    // so only the raw bank text tells a card bill from a brokerage contribution.
    const brokerageTransferOut = {
      primary: 'TRANSFER_OUT',
      detailed: 'TRANSFER_OUT_INVESTMENT_AND_RETIREMENT_FUNDS',
    };

    it('types a credit card bill (CCB) payment as a transfer, not an investment', () => {
      expect(
        detectTransactionType(520.13, ['Robinhood', 'Robinhood Ccb - Payment Withdrawal WITHDRAWAL'], brokerageTransferOut),
      ).toBe('transfer');
      expect(
        detectTransactionType(55.52, ['Robinhood', 'Robinhood Ccb-Payment Withdrawal DDA_TRANSACTION'], brokerageTransferOut),
      ).toBe('transfer');
    });

    it('matches "Card - Payment" with spaces and a dash, not only "card-payment"', () => {
      for (const text of [
        'Robinhood Card - Payment Withdrawal WITHDRAWAL',
        'Robinhood Card-Payment Withdrawal DDA_TRANSACTION',
        'Acme Card Payment Withdrawal',
        'Acme Card – Payment',
      ]) {
        expect(detectTransactionType(100, ['Acme', text], brokerageTransferOut)).toBe('transfer');
      }
    });

    it('still types a brokerage contribution as an investment', () => {
      for (const text of ['Robinhood - Debits Withdrawal WITHDRAWAL', 'Robinhood-Debits-411981616 Withdrawal DDA_TRANSACTION']) {
        expect(detectTransactionType(500, ['Robinhood', text], brokerageTransferOut)).toBe('investment');
      }
    });

    it('recognizes "Robinhood - Debits" with spaces as a contribution even without a brokerage category', () => {
      expect(detectTransactionType(540, ['Robinhood', 'Robinhood - Debits Withdrawal WITHDRAWAL'], { primary: 'TRANSFER_OUT' })).toBe('investment');
    });

    it('does not match card payment inside a longer word', () => {
      for (const text of ['Discard Payment Center', 'Scorecard Payment Plan']) {
        expect(detectTransactionType(40, [text], { primary: 'GENERAL_SERVICES' })).toBe('expense');
      }
    });

    it('does not mistake words that merely contain ccb for a card bill', () => {
      expect(detectTransactionType(40, ['Accbury Cafe'], { primary: 'FOOD_AND_DRINK' })).toBe('expense');
    });
  });

  // ── Edge cases ────────────────────────────────────────────────────────

  describe('edge cases', () => {
    it('empty texts array = expense for positive amount', () => {
      expect(detectTransactionType(50, [])).toBe('expense');
    });

    it('empty texts array = return for negative amount', () => {
      expect(detectTransactionType(-50, [])).toBe('return');
    });

    it('empty string in texts = expense for positive amount', () => {
      expect(detectTransactionType(50, [''])).toBe('expense');
    });

    it('null PFC is treated the same as missing PFC', () => {
      expect(detectTransactionType(50, ['Target'], null)).toBe('expense');
    });

    it('zero amount defaults to expense', () => {
      expect(detectTransactionType(0, ['Somewhere'])).toBe('expense');
    });

    it('text pattern check is case-insensitive', () => {
      expect(detectTransactionType(50, ['ZELLE PAYMENT'])).toBe('transfer');
      expect(detectTransactionType(50, ['zelle payment'])).toBe('transfer');
      expect(detectTransactionType(100, ['FIDELITY'])).toBe('investment');
      expect(detectTransactionType(100, ['fidelity'])).toBe('investment');
    });

    it('multiple texts - any match is sufficient', () => {
      // Only the third text matches
      expect(
        detectTransactionType(50, ['Unknown', 'Nothing', 'Zelle Transfer']),
      ).toBe('transfer');
    });
  });
});

describe('isVenmoAccount', () => {
  it('matches when the institution name says Venmo', () => {
    expect(isVenmoAccount('Venmo', 'My Venmo Balance')).toBe(true);
  });

  it('matches when only the account name says Venmo', () => {
    expect(isVenmoAccount(null, 'Venmo')).toBe(true);
  });

  it('is case-insensitive', () => {
    expect(isVenmoAccount('VENMO', null)).toBe(true);
  });

  it('does not match an unrelated bank', () => {
    expect(isVenmoAccount('Chase', 'Chase Checking')).toBe(false);
  });

  it('does not match when both names are null', () => {
    expect(isVenmoAccount(null, null)).toBe(false);
  });
});

describe('venmoAccountIdsFrom', () => {
  it('returns the ids of only the accounts isVenmoAccount matches', () => {
    const ids = venmoAccountIdsFrom([
      { id: 'a1', institution_name: 'Venmo', account_name: 'Personal Profile' },
      { id: 'a2', institution_name: 'Chase', account_name: 'Checking' },
      { id: 'a3', institution_name: 'Chase', account_name: 'My Venmo Balance' },
    ]);
    expect(ids).toEqual(new Set(['a1', 'a3']));
  });

  it('returns an empty set when there is no Venmo account', () => {
    expect(venmoAccountIdsFrom([{ id: 'a1', institution_name: 'Chase', account_name: 'Checking' }])).toEqual(new Set());
  });

  it('returns an empty set for an empty list', () => {
    expect(venmoAccountIdsFrom([])).toEqual(new Set());
  });
});

describe('detectTransactionTypeWithSource', () => {
  it('names the step that decided', () => {
    expect(detectTransactionTypeWithSource(-12.5, ['November interest'], null, 'savings')).toEqual({ type: 'income', source: 'keyword' });
    expect(detectTransactionTypeWithSource(-34.14, ['AMEX RESY CREDIT'], { primary: 'TRANSFER_IN' }, 'credit card')).toEqual({ type: 'return', source: 'keyword' });
    expect(detectTransactionTypeWithSource(500, ['MOBILE PAYMENT - THANK YOU'], null)).toEqual({ type: 'transfer', source: 'keyword' });
    expect(detectTransactionTypeWithSource(60, ['FanDuel Sportsbook'], null)).toEqual({ type: 'expense', source: 'keyword' });
    expect(detectTransactionTypeWithSource(12, ['Chipotle'], { primary: 'FOOD_AND_DRINK' })).toEqual({ type: 'expense', source: 'plaid' });
    expect(detectTransactionTypeWithSource(100, ['Fidelity'], null, 'checking')).toEqual({ type: 'investment', source: 'keyword' });
    expect(detectTransactionTypeWithSource(-2000, ['Acme'], { primary: 'INCOME' }, 'checking')).toEqual({ type: 'income', source: 'plaid' });
    expect(detectTransactionTypeWithSource(-300, ['Acme'], { primary: 'TRANSFER_IN' }, 'checking')).toEqual({ type: 'transfer', source: 'plaid' });
    expect(detectTransactionTypeWithSource(9.99, ['Something'], null)).toEqual({ type: 'expense', source: 'sign' });
  });

  it('agrees with detectTransactionType', () => {
    expect(detectTransactionType(394.21, ['CONED BILL PAYMENT'], null)).toBe(
      detectTransactionTypeWithSource(394.21, ['CONED BILL PAYMENT'], null).type,
    );
  });
});

