-- Migration: split repayments are recorded by hand only (Venmo links and cash), and a repayment can
-- correct a split's amount.
-- Run this in the Supabase SQL editor BEFORE deploying the code that reads and writes it. The link,
-- unlink and cash endpoints call the functions below, and the review list filters on
-- venmo_settlement_dismissed, so deploying first would make them fail until this runs.
--
-- Shares are not always even, so what someone actually sends is the true size of their share.
-- Linking a payment sets that person's split to what they paid, and the user's own share on the
-- same purchase absorbs the difference, so the purchase total never changes. Each settlement row
-- records the difference it applied so unlinking can put both splits back exactly.

-- A cash repayment has no Venmo transaction. The (split, Venmo transaction) unique constraint from
-- 031 still holds for Venmo rows; NULLs never collide, so one split can take several cash rows.
ALTER TABLE transaction_split_settlements
  ALTER COLUMN venmo_transaction_id DROP NOT NULL;

ALTER TABLE transaction_split_settlements
  -- What this link added to the other person's split (negative when they paid less than the split
  -- said). The user's own share moved by the opposite amount.
  ADD COLUMN IF NOT EXISTS amount_adjustment NUMERIC(12, 2) NOT NULL DEFAULT 0,
  -- The user's own split that absorbed amount_adjustment. NULL when the adjustment was 0.
  ADD COLUMN IF NOT EXISTS my_share_split_id UUID REFERENCES transaction_splits(id) ON DELETE SET NULL;

-- An incoming payment the user said is not a repayment for any split (a real refund, or a share
-- of a bill they track without splitting). It stops appearing in the review list.
-- (Named for Venmo, like is_venmo_settlement, though a Zelle into a bank account works the same.)
ALTER TABLE transactions
  ADD COLUMN IF NOT EXISTS venmo_settlement_dismissed BOOLEAN NOT NULL DEFAULT FALSE,
  -- The payment's type before it was linked, so unlinking restores exactly that instead of
  -- guessing. NULL for links made before this migration; those fall back to re-detection.
  ADD COLUMN IF NOT EXISTS pre_settlement_type TEXT;

-- Adds `delta` to a split's size whatever sign the split is stored with.
CREATE OR REPLACE FUNCTION grow_split_amount(p_amount NUMERIC, p_delta NUMERIC)
RETURNS NUMERIC
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE WHEN p_amount < 0 THEN p_amount - p_delta ELSE p_amount + p_delta END;
$$;

-- Records one repayment against the splits it repays, in one transaction: a Venmo payment when
-- p_venmo_transaction_id is set, cash when it is NULL. The server validates and plans it (see
-- venmo-settlement-plan.ts); this only applies it, so a failure part way can never leave a split
-- resized without its settlement row, or the reverse.
--
-- p_settlements: [{ "split_id", "amount", "amount_adjustment", "my_share_split_id" }]
CREATE OR REPLACE FUNCTION record_split_settlement(p_venmo_transaction_id UUID, p_settlements JSONB)
RETURNS VOID
LANGUAGE plpgsql
AS $$
DECLARE
  s JSONB;
  v_adjustment NUMERIC;
BEGIN
  IF p_venmo_transaction_id IS NOT NULL THEN
    -- Lock the payment so two concurrent links cannot both pass this check.
    PERFORM 1 FROM transactions
      WHERE id = p_venmo_transaction_id AND is_venmo_settlement = FALSE
      FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Venmo transaction % is missing or already settles a split', p_venmo_transaction_id;
    END IF;

    UPDATE transactions
      SET pre_settlement_type = transaction_type,
          transaction_type = 'transfer', is_venmo_settlement = TRUE, category_id = NULL, needs_review = FALSE
      WHERE id = p_venmo_transaction_id;
  END IF;

  FOR s IN SELECT * FROM jsonb_array_elements(p_settlements) LOOP
    -- Lock the split so two repayments recorded at once cannot both see it as unsettled.
    PERFORM 1 FROM transaction_splits WHERE id = (s->>'split_id')::UUID FOR UPDATE;
    v_adjustment := (s->>'amount_adjustment')::NUMERIC;
    IF v_adjustment <> 0 THEN
      UPDATE transaction_splits
        SET amount = grow_split_amount(amount, v_adjustment)
        WHERE id = (s->>'split_id')::UUID;
      UPDATE transaction_splits
        SET amount = grow_split_amount(amount, -v_adjustment)
        WHERE id = (s->>'my_share_split_id')::UUID;
    END IF;

    INSERT INTO transaction_split_settlements (split_id, venmo_transaction_id, amount, amount_adjustment, my_share_split_id)
      VALUES (
        (s->>'split_id')::UUID,
        p_venmo_transaction_id,
        (s->>'amount')::NUMERIC,
        v_adjustment,
        NULLIF(s->>'my_share_split_id', '')::UUID
      );
  END LOOP;
END;
$$;

-- Reverses a Venmo link in one transaction: puts every split it resized back, deletes its
-- settlement rows, and gives the payment back the type it had before (or, for a link made before
-- this migration, the type the server re-detected for it).
CREATE OR REPLACE FUNCTION unlink_venmo_settlement(p_venmo_transaction_id UUID, p_reverted_type TEXT)
RETURNS VOID
LANGUAGE plpgsql
AS $$
DECLARE
  r RECORD;
BEGIN
  PERFORM 1 FROM transactions
    WHERE id = p_venmo_transaction_id AND is_venmo_settlement = TRUE
    FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Venmo transaction % is missing or not a settlement', p_venmo_transaction_id;
  END IF;

  FOR r IN
    SELECT split_id, amount_adjustment, my_share_split_id
      FROM transaction_split_settlements
      WHERE venmo_transaction_id = p_venmo_transaction_id AND amount_adjustment <> 0
  LOOP
    UPDATE transaction_splits SET amount = grow_split_amount(amount, -r.amount_adjustment) WHERE id = r.split_id;
    UPDATE transaction_splits SET amount = grow_split_amount(amount, r.amount_adjustment) WHERE id = r.my_share_split_id;
  END LOOP;

  DELETE FROM transaction_split_settlements WHERE venmo_transaction_id = p_venmo_transaction_id;

  UPDATE transactions
    SET transaction_type = COALESCE(pre_settlement_type, p_reverted_type),
        pre_settlement_type = NULL, is_venmo_settlement = FALSE, needs_review = TRUE
    WHERE id = p_venmo_transaction_id;
END;
$$;

-- Removes one cash repayment and puts back any split it resized, in one transaction.
CREATE OR REPLACE FUNCTION remove_cash_settlement(p_settlement_id UUID)
RETURNS VOID
LANGUAGE plpgsql
AS $$
DECLARE
  r RECORD;
BEGIN
  SELECT split_id, amount_adjustment, my_share_split_id INTO r
    FROM transaction_split_settlements
    WHERE id = p_settlement_id AND venmo_transaction_id IS NULL
    FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Cash settlement % not found', p_settlement_id;
  END IF;

  IF r.amount_adjustment <> 0 THEN
    UPDATE transaction_splits SET amount = grow_split_amount(amount, -r.amount_adjustment) WHERE id = r.split_id;
    UPDATE transaction_splits SET amount = grow_split_amount(amount, r.amount_adjustment) WHERE id = r.my_share_split_id;
  END IF;

  DELETE FROM transaction_split_settlements WHERE id = p_settlement_id;
END;
$$;
