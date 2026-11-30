/**
 * Backfill: fix Venmo transactions stuck as `transfer` by the bug in transaction-type.ts, where a
 * linked Venmo account's own TRANSFER_IN/TRANSFER_OUT PFC forced every transaction to `transfer`
 * whether or not it ever settled a split (see the `isVenmo` fix). Never touches a manually-typed
 * row or a matched settlement.
 *
 * Dry run by default, writes nothing. Pass --apply to save the changes.
 *
 * Usage (from server/):
 *   npx tsx --env-file=.env src/scripts/backfill-venmo-types.ts            # preview
 *   npx tsx --env-file=.env src/scripts/backfill-venmo-types.ts --apply    # save
 */
import { findMistypedVenmoTransactions, applyVenmoTypeFixes } from '../services/venmo-type-backfill.js';

const main = async () => {
  const apply = process.argv.includes('--apply');
  const fixes = await findMistypedVenmoTransactions();

  console.log(`== Venmo transactions wrongly typed 'transfer': ${apply ? 'fixed' : 'would fix'} ${fixes.length} ==`);

  const byTransition = new Map<string, number>();
  for (const fix of fixes) {
    const key = `transfer -> ${fix.next_type}`;
    byTransition.set(key, (byTransition.get(key) || 0) + 1);
  }
  for (const [key, count] of [...byTransition].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${String(count).padStart(4)}  ${key}`);
  }
  for (const fix of [...fixes].sort((a, b) => b.date.localeCompare(a.date))) {
    console.log(
      `${fix.date}  transfer -> ${fix.next_type.padEnd(8)} ${fix.amount.toFixed(2).padStart(10)}  ${fix.merchant_name || '(no name)'}`,
    );
  }
  console.log('');

  if (apply) {
    await applyVenmoTypeFixes(fixes);
    console.log(`Fixed ${fixes.length} transaction(s). Each is flagged needs_review (no category yet, since a transfer never has one) — recategorize them via the usual review flow.`);
  } else {
    console.log('Dry run only. Re-run with --apply to save.');
  }
};

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
