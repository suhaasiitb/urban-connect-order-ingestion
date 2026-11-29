-- ==============================================================================
-- Migration: 20261129000002_add_orders_order_id_index.sql
-- Purpose:   Index public.orders(order_id) so DNR reports lacking Ride Name can
--            quickly resolve rider_name & store_code from ingested orders via order_id.
-- ==============================================================================

BEGIN;

CREATE INDEX IF NOT EXISTS idx_orders_order_id
  ON public.orders (order_id);

COMMIT;
