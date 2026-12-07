import { supabase } from '../db/supabase.js';
import type { PlaidPFC } from './categorizer.js';
import {
  isCreditCardAccount,
  isVenmoAccount,
  SPENDING_PFC_PRIMARY,
  type TransactionType,
  type TypeSource,
} from './transaction-type.js';

/**
 * Why a transaction's type is worth a second look:
 * - sign: nothing identified it, so the type is only a guess from money in or out
 * - keyword_vs_plaid: a text pattern overrode a Plaid category that says something else
 * - plaid_unsure: Plaid gave income or a transfer at medium confidence
 */
export type TypeReviewReason = 'sign' | 'keyword_vs_plaid' | 'plaid_unsure';

export interface TypeReviewRow {
  id: string;
  date: string;
  amount: number;
  account_id: string | null;
  merchant_name: string | null;
  merchant_display_name: string | null;
  original_description: string | null;
  transaction_type: TransactionType;
  type_source: TypeSource | null;
  type_manually_set: boolean | null;
  is_venmo_settlement: boolean | null;
  pending: boolean | null;
  paired_transaction_id: string | null;
  plaid_category: (PlaidPFC & { confidence_level?: string | null }) | null;
}

interface AccountFacts {
  isVenmo: boolean;
  isCreditCard: boolean;
}

// Plaid's category and the stored type disagree. Investment is a kind of money moving out, so it
// agrees with a Plaid transfer; a card statement credit is a refund Plaid files as a transfer in.
const contradictsPlaid = (row: TypeReviewRow, account: AccountFacts): boolean => {
  const primary = row.plaid_category?.primary;
  if (!primary) return false;
  const type = row.transaction_type;
  if (SPENDING_PFC_PRIMARY.includes(primary)) return type !== 'expense' && type !== 'return';
  if (/^(TRANSFER|LOAN)/.test(primary)) {
    if (type === 'transfer' || type === 'investment') return false;
    return !(type === 'return' && primary === 'TRANSFER_IN' && account.isCreditCard);
  }
  if (primary === 'INCOME') return type !== 'income';
  return false;
};

/**
 * Whether a transaction should be shown for review, and why. Rows the user decided (hand typed,
 * a linked payback), pending charges, Venmo rows (the Paybacks card covers those) and paired
 * transfers are never flagged.
 */
export const typeReviewReason = (row: TypeReviewRow, account: AccountFacts): TypeReviewReason | null => {
  if (row.pending || row.is_venmo_settlement || row.type_manually_set || account.isVenmo) return null;
  if (row.paired_transaction_id) return null;
  if (row.type_source === 'sign') return 'sign';
  if (row.type_source === 'keyword' && contradictsPlaid(row, account)) return 'keyword_vs_plaid';
  if (
    row.type_source === 'plaid' &&
    row.plaid_category?.confidence_level === 'MEDIUM' &&
    (row.transaction_type === 'income' || row.transaction_type === 'transfer')
  ) {
    return 'plaid_unsure';
  }
  return null;
};

export interface TypeReviewItem {
  id: string;
  date: string;
  amount: number;
  description: string;
  accountName: string | null;
  transactionType: TransactionType;
  reason: TypeReviewReason;
  /** Plaid's category, for the keyword_vs_plaid explanation. */
  plaidPrimary: string | null;
}

const PAGE_SIZE = 1000;
// Older rows have been looked at in monthly reviews already; the card is for what is new.
export const DEFAULT_REVIEW_DAYS = 90;

/** Flagged transactions from the last `days` days, newest first. */
export const loadTypeReviewQueue = async (days: number = DEFAULT_REVIEW_DAYS): Promise<TypeReviewItem[]> => {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const { data: accounts, error: accountsError } = await supabase
    .from('accounts')
    .select('id, account_type, institution_name, account_name');
  if (accountsError) throw accountsError;
  const accountById = new Map((accounts ?? []).map(a => [a.id, a]));

  const items: TypeReviewItem[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabase
      .from('transactions')
      .select('id, date, amount, account_id, merchant_name, merchant_display_name, original_description, transaction_type, type_source, type_manually_set, is_venmo_settlement, pending, paired_transaction_id, plaid_category')
      .gte('date', since)
      .in('type_source', ['sign', 'keyword', 'plaid'])
      .order('date', { ascending: false })
      .order('id')
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw error;
    for (const row of (data ?? []) as TypeReviewRow[]) {
      const account = row.account_id ? accountById.get(row.account_id) : undefined;
      const reason = typeReviewReason(row, {
        isVenmo: isVenmoAccount(account?.institution_name, account?.account_name),
        isCreditCard: isCreditCardAccount(account?.account_type),
      });
      if (!reason) continue;
      items.push({
        id: row.id,
        date: row.date,
        amount: row.amount,
        description: row.merchant_display_name || row.merchant_name || row.original_description || 'Transaction',
        accountName: account ? [account.institution_name, account.account_name].filter(Boolean).join(' ') : null,
        transactionType: row.transaction_type,
        reason,
        plaidPrimary: row.plaid_category?.primary ?? null,
      });
    }
    if (!data || data.length < PAGE_SIZE) return items;
  }
};

/**
 * The user looked at the type and it is right: record it as theirs, so it is not flagged again and
 * a later Plaid update does not re-detect it.
 */
export const confirmTransactionType = async (id: string): Promise<boolean> => {
  const { data, error } = await supabase
    .from('transactions')
    .update({ type_manually_set: true, type_source: 'user', needs_review: false })
    .eq('id', id)
    .select('id');
  if (error) throw error;
  return (data ?? []).length > 0;
};
