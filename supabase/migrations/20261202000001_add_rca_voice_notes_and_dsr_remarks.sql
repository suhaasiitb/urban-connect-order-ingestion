-- ==============================================================================
-- Migration: 20261202000001_add_rca_voice_notes_and_dsr_remarks.sql
-- Purpose:   Support Voice Input & 30-second Voice Notes across BOTH OTP Breach
--            RCA and DSR (RTO_DELIVERED) RCA within Supabase Free Tier limits:
--            1. Add otp_breach_voice_note_path, dsr_remarks, and
--               dsr_voice_note_path columns to public.orders.
--            2. Provision private Storage bucket 'rca-voice-notes' (256 KB max
--               per file) with InitPlan store-scoped RLS policies.
--            3. Update save_otp_breach_rcas() and save_dsr_rcas() RPCs to
--               persist remarks and store-verified voice_note_path values.
--            4. Extend cleanup_old_orders(30) to prune voice-note metadata
--               older than the 30-day retention window.
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. Add Voice Note Path & DSR Remarks Columns to public.orders
-- ------------------------------------------------------------------------------
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS otp_breach_voice_note_path TEXT NULL,
  ADD COLUMN IF NOT EXISTS dsr_remarks TEXT NULL,
  ADD COLUMN IF NOT EXISTS dsr_voice_note_path TEXT NULL;

COMMENT ON COLUMN public.orders.otp_breach_voice_note_path IS
  'Optional Supabase Storage object path (in bucket rca-voice-notes) for a <=30s voice note attached to an OTP+3 Breach RCA; retained for 30 days.';

COMMENT ON COLUMN public.orders.dsr_remarks IS
  'Optional custom remarks submitted alongside DSR (RTO_DELIVERED) RCA; retained for 30 days with the order record.';

COMMENT ON COLUMN public.orders.dsr_voice_note_path IS
  'Optional Supabase Storage object path (in bucket rca-voice-notes) for a <=30s voice note attached to a DSR RCA; retained for 30 days.';

-- ------------------------------------------------------------------------------
-- 2. Private Storage Bucket & Store-Scoped InitPlan RLS Policies
--    Guarded so in-memory PGlite unit tests (without storage schema) also run.
-- ------------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.tables
    WHERE table_schema = 'storage'
      AND table_name = 'buckets'
  ) THEN
    INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
    VALUES (
      'rca-voice-notes',
      'rca-voice-notes',
      false,
      262144, -- 256 KB hard cap (~30s at 24-32 kbps voice encoding)
      ARRAY[
        'audio/mp4',
        'audio/webm',
        'audio/ogg',
        'audio/mpeg',
        'audio/aac',
        'audio/x-m4a',
        'video/mp4'
      ]
    )
    ON CONFLICT (id) DO UPDATE
    SET
      public = EXCLUDED.public,
      file_size_limit = EXCLUDED.file_size_limit,
      allowed_mime_types = EXCLUDED.allowed_mime_types;

    EXECUTE 'DROP POLICY IF EXISTS rca_voice_notes_select ON storage.objects';
    EXECUTE $pol$
      CREATE POLICY rca_voice_notes_select
        ON storage.objects
        FOR SELECT
        TO authenticated
        USING (
          bucket_id = 'rca-voice-notes'
          AND (
            (SELECT public.is_active_admin())
            OR (storage.foldername(name))[1] = ANY (
              ARRAY(
                SELECT s_id::TEXT
                FROM unnest((SELECT public.get_user_assigned_store_ids_array())::UUID[]) AS s_id
              )
            )
          )
        )
    $pol$;

    EXECUTE 'DROP POLICY IF EXISTS rca_voice_notes_insert ON storage.objects';
    EXECUTE $pol$
      CREATE POLICY rca_voice_notes_insert
        ON storage.objects
        FOR INSERT
        TO authenticated
        WITH CHECK (
          bucket_id = 'rca-voice-notes'
          AND (
            (SELECT public.is_active_admin())
            OR (storage.foldername(name))[1] = ANY (
              ARRAY(
                SELECT s_id::TEXT
                FROM unnest((SELECT public.get_user_assigned_store_ids_array())::UUID[]) AS s_id
              )
            )
          )
        )
    $pol$;

    EXECUTE 'DROP POLICY IF EXISTS rca_voice_notes_update ON storage.objects';
    EXECUTE $pol$
      CREATE POLICY rca_voice_notes_update
        ON storage.objects
        FOR UPDATE
        TO authenticated
        USING (
          bucket_id = 'rca-voice-notes'
          AND (
            (SELECT public.is_active_admin())
            OR (storage.foldername(name))[1] = ANY (
              ARRAY(
                SELECT s_id::TEXT
                FROM unnest((SELECT public.get_user_assigned_store_ids_array())::UUID[]) AS s_id
              )
            )
          )
        )
        WITH CHECK (
          bucket_id = 'rca-voice-notes'
          AND (
            (SELECT public.is_active_admin())
            OR (storage.foldername(name))[1] = ANY (
              ARRAY(
                SELECT s_id::TEXT
                FROM unnest((SELECT public.get_user_assigned_store_ids_array())::UUID[]) AS s_id
              )
            )
          )
        )
    $pol$;

    EXECUTE 'DROP POLICY IF EXISTS rca_voice_notes_delete ON storage.objects';
    EXECUTE $pol$
      CREATE POLICY rca_voice_notes_delete
        ON storage.objects
        FOR DELETE
        TO authenticated
        USING (
          bucket_id = 'rca-voice-notes'
          AND (
            (SELECT public.is_active_admin())
            OR (storage.foldername(name))[1] = ANY (
              ARRAY(
                SELECT s_id::TEXT
                FROM unnest((SELECT public.get_user_assigned_store_ids_array())::UUID[]) AS s_id
              )
            )
          )
        )
    $pol$;
  END IF;
END
$$;

-- ------------------------------------------------------------------------------
-- 3. Update save_otp_breach_rcas() to Persist Remarks & Voice Note Path
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.save_otp_breach_rcas(
  p_store_id UUID,
  p_updates JSONB
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_item JSONB;
  v_order_id TEXT;
  v_rca TEXT;
  v_remarks TEXT;
  v_voice_path TEXT;
  v_store_prefix TEXT;
  v_updated INTEGER := 0;
  v_row_count INTEGER := 0;
BEGIN
  IF p_store_id IS NULL THEN
    RAISE EXCEPTION 'p_store_id is required';
  END IF;

  IF NOT public.has_store_access(p_store_id) THEN
    RAISE EXCEPTION 'Access denied for store %', p_store_id;
  END IF;

  IF p_updates IS NULL OR jsonb_typeof(p_updates) <> 'array' THEN
    RETURN 0;
  END IF;

  v_store_prefix := p_store_id::TEXT || '/';

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_updates)
  LOOP
    v_order_id := NULLIF(TRIM(v_item->>'order_id'), '');
    v_rca := NULLIF(TRIM(v_item->>'rca'), '');
    v_remarks := LEFT(NULLIF(TRIM(v_item->>'remarks'), ''), 300);
    v_voice_path := NULLIF(TRIM(v_item->>'voice_note_path'), '');

    IF v_order_id IS NULL THEN
      CONTINUE;
    END IF;

    IF v_voice_path IS NOT NULL AND (
      LEFT(v_voice_path, LENGTH(v_store_prefix)) <> v_store_prefix
      OR POSITION('..' IN v_voice_path) > 0
    ) THEN
      RAISE EXCEPTION 'Invalid voice_note_path for store %', p_store_id;
    END IF;

    UPDATE public.orders
    SET
      otp_breach_rca = CASE
        WHEN v_item ? 'rca' THEN v_rca
        ELSE otp_breach_rca
      END,
      otp_breach_remarks = CASE
        WHEN v_item ? 'remarks' THEN v_remarks
        ELSE otp_breach_remarks
      END,
      otp_breach_voice_note_path = CASE
        WHEN v_item ? 'voice_note_path' THEN v_voice_path
        ELSE otp_breach_voice_note_path
      END,
      otp_breach_rca_updated_at = now(),
      otp_breach_rca_updated_by = auth.uid()
    WHERE store_id = p_store_id
      AND order_id = v_order_id;

    GET DIAGNOSTICS v_row_count = ROW_COUNT;
    v_updated := v_updated + v_row_count;
  END LOOP;

  RETURN v_updated;
END;
$$;

COMMENT ON FUNCTION public.save_otp_breach_rcas(UUID, JSONB) IS
  'Safely updates otp_breach_rca, otp_breach_remarks, and otp_breach_voice_note_path for orders in an authorized store.';

REVOKE ALL ON FUNCTION public.save_otp_breach_rcas(UUID, JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.save_otp_breach_rcas(UUID, JSONB) TO authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 4. Update save_dsr_rcas() to Persist DSR Remarks & Voice Note Path
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.save_dsr_rcas(
  p_store_id UUID,
  p_updates JSONB
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_item JSONB;
  v_order_id TEXT;
  v_rca TEXT;
  v_remarks TEXT;
  v_voice_path TEXT;
  v_store_prefix TEXT;
  v_updated INTEGER := 0;
  v_row_count INTEGER := 0;
BEGIN
  IF p_store_id IS NULL THEN
    RAISE EXCEPTION 'p_store_id is required';
  END IF;

  IF NOT public.has_store_access(p_store_id) THEN
    RAISE EXCEPTION 'Access denied for store %', p_store_id;
  END IF;

  IF p_updates IS NULL OR jsonb_typeof(p_updates) <> 'array' THEN
    RETURN 0;
  END IF;

  v_store_prefix := p_store_id::TEXT || '/';

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_updates)
  LOOP
    v_order_id := NULLIF(TRIM(v_item->>'order_id'), '');
    v_rca := NULLIF(TRIM(v_item->>'rca'), '');
    v_remarks := LEFT(NULLIF(TRIM(v_item->>'remarks'), ''), 300);
    v_voice_path := NULLIF(TRIM(v_item->>'voice_note_path'), '');

    IF v_order_id IS NULL THEN
      CONTINUE;
    END IF;

    IF v_voice_path IS NOT NULL AND (
      LEFT(v_voice_path, LENGTH(v_store_prefix)) <> v_store_prefix
      OR POSITION('..' IN v_voice_path) > 0
    ) THEN
      RAISE EXCEPTION 'Invalid voice_note_path for store %', p_store_id;
    END IF;

    UPDATE public.orders
    SET
      dsr_rca = CASE
        WHEN v_item ? 'rca' THEN v_rca
        ELSE dsr_rca
      END,
      dsr_remarks = CASE
        WHEN v_item ? 'remarks' THEN v_remarks
        ELSE dsr_remarks
      END,
      dsr_voice_note_path = CASE
        WHEN v_item ? 'voice_note_path' THEN v_voice_path
        ELSE dsr_voice_note_path
      END,
      dsr_rca_updated_at = now(),
      dsr_rca_updated_by = auth.uid()
    WHERE store_id = p_store_id
      AND order_id = v_order_id;

    GET DIAGNOSTICS v_row_count = ROW_COUNT;
    v_updated := v_updated + v_row_count;
  END LOOP;

  RETURN v_updated;
END;
$$;

COMMENT ON FUNCTION public.save_dsr_rcas(UUID, JSONB) IS
  'Safely updates dsr_rca, dsr_remarks, and dsr_voice_note_path for RTO_DELIVERED orders in an authorized store.';

REVOKE ALL ON FUNCTION public.save_dsr_rcas(UUID, JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.save_dsr_rcas(UUID, JSONB) TO authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 5. Extend cleanup_old_orders(30) to Prune Expired 30-Day Voice Note Objects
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

  DELETE FROM public.order_revision_history
  WHERE changed_at < NOW() - INTERVAL '7 days';
  GET DIAGNOSTICS v_deleted_revisions = ROW_COUNT;

  DELETE FROM public.orders
  WHERE order_date < v_cutoff_date;
  GET DIAGNOSTICS v_deleted_orders = ROW_COUNT;

  DELETE FROM public.ingestion_batch_rows
  WHERE processed_at < NOW() - INTERVAL '2 days'
     OR action = 'unchanged';
  GET DIAGNOSTICS v_deleted_batch_rows = ROW_COUNT;

  DELETE FROM public.ingestion_batches b
  WHERE (
      (b.max_order_date IS NOT NULL AND b.max_order_date < v_cutoff_date)
      OR (b.status IN ('Failed', 'Duplicate Skipped') AND b.started_at < NOW() - INTERVAL '7 days')
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.order_revision_history r WHERE r.batch_id = b.id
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

COMMIT;
