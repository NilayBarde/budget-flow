-- Migration: record why each transaction has its type.
-- Run this in the Supabase SQL editor BEFORE deploying the code that writes it: sync, CSV import,
-- the transaction edit route, card payment pairing and payback linking all set type_source, and
-- their writes fail until the column exists. Then run
--   npx tsx --env-file=.env src/scripts/backfill-type-source.ts           (dry run)
--   npx tsx --env-file=.env src/scripts/backfill-type-source.ts --apply
-- to fill it in for existing rows.
--
-- type_source (NULL = not known, e.g. a row from before this migration or a payback just unlinked):
--   user     the user set the type by hand
--   rule     a merchant rule with a type
--   pair     card payment pairing found the other leg in another account
--   payback  linked to a split as someone paying the user back
--   plaid    Plaid's category
--   keyword  a text pattern (interest, statement credit, card payment, betting site, broker)
--   sign     nothing else applied: money out is an expense, money in a return
--
-- paired_transaction_id is the other leg of a transfer between the user's accounts. Card payment
-- pairing fills it in a later change; it is added now so both columns arrive together.

ALTER TABLE transactions
  ADD COLUMN IF NOT EXISTS type_source TEXT
    CHECK (type_source IN ('user', 'rule', 'pair', 'payback', 'plaid', 'keyword', 'sign')),
  ADD COLUMN IF NOT EXISTS paired_transaction_id UUID REFERENCES transactions(id) ON DELETE SET NULL;

-- Linking a payback (record_split_settlement) and unlinking it (unlink_venmo_settlement, or the
-- server's revert when its settlement rows are gone) flip is_venmo_settlement. Keep type_source in
-- step in the same write: linked means the payback decided the type; unlinked means whatever
-- decided it before the link is no longer known. record_split_settlement also inserts rows tied to
-- the payment by settlement_extra_of (money beyond the bill as income, what the user owed the
-- payer as an expense); the payback decided those too.
CREATE OR REPLACE FUNCTION sync_payback_type_source() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.settlement_extra_of IS NOT NULL THEN
      NEW.type_source := 'payback';
    END IF;
  ELSIF NEW.is_venmo_settlement IS DISTINCT FROM OLD.is_venmo_settlement THEN
    NEW.type_source := CASE WHEN NEW.is_venmo_settlement THEN 'payback' ELSE NULL END;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS transactions_payback_type_source ON transactions;
CREATE TRIGGER transactions_payback_type_source
  BEFORE INSERT OR UPDATE OF is_venmo_settlement ON transactions
  FOR EACH ROW EXECUTE FUNCTION sync_payback_type_source();

-- Rows a payback already inserted before this trigger existed.
UPDATE transactions SET type_source = 'payback'
WHERE settlement_extra_of IS NOT NULL AND type_source IS DISTINCT FROM 'payback';
