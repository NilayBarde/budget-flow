-- Migration: a payback can net out what the user owed the payer.
-- Run this in the Supabase SQL editor AFTER 033 and BEFORE deploying the code that calls it: the
-- server passes p_owed_amount and p_owed_category_id to record_split_settlement, which fails until
-- this version of the function exists.
--
-- Natalie owed $150 across the user's splits; the user owed her $40 for things she covered; she sent
-- $110. Her splits close at the full $150, and the $40 is spending she covered for the user, so it
-- is recorded as its own expense row next to the payment (same account and date, category the user
-- chose), tied to the payment by settlement_extra_of. Unlinking already deletes every row tied that
-- way (033), so unlink_venmo_settlement needs no change.

-- 033's version took four arguments; this one adds two, so drop it rather than leave an overload.
DROP FUNCTION IF EXISTS record_split_settlement(UUID, JSONB, NUMERIC, UUID);

-- Same as 033, plus: when p_owed_amount > 0, an expense row for what the user owed the payer.
CREATE OR REPLACE FUNCTION record_split_settlement(
  p_venmo_transaction_id UUID,
  p_settlements JSONB,
  p_extra_income NUMERIC DEFAULT 0,
  p_income_category_id UUID DEFAULT NULL,
  p_owed_amount NUMERIC DEFAULT 0,
  p_owed_category_id UUID DEFAULT NULL
)
RETURNS VOID
LANGUAGE plpgsql
AS $$
DECLARE
  s JSONB;
  v_adjustment NUMERIC;
BEGIN
  IF (p_extra_income > 0 OR p_owed_amount > 0) AND p_venmo_transaction_id IS NULL THEN
    RAISE EXCEPTION 'Only a payment can carry extra income or a netted amount';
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

    IF p_owed_amount > 0 THEN
      INSERT INTO transactions (
        account_id, amount, date, merchant_name, original_description, transaction_type, category_id,
        type_manually_set, needs_review, settlement_extra_of
      )
      SELECT account_id, p_owed_amount, date, merchant_name || ' (you owed them)', original_description,
             'expense', p_owed_category_id, TRUE, FALSE, id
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

