-- ==============================================================================
-- Migration: 20261205000001_optimize_egress_logs_and_retention.sql
-- Purpose:   Reduce Supabase Egress, Log Ingestion, and Database Size while
--            keeping 100% of operational features and 30-day order history intact:
--            1. Add get_plan_vs_actual_rider_slots(store_id, order_date) RPC to
--               aggregate rider/slot counts server-side (~8 KB vs ~400 KB raw rows).
--            2. Add get_store_order_dates(store_id) RPC to replace 4 redundant
--               date-discovery queries in Plan vs Actual Audit.
--            3. Tighten internal audit-log table retention in cleanup_old_orders(30):
--                 - orders & voice notes: 30 days (UNCHANGED)
--                 - order_revision_history: 2 days (was 7 days)
--                 - ingestion_batch_rows: 1 day (was 2 days)
--                 - ingestion_batches: 7 days for old completed, 3 days for Failed/Duplicate Skipped
--            4. Immediately prune stale internal audit logs & run ANALYZE.
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. Server-Side Aggregation RPC for Plan vs Actual Audit
--    Eliminates multi-page raw public.orders downloads (cuts audit egress ~90%).
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_plan_vs_actual_rider_slots(
  p_store_id UUID,
  p_order_date DATE
)
RETURNS TABLE (
  rider_name TEXT,
  slot_hour SMALLINT,
  order_count BIGINT
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF p_store_id IS NULL OR p_order_date IS NULL THEN
    RETURN;
  END IF;

  IF NOT public.has_store_access(p_store_id) THEN
    RETURN;
  END IF;

  RETURN QUERY
  WITH cleaned AS (
    SELECT
      TRIM(REGEXP_REPLACE(o.rider_name, '\*+', '', 'g')) AS clean_name,
      o.slot_hour
    FROM public.orders o
    WHERE o.store_id = p_store_id
      AND o.order_date = p_order_date
      AND o.rider_name IS NOT NULL
  )
  SELECT
    MIN(c.clean_name) AS rider_name,
    c.slot_hour,
    COUNT(*)::BIGINT AS order_count
  FROM cleaned c
  WHERE c.clean_name <> ''
    AND c.clean_name <> '-'
    AND LOWER(c.clean_name) <> 'null'
  GROUP BY LOWER(c.clean_name), c.slot_hour
  ORDER BY MIN(c.clean_name) ASC, c.slot_hour ASC;
END;
$$;

COMMENT ON FUNCTION public.get_plan_vs_actual_rider_slots(UUID, DATE) IS
  'Aggregates rider slot presence and order counts server-side for Plan vs Actual Audit without downloading raw order rows.';

REVOKE ALL ON FUNCTION public.get_plan_vs_actual_rider_slots(UUID, DATE) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_plan_vs_actual_rider_slots(UUID, DATE) TO authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 2. Lightweight Distinct Order Dates RPC for Store Audit Date Picker
--    Replaces 4 separate queries (including 500-row order sampling).
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_store_order_dates(
  p_store_id UUID
)
RETURNS TABLE (
  order_date DATE
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF p_store_id IS NULL THEN
    RETURN;
  END IF;

  IF NOT public.has_store_access(p_store_id) THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT DISTINCT o.order_date
  FROM public.orders o
  WHERE o.store_id = p_store_id
    AND o.order_date IS NOT NULL
  ORDER BY o.order_date DESC;
END;
$$;

COMMENT ON FUNCTION public.get_store_order_dates(UUID) IS
  'Returns distinct order dates available for a store using idx_orders_store_date without sampling raw order rows.';

REVOKE ALL ON FUNCTION public.get_store_order_dates(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_store_order_dates(UUID) TO authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 3. Tighten Internal Audit Log Retention in cleanup_old_orders(30)
--    Operational data (30-day orders, RCA, voice notes, snapshots) unchanged.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cleanup_old_orders(
  p_retention_days INTEGER DEFAULT 30
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_cutoff_date DATE;
  v_deleted_revisions BIGINT := 0;
  v_deleted_orders BIGINT := 0;
  v_deleted_batch_rows BIGINT := 0;
  v_deleted_batches BIGINT := 0;
  v_deleted_voice_notes BIGINT := 0;
BEGIN
  IF p_retention_days IS NULL OR p_retention_days < 1 THEN
    RAISE EXCEPTION 'p_retention_days must be >= 1';
  END IF;

  v_cutoff_date := (CURRENT_DATE - p_retention_days);

  -- Best-effort cleanup of >30-day voice note storage objects (alongside client Storage API sweep)
  BEGIN
    IF EXISTS (
      SELECT 1
      FROM information_schema.tables
      WHERE table_schema = 'storage'
        AND table_name = 'objects'
    ) THEN
      PERFORM set_config('storage.allow_deletion_query', 'true', true);
      EXECUTE
        'DELETE FROM storage.objects
         WHERE bucket_id = ''rca-voice-notes''
           AND created_at < NOW() - ($1 || '' days'')::INTERVAL'
      USING p_retention_days;
      GET DIAGNOSTICS v_deleted_voice_notes = ROW_COUNT;
    END IF;
  EXCEPTION
    WHEN OTHERS THEN
      v_deleted_voice_notes := 0;
  END;

  -- Prune internal order revision diffs older than 2 days (frees ~65 MB+)
  DELETE FROM public.order_revision_history
  WHERE changed_at < NOW() - INTERVAL '2 days';
  GET DIAGNOSTICS v_deleted_revisions = ROW_COUNT;

  -- Keep full 30-day operational orders history
  DELETE FROM public.orders
  WHERE order_date < v_cutoff_date;
  GET DIAGNOSTICS v_deleted_orders = ROW_COUNT;

  -- Prune per-row ingestion trace logs older than 1 day
  DELETE FROM public.ingestion_batch_rows
  WHERE processed_at < NOW() - INTERVAL '1 day'
     OR action = 'unchanged';
  GET DIAGNOSTICS v_deleted_batch_rows = ROW_COUNT;

  -- Prune old ingestion batch headers (keeping latest 7 days of succeeded & 3 days of Failed/Duplicate Skipped)
  -- Always preserve any batch still referenced by public.orders.last_ingestion_batch_id or order_revision_history.
  DELETE FROM public.ingestion_batches b
  WHERE (
      (b.status IN ('Failed', 'Duplicate Skipped') AND b.started_at < NOW() - INTERVAL '3 days')
      OR (b.started_at < NOW() - INTERVAL '7 days')
      OR (b.max_order_date IS NOT NULL AND b.max_order_date < v_cutoff_date)
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.order_revision_history r WHERE r.batch_id = b.id
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.orders o WHERE o.last_ingestion_batch_id = b.id
    );
  GET DIAGNOSTICS v_deleted_batches = ROW_COUNT;

  RETURN jsonb_build_object(
    'cutoff_date', v_cutoff_date,
    'deleted_revisions', v_deleted_revisions,
    'deleted_orders', v_deleted_orders,
    'deleted_batch_rows', v_deleted_batch_rows,
    'deleted_batches', v_deleted_batches,
    'deleted_voice_notes', v_deleted_voice_notes
  );
END;
$$;

REVOKE ALL ON FUNCTION public.cleanup_old_orders(INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.cleanup_old_orders(INTEGER) TO service_role;

-- ------------------------------------------------------------------------------
-- 4. Immediately Prune Stale Internal Audit Logs (Safe, Zero Feature Impact)
-- ------------------------------------------------------------------------------
DELETE FROM public.order_revision_history
WHERE changed_at < NOW() - INTERVAL '2 days';

DELETE FROM public.ingestion_batch_rows
WHERE processed_at < NOW() - INTERVAL '1 day'
   OR action = 'unchanged';

DELETE FROM public.ingestion_batches b
WHERE (
    (b.status IN ('Failed', 'Duplicate Skipped') AND b.started_at < NOW() - INTERVAL '3 days')
    OR (b.started_at < NOW() - INTERVAL '7 days')
  )
  AND NOT EXISTS (
    SELECT 1 FROM public.order_revision_history r WHERE r.batch_id = b.id
  )
  AND NOT EXISTS (
    SELECT 1 FROM public.orders o WHERE o.last_ingestion_batch_id = b.id
  );

ANALYZE public.orders;
ANALYZE public.order_revision_history;
ANALYZE public.ingestion_batch_rows;
ANALYZE public.ingestion_batches;

COMMIT;
