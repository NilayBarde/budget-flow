/**
 * Dry run: list the transactions that match a merchant rule only through the normalized name
 * fallback, and which of those would get a different category or type than they have now.
 * Read-only, never writes to the database.
 *
 * Usage (from server/):
 *   npx tsx --env-file=.env src/scripts/preview-merchant-normalization.ts
 */
import { supabase } from '../db/supabase.js';
import { loadMerchantMappings, resolveTransactionType } from '../services/merchant-mappings.js';
import type { TransactionType } from '../services/transaction-type.js';

const PAGE_SIZE = 1000;
const SAMPLE_SIZE = 40;

interface Row {
  date: string;
  amount: number;
  merchant_name: string | null;
  original_description: string | null;
  category_id: string | null;
  transaction_type: TransactionType;
  type_manually_set: boolean | null;
}

const loadAllTransactions = async (): Promise<Row[]> => {
  const rows: Row[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabase
      .from('transactions')
      .select('date, amount, merchant_name, original_description, category_id, transaction_type, type_manually_set')
      .order('date', { ascending: false })
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw error;
    rows.push(...(data as Row[]));
    if (data.length < PAGE_SIZE) break;
  }
  return rows;
};

const main = async () => {
  const [rows, mappings, categoriesResult] = await Promise.all([
    loadAllTransactions(),
    loadMerchantMappings(),
    supabase.from('categories').select('id, name'),
  ]);
  if (categoriesResult.error) throw categoriesResult.error;
  const categoryName = new Map((categoriesResult.data || []).map((c) => [c.id, c.name]));
  const cat = (id: string | null) => (id ? categoryName.get(id) || id : '(none)');

  let normalizedOnly = 0;
  let spacingOnlyCount = 0;
  const changes: string[] = [];
  const unchanged: string[] = [];

  for (const row of rows) {
    const names = [row.merchant_name, row.original_description];
    if (mappings.findExact(...names)) continue;
    const rule = mappings.find(...names);
    if (!rule) continue;
    normalizedOnly++;
    // Rules saved from the issuer's padded text differ from the stored description only in spacing
    const collapse = (v: string | null) => (v || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const spacingOnly = names.some((n) => collapse(n) === collapse(rule.original_name));
    if (spacingOnly) spacingOnlyCount++;

    const nextCategory = rule.default_category_id ?? row.category_id;
    // A hand-set type always wins, so the rule could not change it.
    const nextType = row.type_manually_set
      ? row.transaction_type
      : resolveTransactionType(row.transaction_type, rule, row.amount);
    const categoryChanges = nextCategory !== row.category_id;
    const typeChanges = nextType !== row.transaction_type;

    const line =
      `${row.date}  ${row.amount.toFixed(2).padStart(9)}  ${(row.original_description || row.merchant_name || '').padEnd(45)}` +
      `  rule "${rule.original_name}"  category ${cat(row.category_id)} -> ${cat(nextCategory)}` +
      `  type ${row.transaction_type} -> ${nextType}${spacingOnly ? '' : '  [stripped]'}`;
    (categoryChanges || typeChanges ? changes : unchanged).push(line);
  }

  console.log(`Transactions: ${rows.length}`);
  console.log(`Match a rule only through normalization: ${normalizedOnly}`);
  console.log(`  differing from the rule only in spacing: ${spacingOnlyCount}`);
  console.log(`  needing prefix, location or store number stripping: ${normalizedOnly - spacingOnlyCount}`);
  console.log(`  category or type would change (any kind of match): ${changes.length}`);
  const stripped = changes.filter((l) => l.endsWith('[stripped]'));
  console.log(`  would change through stripping (not spacing): ${stripped.length}`);
  console.log('\nWould change through stripping:');
  stripped.forEach((l) => console.log(l));
  console.log(`\nWould change (first ${SAMPLE_SIZE}):`);
  changes.slice(0, SAMPLE_SIZE).forEach((l) => console.log(l));
  console.log(`\nAlready consistent (first ${SAMPLE_SIZE}):`);
  unchanged.slice(0, SAMPLE_SIZE).forEach((l) => console.log(l));
};

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
