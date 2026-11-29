-- ==============================================================================
-- Migration: Add OTP+3 Breach custom remarks column alongside RCA on public.orders
-- Stores optional free-text remarks per breached order alongside otp_breach_rca.
-- ==============================================================================

BEGIN;

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS otp_breach_remarks TEXT NULL;

COMMENT ON COLUMN public.orders.otp_breach_remarks IS
  'Optional custom remarks submitted alongside OTP+3 Breach RCA; retained for 30 days with the order record.';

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

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_updates)
  LOOP
    v_order_id := NULLIF(TRIM(v_item->>'order_id'), '');
    v_rca := NULLIF(TRIM(v_item->>'rca'), '');
    v_remarks := NULLIF(TRIM(v_item->>'remarks'), '');

    IF v_order_id IS NULL THEN
      CONTINUE;
    END IF;

    UPDATE public.orders
    SET
      otp_breach_rca = v_rca,
      otp_breach_remarks = CASE
        WHEN v_item ? 'remarks' THEN v_remarks
        ELSE otp_breach_remarks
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
  'Safely updates otp_breach_rca and optional otp_breach_remarks for one or more orders in a store after verifying store access.';

REVOKE ALL ON FUNCTION public.save_otp_breach_rcas(UUID, JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.save_otp_breach_rcas(UUID, JSONB) TO authenticated, service_role;

COMMIT;
