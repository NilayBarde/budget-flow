# Venmo/Zelle/Cash App: expenses, returns, and avoiding double-counting (2026-11-29)

> **Status: shipped.** Both phases below are implemented, tested, and type-checked.
> See the "Key Domain Patterns" section of `CLAUDE.md` for the condensed version.

## Context

Venmo transactions were being mislabeled `transfer` because Plaid tags both
directions under `TRANSFER_IN`/`TRANSFER_OUT`, and `transfer` is invisible to
spend totals (`stats.ts`). During planning, review surfaced that **Zelle and
Cash App have the identical problem** and were left out of the initial fix —
extended to all three P2P apps before shipping (see "Scope decisions" below).

The second open question: given incoming P2P money is `return` and outgoing
is `expense`, how does that interact with the `is_my_share` split feature,
which exists for the same use case (group expenses)? Without a rule, a user
could split an expense down to their share *and* get a `return` for the
reimbursement, discounting the same money twice.

## Scope decisions (resolved during review)

1. **Zelle and Cash App get the same treatment as Venmo.** Not Venmo-only —
   consistency was worth the extra pattern entries and test updates.
2. **Build the double-count safety net now** (not deferred to "if it bites"),
   with its own schema column rather than reusing `needs_review` — reusing it
   would let any category edit silently dismiss an un-reviewed duplicate
   warning, since `needs_review` means something unrelated ("categorizer
   wasn't confident") and auto-clears on edit.

## Canonical workflow (decision)

> **Record the full expense, don't split it. Let the P2P repayment land as
> `return`.** Net effect on totals is identical to only ever having paid your
> share, with zero manual steps — the type-detection fix does this
> automatically for every synced Venmo/Zelle/Cash App transaction.

Reserve `is_my_share` splitting for the other case it's actually needed:
**recurring/ongoing shared costs where no separate repayment transaction
exists** (e.g. a roommate who never reimburses a specific charge).

## Phase 1 — Amount-sign default detection (shipped)

`server/src/services/transaction-type.ts`:
- `P2P_PATTERNS` (`/venmo/i`, `/zelle/i`, `/cash\s*app/i`) exempted from
  every transfer check — text patterns, Plaid PFC, and legacy categories
  alike. Falls through to amount-sign: negative → `return`, positive →
  `expense`.
- `isP2PPaymentText()` exported for reuse by Phase 2's wiring.
- Zelle/Cash App were previously in `TRANSFER_PATTERNS` (always `transfer`);
  removed and folded into `P2P_PATTERNS` instead.
- Tests: `transaction-type.test.ts` — parameterized across all three apps
  (incoming/outgoing, with/without conflicting Plaid PFC, case sensitivity,
  spending-category interaction). 91 tests total, all passing.
- Documented in `CLAUDE.md`'s "Key Domain Patterns".

## Phase 2 — Double-count safety net (shipped)

### Matching rule

A new incoming P2P `return` is a **possible duplicate** of an existing split
expense when, for some split expense within 30 days:

- `transaction.is_split = true`, `transaction_type = 'expense'`
- `sum(splits where is_my_share = false)` ("others' share") is within the
  larger of `$0.50` or 2% of the return's amount
- the return's date is on or after the expense's date (ties broken by
  closest amount, then closest date — same rank style as
  `credit-matching.ts`)

### Implementation

1. **Pure matcher**: `server/src/services/split-reimbursement-matching.ts`
   — `findMatchingSplitExpense()`, zero DB dependency, fully unit tested
   (10 tests covering amount tolerance, date direction/window boundary,
   zero-share candidates, and tie-breaking).
2. **DB-aware wrapper**: `server/src/services/reimbursement-flagging.ts`
   — `flagIfDuplicateReimbursement()` queries candidate split expenses in a
   30-day window and writes `possible_duplicate_of` on a match. Kept in its
   own file so the pure matcher doesn't need a Supabase mock to test (3
   tests, mocked Supabase client, same pattern as `merchant-mappings.test.ts`).
3. **Schema**: `migrations/027_flag_possible_duplicate_reimbursements.sql`
   adds `transactions.possible_duplicate_of UUID REFERENCES transactions(id)
   ON DELETE SET NULL` + a partial index, and
   `possible_duplicate_dismissed BOOLEAN NOT NULL DEFAULT false`. Deliberately
   separate from `needs_review` (see "Scope decisions" above). Dismissal is
   `PATCH /transactions/:id { possible_duplicate_of: null,
   possible_duplicate_dismissed: true }` — the existing handler passes
   arbitrary fields through to the Supabase update, no new endpoint needed.
4. **Wired into every transaction-insert path** that can produce a P2P
   `return`: `webhooks.ts` (ongoing sync), `accounts.ts` (manual refresh),
   `plaid.ts` (initial historical sync on linking), and `csv-import.ts`
   (commit step). Each calls `flagIfDuplicateReimbursement` right after
   insert when `transaction_type === 'return' && isP2PPaymentText(texts)`.
5. **Backfill route**: `POST /api/transactions/flag-duplicate-reimbursements`
   in `transactions.ts` — scans existing unflagged P2P returns against all
   split expenses, idempotent (skips returns that already have a flag so a
   user's manual review/clear is never overwritten), returns `{ scanned,
   flagged }`. Chosen over a standalone script to match the existing
   `POST /accounts/recategorize-all` maintenance-endpoint precedent in this
   codebase.
6. **Client**: `Transaction.possible_duplicate_of` added to the type; a
   distinct rose-colored "Possible duplicate" badge (reusing the existing
   `Badge` component, deduped into one JSX const per DRY convention) renders
   in `TransactionRow.tsx` alongside — but visually separate from — the
   amber "Review" badge.

### Follow-ups resolved after self-review

- **Dismissal tracking**: `possible_duplicate_dismissed` (added to migration
  027) distinguishes "never evaluated" from "the user reviewed this and
  confirmed it's not a duplicate." The backfill route and the reverse check
  below both skip dismissed returns, so clearing a false positive sticks —
  re-running the backfill doesn't re-flag it. Client: the "Possible
  duplicate" badge in `TransactionRow.tsx` is now a button that dismisses on
  click (`possible_duplicate_of: null, possible_duplicate_dismissed: true`).
- **Order-dependence**: `findMatchingP2PReturn()` (pure, mirrors
  `findMatchingSplitExpense()`) and `flagExistingReturnForNewSplit()`
  (DB-aware) handle the reverse case — a user splits an expense *after* its
  P2P reimbursement already synced in. Wired into both `POST /:id/splits`
  and `POST /bulk/splits`, right after the split is created, so this is
  caught live instead of only via a manual backfill re-run.

### Known limitations (accepted, not blocking)

- **No automatic type change.** A match only sets `possible_duplicate_of`;
  it never flips the return to `transfer`. False positives (coincidental
  same-amount P2P payment the same week) would otherwise silently hide a
  real reimbursement from totals — flagging for a human glance is safer.
- **Doesn't catch partial reimbursements.** If a $75 "others" split is repaid
  as three separate $25 P2P payments, none individually matches the full
  `othersShare`, so none gets flagged. (Net totals are still correct in this
  case — they just don't trip the warning.)
- **is_my_share split math itself is unchanged** — Phase 2 only adds a
  warning signal on top of it.
- **Each P2P return/split triggers its own DB round-trip**, not batched.
  Fine at this app's single-user scale; would need batching if that ever
  changed.

## Phase 3 — Not built

Explicit linking between a `return` and the expense it repays (so the UI
could show them together and exclude the linked return from totals without
changing its `transaction_type`) was considered but not built. Revisit only
if Phase 2's flagging proves noisy or insufficient in practice.
