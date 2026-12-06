-- ==============================================================================
-- Migration: 20261206000003_add_dnr_financial_columns.sql
-- Purpose:   Store conceded_value, dnr_units, and gross_shipped_amt on
--            public.store_dnr_records so DNR Resolution modal can display full
--            order-level financial and unit metrics.
-- ==============================================================================

BEGIN;

ALTER TABLE public.store_dnr_records
  ADD COLUMN IF NOT EXISTS conceded_value NUMERIC,
  ADD COLUMN IF NOT EXISTS dnr_units INTEGER,
  ADD COLUMN IF NOT EXISTS gross_shipped_amt NUMERIC;

COMMIT;
