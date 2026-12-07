import { supabase } from '../db/supabase.js';

// A move between accounts posts on both sides within about a week (same window as automatic
// pairing, see card-payment-pairing.ts).
const WINDOW_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

export class TransferPairError extends Error {}

interface Leg {
  id: string;
  account_id: string | null;
  amount: number;
  date: string;
  pending: boolean | null;
  is_venmo_settlement: boolean | null;
  paired_transaction_id: string | null;
}

const LEG_COLUMNS = 'id, account_id, amount, date, pending, is_venmo_settlement, paired_transaction_id';

const toCents = (amount: number) => Math.round(Math.abs(amount) * 100);
const shiftDate = (date: string, days: number) => new Date(Date.parse(date) + days * DAY_MS).toISOString().slice(0, 10);

const loadLeg = async (id: string): Promise<Leg> => {
  const { data, error } = await supabase.from('transactions').select(LEG_COLUMNS).eq('id', id).maybeSingle();
  if (error) throw error;
  if (!data) throw new TransferPairError('Transaction not found');
  return data as Leg;
};

/**
 * Remove a row's partner link, and the partner's link back to it. Types are left alone: unpairing
 * says the two rows are not one move, not what each of them is.
 */
export const clearPartner = async (id: string, partnerId: string | null): Promise<void> => {
  const { error } = await supabase.from('transactions').update({ paired_transaction_id: null }).eq('id', id);
  if (error) throw error;
  if (!partnerId) return;
  const { error: backError } = await supabase
    .from('transactions')
    .update({ paired_transaction_id: null })
    .eq('id', partnerId)
    .eq('paired_transaction_id', id);
  if (backError) throw backError;
};

// The user decided this row is a transfer between their own accounts.
const TRANSFER_BY_USER = {
  transaction_type: 'transfer',
  type_source: 'user',
  type_manually_set: true,
  category_id: null,
  needs_review: false,
} as const;

export interface PairCandidate {
  id: string;
  date: string;
  amount: number;
  description: string;
  accountName: string | null;
  /** This row's current partner. */
  isPartner: boolean;
  /** Already paired with some other row; picking it moves that link. */
  pairedElsewhere: boolean;
}

/**
 * Rows in other accounts that could be the other side of this one: the same amount going the
 * other way within a week, closest date first. The current partner, if any, is among them.
 */
export const loadPairCandidates = async (id: string): Promise<PairCandidate[]> => {
  const leg = await loadLeg(id);
  const { data, error } = await supabase
    .from('transactions')
    .select('id, date, amount, account_id, merchant_name, merchant_display_name, original_description, pending, is_venmo_settlement, paired_transaction_id, accounts(institution_name, account_name)')
    .eq('amount', -leg.amount)
    .gte('date', shiftDate(leg.date, -WINDOW_DAYS))
    .lte('date', shiftDate(leg.date, WINDOW_DAYS))
    .neq('id', leg.id);
  if (error) throw error;

  type CandidateRow = Leg & {
    merchant_name: string | null;
    merchant_display_name: string | null;
    original_description: string | null;
    accounts: { institution_name: string | null; account_name: string | null } | null;
  };
  return ((data ?? []) as unknown as CandidateRow[])
    .filter(r => r.account_id !== leg.account_id && !r.pending && !r.is_venmo_settlement)
    .sort((a, b) => Math.abs(Date.parse(a.date) - Date.parse(leg.date)) - Math.abs(Date.parse(b.date) - Date.parse(leg.date)))
    .map(r => ({
      id: r.id,
      date: r.date,
      amount: r.amount,
      description: r.merchant_display_name || r.merchant_name || r.original_description || 'Transaction',
      accountName: r.accounts ? [r.accounts.institution_name, r.accounts.account_name].filter(Boolean).join(' ') : null,
      isPartner: r.id === leg.paired_transaction_id,
      pairedElsewhere: Boolean(r.paired_transaction_id && r.paired_transaction_id !== leg.id),
    }));
};

/**
 * The user says these two rows are one move between their accounts: both become transfers they
 * typed, each pointing at the other. Any earlier partner of either row is unlinked.
 */
export const pairTransactions = async (id: string, partnerId: string): Promise<void> => {
  if (id === partnerId) throw new TransferPairError('A transaction cannot be paired with itself');
  const [leg, partner] = await Promise.all([loadLeg(id), loadLeg(partnerId)]);
  if (leg.account_id && leg.account_id === partner.account_id) {
    throw new TransferPairError('Both sides are in the same account');
  }
  if (toCents(leg.amount) !== toCents(partner.amount) || Math.sign(leg.amount) === Math.sign(partner.amount)) {
    throw new TransferPairError('The amounts must match, one going out and one coming in');
  }
  if (leg.is_venmo_settlement || partner.is_venmo_settlement) {
    throw new TransferPairError('A linked payback cannot be paired; unlink it first');
  }

  for (const row of [leg, partner]) {
    const other = row.id === leg.id ? partner.id : leg.id;
    if (row.paired_transaction_id && row.paired_transaction_id !== other) await clearPartner(row.id, row.paired_transaction_id);
  }
  for (const [rowId, other] of [[leg.id, partner.id], [partner.id, leg.id]]) {
    const { error } = await supabase
      .from('transactions')
      .update({ ...TRANSFER_BY_USER, paired_transaction_id: other })
      .eq('id', rowId);
    if (error) throw error;
  }
};

/**
 * The other side is in an account the app does not see (Merrill Lynch): a transfer the user typed,
 * with no partner.
 */
export const markExternalTransfer = async (id: string): Promise<void> => {
  const leg = await loadLeg(id);
  if (leg.is_venmo_settlement) throw new TransferPairError('A linked payback cannot be marked as a transfer; unlink it first');
  if (leg.paired_transaction_id) await clearPartner(leg.id, leg.paired_transaction_id);
  const { error } = await supabase.from('transactions').update({ ...TRANSFER_BY_USER, paired_transaction_id: null }).eq('id', id);
  if (error) throw error;
};

/** Unlink a row from its partner. Both keep their types. */
export const unpairTransaction = async (id: string): Promise<void> => {
  const leg = await loadLeg(id);
  if (!leg.paired_transaction_id) return;
  await clearPartner(leg.id, leg.paired_transaction_id);
};
