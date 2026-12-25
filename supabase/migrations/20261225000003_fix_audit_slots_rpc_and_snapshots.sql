-- ==============================================================================
-- Migration: 20261225000003_fix_audit_slots_rpc_and_snapshots.sql
-- Purpose:   1. Normalize internal whitespace in get_plan_vs_actual_rider_slots
--               to match frontend canonical rider name matching.
--            2. Clear recent (<30d) v1 audit snapshots that may have been
--               truncated by PostgREST's 1,000-row cap on unpaginated RPC calls.
-- ==============================================================================

BEGIN;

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
      TRIM(REGEXP_REPLACE(REGEXP_REPLACE(o.rider_name, '\*+', '', 'g'), '\s+', ' ', 'g')) AS clean_name,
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
  ORDER BY LOWER(c.clean_name) ASC, c.slot_hour ASC;
END;
$$;

REVOKE ALL ON FUNCTION public.get_plan_vs_actual_rider_slots(UUID, DATE) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_plan_vs_actual_rider_slots(UUID, DATE) TO authenticated, service_role;

-- Clear v1 snapshots within the 30-day order retention window so they regenerate
-- with full RPC pagination while preserving >30-day archived snapshots.
DELETE FROM public.plan_vs_actual_audit_snapshots
WHERE audit_date >= (CURRENT_DATE - 30)
  AND snapshot_version < 2;

COMMIT;
