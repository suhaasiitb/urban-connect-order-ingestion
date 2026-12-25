-- ==============================================================================
-- Migration: 20261225000001_plan_vs_actual_audit_remarks.sql
-- Purpose:   Store rider-level Plan vs Actual Audit remarks for No-Shows,
--            Late Arrivals, and Unplanned Turn-Ups with strict 30-day retention.
-- ==============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS public.plan_vs_actual_audit_remarks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id UUID NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  warehouse_id TEXT NOT NULL,
  audit_date DATE NOT NULL,
  normalized_name TEXT NOT NULL,
  rider_name TEXT NOT NULL,
  category TEXT NOT NULL,
  remark_reason TEXT NOT NULL,
  updated_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_audit_rider_remark UNIQUE (store_id, audit_date, normalized_name, category)
);

CREATE INDEX IF NOT EXISTS idx_audit_remarks_store_date
  ON public.plan_vs_actual_audit_remarks (store_id, audit_date);

CREATE INDEX IF NOT EXISTS idx_audit_remarks_date
  ON public.plan_vs_actual_audit_remarks (audit_date);

ALTER TABLE public.plan_vs_actual_audit_remarks ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.plan_vs_actual_audit_remarks TO authenticated, service_role;

DROP POLICY IF EXISTS "plan_vs_actual_audit_remarks_select" ON public.plan_vs_actual_audit_remarks;
CREATE POLICY "plan_vs_actual_audit_remarks_select"
  ON public.plan_vs_actual_audit_remarks FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM (SELECT public.get_user_assigned_store_ids_array() AS store_ids) auth_stores
      WHERE auth_stores.store_ids IS NULL
         OR store_id = ANY (auth_stores.store_ids)
    )
  );

DROP POLICY IF EXISTS "plan_vs_actual_audit_remarks_insert" ON public.plan_vs_actual_audit_remarks;
CREATE POLICY "plan_vs_actual_audit_remarks_insert"
  ON public.plan_vs_actual_audit_remarks FOR INSERT
  TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM (SELECT public.get_user_assigned_store_ids_array() AS store_ids) auth_stores
      WHERE auth_stores.store_ids IS NULL
         OR store_id = ANY (auth_stores.store_ids)
    )
  );

DROP POLICY IF EXISTS "plan_vs_actual_audit_remarks_update" ON public.plan_vs_actual_audit_remarks;
CREATE POLICY "plan_vs_actual_audit_remarks_update"
  ON public.plan_vs_actual_audit_remarks FOR UPDATE
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM (SELECT public.get_user_assigned_store_ids_array() AS store_ids) auth_stores
      WHERE auth_stores.store_ids IS NULL
         OR store_id = ANY (auth_stores.store_ids)
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM (SELECT public.get_user_assigned_store_ids_array() AS store_ids) auth_stores
      WHERE auth_stores.store_ids IS NULL
         OR store_id = ANY (auth_stores.store_ids)
    )
  );

DROP POLICY IF EXISTS "plan_vs_actual_audit_remarks_delete" ON public.plan_vs_actual_audit_remarks;
CREATE POLICY "plan_vs_actual_audit_remarks_delete"
  ON public.plan_vs_actual_audit_remarks FOR DELETE
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM (SELECT public.get_user_assigned_store_ids_array() AS store_ids) auth_stores
      WHERE auth_stores.store_ids IS NULL
         OR store_id = ANY (auth_stores.store_ids)
    )
  );

-- Extend 30-day cleanup_old_orders(30) to prune plan_vs_actual_audit_remarks older than 30 days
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
  v_deleted_audit_remarks BIGINT := 0;
BEGIN
  IF p_retention_days IS NULL OR p_retention_days < 1 THEN
    RAISE EXCEPTION 'p_retention_days must be >= 1';
  END IF;

  v_cutoff_date := (CURRENT_DATE - p_retention_days);

  -- Best-effort cleanup of >30-day voice note storage objects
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

  -- Prune internal order revision diffs older than 2 days
  DELETE FROM public.order_revision_history
  WHERE changed_at < NOW() - INTERVAL '2 days';
  GET DIAGNOSTICS v_deleted_revisions = ROW_COUNT;

  -- Keep full 30-day operational orders history
  DELETE FROM public.orders
  WHERE order_date < v_cutoff_date;
  GET DIAGNOSTICS v_deleted_orders = ROW_COUNT;

  -- Prune Plan vs Actual Audit remarks older than 30 days
  DELETE FROM public.plan_vs_actual_audit_remarks
  WHERE audit_date < v_cutoff_date;
  GET DIAGNOSTICS v_deleted_audit_remarks = ROW_COUNT;

  -- Prune per-row ingestion trace logs older than 1 day
  DELETE FROM public.ingestion_batch_rows
  WHERE processed_at < NOW() - INTERVAL '1 day'
     OR action = 'unchanged';
  GET DIAGNOSTICS v_deleted_batch_rows = ROW_COUNT;

  -- Prune old ingestion batch headers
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
    'deleted_audit_remarks', v_deleted_audit_remarks,
    'deleted_batch_rows', v_deleted_batch_rows,
    'deleted_batches', v_deleted_batches,
    'deleted_voice_notes', v_deleted_voice_notes
  );
END;
$$;

REVOKE ALL ON FUNCTION public.cleanup_old_orders(INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.cleanup_old_orders(INTEGER) TO service_role;

COMMIT;
