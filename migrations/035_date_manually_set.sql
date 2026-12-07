-- Migration: keep a date the user moved by hand when Plaid later modifies the transaction.
-- Run this in the Supabase SQL editor BEFORE deploying the code that reads it: the sync selects
-- date_manually_set and the edit route writes it, and both fail until the column exists.
--
-- A sync update used to write Plaid's date back over every modified transaction, so a charge the
-- user had moved to another month (say, a second rent payment counted in the next month) jumped back.

ALTER TABLE transactions ADD COLUMN IF NOT EXISTS date_manually_set BOOLEAN NOT NULL DEFAULT FALSE;
