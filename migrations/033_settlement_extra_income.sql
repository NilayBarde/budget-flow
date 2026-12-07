-- Migration: money paid beyond the whole purchase becomes its own income transaction.
-- Run this in the Supabase SQL editor AFTER 032 and BEFORE deploying the code that calls it: the
-- server passes the new p_extra_income argument to record_split_settlement, which fails until this
-- version of the function exists.
--
-- Diva sent $71 for a $66.01 ride. $66.01 repays the ride (her split closes at the full bill, the
-- user's share at 0); the other $4.99 repays nothing. Counting it as a return would hide real
-- spending, so it is recorded as a separate income row in the payment's account, dated with it.
-- A separate row means every income total already counts it, with no special case anywhere.

ALTER TABLE transactions
  -- On an extra-income row: the payment it came from. Deleting the payment deletes it.
  ADD COLUMN IF NOT EXISTS settlement_extra_of UUID REFERENCES transactions(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS idx_transactions_settlement_extra_of
  ON transactions(settlement_extra_of)
  WHERE settlement_extra_of IS NOT NULL;

-- 032's version took two arguments; this one adds two, so drop it rather than leave an overload.
DROP FUNCTION IF EXISTS record_split_settlement(UUID, JSONB);

-- Same as 032, plus: when p_extra_income > 0, the extra becomes an income row next to the payment.
-- Only a payment (not cash) can carry extra; the server refuses cash beyond the bill.
CREATE OR REPLACE FUNCTION record_split_settlement(
  p_venmo_transaction_id UUID,
  p_settlements JSONB,
  p_extra_income NUMERIC DEFAULT 0,
  p_income_category_id UUID DEFAULT NULL
)
RETURNS VOID
LANGUAGE plpgsql
AS $$
DECLARE
  s JSONB;
  v_adjustment NUMERIC;
BEGIN
  IF p_extra_income > 0 AND p_venmo_transaction_id IS NULL THEN
    RAISE EXCEPTION 'Only a payment can carry extra income';
  END IF;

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

    IF p_extra_income > 0 THEN
      INSERT INTO transactions (
        account_id, amount, date, merchant_name, original_description, transaction_type, category_id,
        type_manually_set, needs_review, settlement_extra_of
      )
      SELECT account_id, -p_extra_income, date, merchant_name || ' (extra over the bill)', original_description,
             'income', p_income_category_id, TRUE, FALSE, id
        FROM transactions
        WHERE id = p_venmo_transaction_id;
    END IF;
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

-- Same as 032, plus deleting the payment's extra-income row.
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
  DELETE FROM transactions WHERE settlement_extra_of = p_venmo_transaction_id;

  UPDATE transactions
    SET transaction_type = COALESCE(pre_settlement_type, p_reverted_type),
        pre_settlement_type = NULL, is_venmo_settlement = FALSE, needs_review = TRUE
    WHERE id = p_venmo_transaction_id;
END;
$$;
