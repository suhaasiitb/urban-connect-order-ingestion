-- ==============================================================================
-- Migration: 20261206000002_resolve_dnr_riders_rpc_and_backfill.sql
-- Purpose:   1. Add public.resolve_dnr_riders_by_order_ids(TEXT[]) RPC matching
--               DNR order IDs against public.orders (exact, QC_-prefixed, and
--               substring prefix/suffix variants like QC_<id>_1).
--            2. Backfill unresolved public.store_dnr_records rows via substring
--               order_id match + propagate resolved (site_code, dp_id) names.
-- ==============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.resolve_dnr_riders_by_order_ids(
  p_order_ids TEXT[]
)
RETURNS TABLE (
  input_order_id TEXT,
  matched_order_id TEXT,
  rider_name TEXT,
  store_code TEXT
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF p_order_ids IS NULL OR array_length(p_order_ids, 1) IS NULL THEN
    RETURN;
  END IF;

  RETURN QUERY
  WITH inputs AS (
    SELECT DISTINCT
      TRIM(raw_id) AS raw_order_id,
      REGEXP_REPLACE(TRIM(raw_id), '^QC_', '', 'i') AS core_id
    FROM unnest(p_order_ids) AS raw_id
    WHERE raw_id IS NOT NULL
      AND TRIM(raw_id) <> ''
  ),
  allowed_stores AS (
    SELECT s.id, s.store_code
    FROM public.stores s
    WHERE (SELECT public.is_active_admin())
       OR s.id = ANY ((SELECT public.get_user_assigned_store_ids_array())::UUID[])
  ),
  exact_matches AS (
    SELECT DISTINCT ON (i.raw_order_id)
      i.raw_order_id,
      o.order_id AS matched_oid,
      TRIM(REGEXP_REPLACE(o.rider_name, '\*+', '', 'g')) AS clean_rider,
      a.store_code AS matched_store
    FROM inputs i
    JOIN public.orders o
      ON o.order_id IN (i.raw_order_id, i.core_id, 'QC_' || i.core_id)
    JOIN allowed_stores a
      ON a.id = o.store_id
    WHERE o.rider_name IS NOT NULL
      AND TRIM(REGEXP_REPLACE(o.rider_name, '\*+', '', 'g')) <> ''
      AND TRIM(REGEXP_REPLACE(o.rider_name, '\*+', '', 'g')) <> '-'
    ORDER BY i.raw_order_id, o.order_date DESC
  ),
  remaining_inputs AS (
    SELECT i.raw_order_id, i.core_id
    FROM inputs i
    WHERE LENGTH(i.core_id) >= 10
      AND NOT EXISTS (
        SELECT 1 FROM exact_matches em WHERE em.raw_order_id = i.raw_order_id
      )
  ),
  fuzzy_matches AS (
    SELECT DISTINCT ON (ri.raw_order_id)
      ri.raw_order_id,
      o.order_id AS matched_oid,
      TRIM(REGEXP_REPLACE(o.rider_name, '\*+', '', 'g')) AS clean_rider,
      a.store_code AS matched_store
    FROM remaining_inputs ri
    JOIN public.orders o
      ON o.order_id ILIKE ('%' || ri.core_id || '%')
    JOIN allowed_stores a
      ON a.id = o.store_id
    WHERE o.rider_name IS NOT NULL
      AND TRIM(REGEXP_REPLACE(o.rider_name, '\*+', '', 'g')) <> ''
      AND TRIM(REGEXP_REPLACE(o.rider_name, '\*+', '', 'g')) <> '-'
    ORDER BY ri.raw_order_id, o.order_date DESC
  )
  SELECT em.raw_order_id, em.matched_oid, em.clean_rider, em.matched_store
  FROM exact_matches em
  UNION ALL
  SELECT fm.raw_order_id, fm.matched_oid, fm.clean_rider, fm.matched_store
  FROM fuzzy_matches fm;
END;
$$;

COMMENT ON FUNCTION public.resolve_dnr_riders_by_order_ids(TEXT[]) IS
  'Resolves DNR order IDs (exact, QC_-prefixed, or substring-embedded) to rider names and store codes from authorized stores.';

REVOKE ALL ON FUNCTION public.resolve_dnr_riders_by_order_ids(TEXT[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.resolve_dnr_riders_by_order_ids(TEXT[]) TO authenticated, service_role;

-- Backfill unresolved store_dnr_records using substring order_id matching + dp_id propagation
DO $$
DECLARE
  v_ord_updated INTEGER := 0;
  v_dp_updated INTEGER := 0;
  v_sample_orders TEXT;
BEGIN
  UPDATE public.store_dnr_records d
  SET
    rider_name = matched.clean_rider_name,
    normalized_name = LOWER(REGEXP_REPLACE(matched.clean_rider_name, '\s+', ' ', 'g'))
  FROM (
    SELECT DISTINCT ON (d2.id)
      d2.id AS dnr_id,
      TRIM(REGEXP_REPLACE(o.rider_name, '\*+', '', 'g')) AS clean_rider_name
    FROM public.store_dnr_records d2
    JOIN public.orders o
      ON o.order_id ILIKE ('%' || REGEXP_REPLACE(TRIM(d2.order_id), '^QC_', '', 'i') || '%')
    LEFT JOIN public.stores s
      ON s.id = o.store_id
    WHERE (
        d2.rider_name IS NULL
        OR TRIM(d2.rider_name) = ''
        OR LOWER(TRIM(d2.rider_name)) = 'unassigned rider'
        OR d2.rider_name ~* '^rider\s*\(\s*dp:'
        OR LOWER(COALESCE(d2.normalized_name, '')) LIKE 'dp:%'
      )
      AND LENGTH(REGEXP_REPLACE(TRIM(d2.order_id), '^QC_', '', 'i')) >= 10
      AND o.rider_name IS NOT NULL
      AND TRIM(REGEXP_REPLACE(o.rider_name, '\*+', '', 'g')) <> ''
      AND TRIM(REGEXP_REPLACE(o.rider_name, '\*+', '', 'g')) <> '-'
    ORDER BY
      d2.id,
      (UPPER(TRIM(COALESCE(s.store_code, ''))) = UPPER(TRIM(COALESCE(d2.site_code, '')))) DESC,
      o.order_date DESC
  ) matched
  WHERE d.id = matched.dnr_id;

  GET DIAGNOSTICS v_ord_updated = ROW_COUNT;

  -- Propagate any resolved rider_name to sibling unresolved rows sharing (site_code, dp_id)
  UPDATE public.store_dnr_records d
  SET
    rider_name = known.rider_name,
    normalized_name = known.normalized_name
  FROM (
    SELECT DISTINCT ON (UPPER(TRIM(site_code)), TRIM(dp_id))
      UPPER(TRIM(site_code)) AS site_code,
      TRIM(dp_id) AS dp_id,
      rider_name,
      normalized_name
    FROM public.store_dnr_records
    WHERE dp_id IS NOT NULL
      AND TRIM(dp_id) <> ''
      AND rider_name IS NOT NULL
      AND TRIM(rider_name) <> ''
      AND LOWER(TRIM(rider_name)) <> 'unassigned rider'
      AND rider_name !~* '^rider\s*\(\s*dp:'
      AND LOWER(COALESCE(normalized_name, '')) NOT LIKE 'dp:%'
    ORDER BY UPPER(TRIM(site_code)), TRIM(dp_id), uploaded_at DESC
  ) known
  WHERE UPPER(TRIM(d.site_code)) = known.site_code
    AND TRIM(COALESCE(d.dp_id, '')) = known.dp_id
    AND (
      d.rider_name IS NULL
      OR TRIM(d.rider_name) = ''
      OR LOWER(TRIM(d.rider_name)) = 'unassigned rider'
      OR d.rider_name ~* '^rider\s*\(\s*dp:'
      OR LOWER(COALESCE(d.normalized_name, '')) LIKE 'dp:%'
    );

  GET DIAGNOSTICS v_dp_updated = ROW_COUNT;

  SELECT string_agg(sample_oid, ', ')
  INTO v_sample_orders
  FROM (
    SELECT o.order_id AS sample_oid
    FROM public.orders o
    JOIN public.stores s ON s.id = o.store_id
    WHERE s.store_code = 'TPE2'
    ORDER BY o.order_date DESC
    LIMIT 5
  ) t;

  RAISE NOTICE 'DNR backfill complete: % updated via orders substring, % via dp_id. Sample TPE2 orders: %',
    v_ord_updated, v_dp_updated, COALESCE(v_sample_orders, 'NONE');
END
$$;

COMMIT;
