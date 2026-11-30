-- Lets the app flag a P2P return (Venmo/Zelle/Cash App) that looks like it reimburses
-- an expense that was already netted down via an is_my_share split, so the two can't
-- silently double-discount the same spend.
--
-- Deliberately a separate column from `needs_review`: that flag means "the categorizer
-- wasn't confident" and is auto-cleared on any category edit, which would silently
-- dismiss a duplicate-reimbursement warning the user never actually saw as such.
ALTER TABLE transactions
ADD COLUMN IF NOT EXISTS possible_duplicate_of UUID REFERENCES transactions(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_transactions_possible_duplicate_of
  ON transactions(possible_duplicate_of)
  WHERE possible_duplicate_of IS NOT NULL;
