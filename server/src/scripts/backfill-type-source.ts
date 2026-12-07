/**
 * Fill in transactions.type_source for rows saved before migration 036.
 *
 * Usage (from server/):
 *   npx tsx --env-file=.env src/scripts/backfill-type-source.ts           # dry run, writes nothing
 *   npx tsx --env-file=.env src/scripts/backfill-type-source.ts --apply
 *
 * Only rows whose type_source is still NULL are touched, so it is safe to run again. A row gets:
 *   payback  when it is a linked payback, or a row a payback added (extra income, a netted expense)
 *   rule     when the user locked it and a merchant rule gives that same type
 *   user     when the user locked it otherwise
 *   pair     when card payment pairing pairs it as a transfer
 *   plaid / keyword / sign  when the detector, with merchant rules, gives the stored type
 * Anything else stays NULL (unknown) and is listed, so it can be looked at.
 */
import { supabase } from '../db/supabase.js';
import { findCardPaymentCounterparts, type PairingRow } from '../services/card-payment-pairing.js';
import type { PlaidPFC } from '../services/categorizer.js';
import { loadMerchantMappings, resolveTransactionType, resolveTransactionTypeWithSource } from '../services/merchant-mappings.js';
import {
  detectTransactionTypeWithSource,
  isCashAccount,
  isCreditCardAccount,
  venmoAccountIdsFrom,
  type TransactionType,
  type TypeSource,
} from '../services/transaction-type.js';

const PAGE_SIZE = 1000;
const UPDATE_CHUNK_SIZE = 200;

interface Row {
  id: string;
  account_id: string | null;
  date: string;
  amount: number;
  merchant_name: string | null;
  original_description: string | null;
  transaction_type: TransactionType;
  type_manually_set: boolean | null;
  is_venmo_settlement: boolean | null;
  settlement_extra_of: string | null;
  plaid_category: PlaidPFC | null;
}

const loadRows = async (): Promise<Row[]> => {
  const rows: Row[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabase
      .from('transactions')
      .select('id, account_id, date, amount, merchant_name, original_description, transaction_type, type_manually_set, is_venmo_settlement, settlement_extra_of, plaid_category')
      .is('type_source', null)
      .order('id')
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw error;
    rows.push(...((data ?? []) as Row[]));
    if (!data || data.length < PAGE_SIZE) return rows;
  }
};

const main = async () => {
  const apply = process.argv.includes('--apply');
  const [rows, mappings, accountsResult] = await Promise.all([
    loadRows(),
    loadMerchantMappings(),
    supabase.from('accounts').select('id, account_type, institution_name, account_name'),
  ]);
  if (accountsResult.error) throw accountsResult.error;
  const accounts = accountsResult.data ?? [];
  const accountById = new Map(accounts.map(a => [a.id, a]));
  const venmoIds = venmoAccountIdsFrom(accounts);

  const texts = (r: Row) => [r.merchant_name ?? '', r.original_description ?? ''];
  const detect = (r: Row) =>
    resolveTransactionTypeWithSource(
      detectTransactionTypeWithSource(
        r.amount,
        texts(r),
        r.plaid_category,
        r.account_id ? accountById.get(r.account_id)?.account_type : undefined,
        r.account_id ? venmoIds.has(r.account_id) : false,
      ),
      mappings.find(r.merchant_name, r.original_description),
      r.amount,
    );

  // Pairing sees each row as detection would type it, so a pair it would form after a sync is found.
  const pairingRows: PairingRow[] = rows
    .filter(r => r.account_id)
    .map(r => {
      const account = accountById.get(r.account_id as string);
      return {
        id: r.id,
        account_id: r.account_id as string,
        amount: r.amount,
        date: r.date,
        transaction_type: r.type_manually_set || r.is_venmo_settlement ? r.transaction_type : detect(r).type,
        type_manually_set: r.type_manually_set,
        is_credit_card: isCreditCardAccount(account?.account_type),
        is_cash_account: isCashAccount(account?.account_type),
        plaid_primary: r.plaid_category?.primary ?? null,
        plaid_detailed: r.plaid_category?.detailed ?? null,
        description: texts(r).filter(Boolean).join(' '),
        account_label: [account?.institution_name, account?.account_name].filter(Boolean).join(' '),
      };
    });
  const paired = new Set(findCardPaymentCounterparts(pairingRows));

  const bySource = new Map<TypeSource, string[]>();
  const unknown: Row[] = [];
  for (const r of rows) {
    let source: TypeSource | null = null;
    if (r.is_venmo_settlement || r.settlement_extra_of) source = 'payback';
    else if (r.type_manually_set) {
      const mapping = mappings.find(r.merchant_name, r.original_description);
      source = mapping?.default_transaction_type &&
        resolveTransactionType(r.transaction_type, mapping, r.amount) === r.transaction_type
        ? 'rule'
        : 'user';
    } else if (r.transaction_type === 'transfer' && paired.has(r.id)) source = 'pair';
    else {
      const detected = detect(r);
      if (detected.type === r.transaction_type) source = detected.source;
    }
    if (source) bySource.set(source, [...(bySource.get(source) ?? []), r.id]);
    else unknown.push(r);
  }

  console.log(`${rows.length} rows without a type source`);
  for (const [source, ids] of bySource) console.log(`  ${source.padEnd(8)} ${ids.length}`);
  console.log(`  unknown  ${unknown.length}`);
  for (const r of unknown.slice(0, 40)) {
    console.log(`    ${r.date} ${String(r.amount).padStart(10)} ${r.transaction_type.padEnd(10)} ${(r.original_description ?? r.merchant_name ?? '').slice(0, 50)}`);
  }
  if (unknown.length > 40) console.log(`    ... ${unknown.length - 40} more`);

  if (!apply) {
    console.log('\nDry run. Re-run with --apply to write.');
    return;
  }
  for (const [source, ids] of bySource) {
    for (let i = 0; i < ids.length; i += UPDATE_CHUNK_SIZE) {
      const { error } = await supabase
        .from('transactions')
        .update({ type_source: source })
        .in('id', ids.slice(i, i + UPDATE_CHUNK_SIZE))
        .is('type_source', null);
      if (error) throw error;
    }
  }
  console.log('\nWritten.');
};

main().catch(error => {
  console.error(error);
  process.exit(1);
});
