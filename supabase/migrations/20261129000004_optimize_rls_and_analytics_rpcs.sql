-- ==============================================================================
-- Migration: 20261129000004_optimize_rls_and_analytics_rpcs.sql
-- Purpose:   Eliminate per-row RLS function evaluation and redundant order table
--            scans that saturated Postgres CPU under concurrent Mobile OTP usage:
--            1. Add public.get_user_assigned_store_ids_array() returning UUID[]
--               for single-evaluation PostgreSQL InitPlan RLS policies.
--            2. Rewrite all store-scoped RLS policies to use InitPlan scalar
--               subqueries ((SELECT public.is_active_admin()) OR store_id = ANY
--               ((SELECT public.get_user_assigned_store_ids_array()))) instead
--               of per-row public.has_store_access(store_id) calls.
--            3. Optimize get_s2p_otp_slot_metrics(), get_rider_daily_performance(),
--               and get_store_riders_first_dates() to verify has_store_access()
--               once up front and scan public.orders in a single pass.
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. Optimize Security Helper Functions & Add InitPlan Array Helper
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.is_active_admin()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT (
    EXISTS (
      SELECT 1
      FROM public.portal_users
      WHERE user_id = (SELECT auth.uid())
        AND role = 'admin'
        AND is_active = true
    )
    OR EXISTS (
      SELECT 1
      FROM public.admin_users
      WHERE user_id = (SELECT auth.uid())
        AND is_active = true
    )
  );
$$;

CREATE OR REPLACE FUNCTION public.get_user_assigned_store_ids_array()
RETURNS UUID[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(
    ARRAY(
      SELECT pus.store_id
      FROM public.portal_users pu
      JOIN public.portal_user_stores pus ON pus.user_id = pu.user_id
      WHERE pu.user_id = (SELECT auth.uid())
        AND pu.is_active = true
        AND pu.role IN ('sfm', 'fm')
      UNION
      SELECT su.store_id
      FROM public.store_users su
      WHERE su.user_id = (SELECT auth.uid())
        AND su.is_active = true
    ),
    ARRAY[]::UUID[]
  );
$$;

COMMENT ON FUNCTION public.get_user_assigned_store_ids_array() IS
  'Returns the array of store UUIDs assigned to the current authenticated SFM, FM, or legacy store_user. Designed for PostgreSQL InitPlan single-evaluation in RLS policies.';

REVOKE ALL ON FUNCTION public.get_user_assigned_store_ids_array() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_user_assigned_store_ids_array() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.get_user_assigned_store_ids()
RETURNS SETOF UUID
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT id
  FROM public.stores
  WHERE is_active = true
    AND (SELECT public.is_active_admin())
  UNION
  SELECT pus.store_id
  FROM public.portal_users pu
  JOIN public.portal_user_stores pus ON pus.user_id = pu.user_id
  WHERE pu.user_id = (SELECT auth.uid())
    AND pu.is_active = true
    AND pu.role IN ('sfm', 'fm')
  UNION
  SELECT su.store_id
  FROM public.store_users su
  WHERE su.user_id = (SELECT auth.uid())
    AND su.is_active = true;
$$;

-- ------------------------------------------------------------------------------
-- 2. Rewrite RLS Policies to Use Single-Evaluation PostgreSQL InitPlans
--    Prevents Postgres from invoking has_store_access() / auth.uid() per row.
-- ------------------------------------------------------------------------------

-- A. public.admin_users
DROP POLICY IF EXISTS admin_users_select_own_or_admin ON public.admin_users;
CREATE POLICY admin_users_select_own_or_admin
  ON public.admin_users
  FOR SELECT
  TO authenticated
  USING (user_id = (SELECT auth.uid()) OR (SELECT public.is_active_admin()));

-- B. public.store_users
DROP POLICY IF EXISTS store_users_select_policy ON public.store_users;
CREATE POLICY store_users_select_policy
  ON public.store_users
  FOR SELECT
  TO authenticated
  USING (user_id = (SELECT auth.uid()) OR (SELECT public.is_active_admin()));

DROP POLICY IF EXISTS store_users_modify_policy ON public.store_users;
CREATE POLICY store_users_modify_policy
  ON public.store_users
  FOR ALL
  TO authenticated
  USING ((SELECT public.is_active_admin()))
  WITH CHECK ((SELECT public.is_active_admin()));

-- C. public.portal_users & public.portal_user_stores
DROP POLICY IF EXISTS portal_users_select_own_or_admin ON public.portal_users;
CREATE POLICY portal_users_select_own_or_admin
  ON public.portal_users
  FOR SELECT
  TO authenticated
  USING (user_id = (SELECT auth.uid()) OR (SELECT public.is_active_admin()));

DROP POLICY IF EXISTS portal_user_stores_select_own_or_admin ON public.portal_user_stores;
CREATE POLICY portal_user_stores_select_own_or_admin
  ON public.portal_user_stores
  FOR SELECT
  TO authenticated
  USING (user_id = (SELECT auth.uid()) OR (SELECT public.is_active_admin()));

-- D. public.stores
DROP POLICY IF EXISTS stores_select_admin_or_store_user ON public.stores;
CREATE POLICY stores_select_admin_or_store_user
  ON public.stores
  FOR SELECT
  TO authenticated
  USING (
    (SELECT public.is_active_admin())
    OR id = ANY ((SELECT public.get_user_assigned_store_ids_array())::UUID[])
  );

-- E. public.orders
DROP POLICY IF EXISTS orders_select_admin_or_store_user ON public.orders;
CREATE POLICY orders_select_admin_or_store_user
  ON public.orders
  FOR SELECT
  TO authenticated
  USING (
    (SELECT public.is_active_admin())
    OR store_id = ANY ((SELECT public.get_user_assigned_store_ids_array())::UUID[])
  );

-- F. public.ingestion_batches
DROP POLICY IF EXISTS ingestion_batches_select_admin_or_store_user ON public.ingestion_batches;
CREATE POLICY ingestion_batches_select_admin_or_store_user
  ON public.ingestion_batches
  FOR SELECT
  TO authenticated
  USING (
    (SELECT public.is_active_admin())
    OR store_id = ANY ((SELECT public.get_user_assigned_store_ids_array())::UUID[])
  );

-- G. public.ingestion_batch_rows
DROP POLICY IF EXISTS ingestion_batch_rows_select_admin_or_store_user ON public.ingestion_batch_rows;
CREATE POLICY ingestion_batch_rows_select_admin_or_store_user
  ON public.ingestion_batch_rows
  FOR SELECT
  TO authenticated
  USING (
    (SELECT public.is_active_admin())
    OR store_id = ANY ((SELECT public.get_user_assigned_store_ids_array())::UUID[])
  );

-- H. public.order_revision_history
DROP POLICY IF EXISTS order_revision_history_select_admin_or_store_user ON public.order_revision_history;
CREATE POLICY order_revision_history_select_admin_or_store_user
  ON public.order_revision_history
  FOR SELECT
  TO authenticated
  USING (
    (SELECT public.is_active_admin())
    OR store_id = ANY ((SELECT public.get_user_assigned_store_ids_array())::UUID[])
  );

-- I. public.store_active_riders
DROP POLICY IF EXISTS "store_active_riders_select" ON public.store_active_riders;
CREATE POLICY "store_active_riders_select"
  ON public.store_active_riders FOR SELECT
  TO authenticated
  USING (
    (SELECT public.is_active_admin())
    OR store_id = ANY ((SELECT public.get_user_assigned_store_ids_array())::UUID[])
  );

DROP POLICY IF EXISTS "store_active_riders_insert" ON public.store_active_riders;
CREATE POLICY "store_active_riders_insert"
  ON public.store_active_riders FOR INSERT
  TO authenticated
  WITH CHECK (
    (SELECT public.is_active_admin())
    OR store_id = ANY ((SELECT public.get_user_assigned_store_ids_array())::UUID[])
  );

DROP POLICY IF EXISTS "store_active_riders_update" ON public.store_active_riders;
CREATE POLICY "store_active_riders_update"
  ON public.store_active_riders FOR UPDATE
  TO authenticated
  USING (
    (SELECT public.is_active_admin())
    OR store_id = ANY ((SELECT public.get_user_assigned_store_ids_array())::UUID[])
  )
  WITH CHECK (
    (SELECT public.is_active_admin())
    OR store_id = ANY ((SELECT public.get_user_assigned_store_ids_array())::UUID[])
  );

DROP POLICY IF EXISTS "store_active_riders_delete" ON public.store_active_riders;
CREATE POLICY "store_active_riders_delete"
  ON public.store_active_riders FOR DELETE
  TO authenticated
  USING (
    (SELECT public.is_active_admin())
    OR store_id = ANY ((SELECT public.get_user_assigned_store_ids_array())::UUID[])
  );

-- J. public.store_rider_roster_uploads
DROP POLICY IF EXISTS "store_rider_roster_uploads_select" ON public.store_rider_roster_uploads;
CREATE POLICY "store_rider_roster_uploads_select"
  ON public.store_rider_roster_uploads FOR SELECT
  TO authenticated
  USING (
    (SELECT public.is_active_admin())
    OR store_id = ANY ((SELECT public.get_user_assigned_store_ids_array())::UUID[])
  );

DROP POLICY IF EXISTS "store_rider_roster_uploads_insert" ON public.store_rider_roster_uploads;
CREATE POLICY "store_rider_roster_uploads_insert"
  ON public.store_rider_roster_uploads FOR INSERT
  TO authenticated
  WITH CHECK (
    (SELECT public.is_active_admin())
    OR store_id = ANY ((SELECT public.get_user_assigned_store_ids_array())::UUID[])
  );

DROP POLICY IF EXISTS "store_rider_roster_uploads_update" ON public.store_rider_roster_uploads;
CREATE POLICY "store_rider_roster_uploads_update"
  ON public.store_rider_roster_uploads FOR UPDATE
  TO authenticated
  USING (
    (SELECT public.is_active_admin())
    OR store_id = ANY ((SELECT public.get_user_assigned_store_ids_array())::UUID[])
  )
  WITH CHECK (
    (SELECT public.is_active_admin())
    OR store_id = ANY ((SELECT public.get_user_assigned_store_ids_array())::UUID[])
  );

DROP POLICY IF EXISTS "store_rider_roster_uploads_delete" ON public.store_rider_roster_uploads;
CREATE POLICY "store_rider_roster_uploads_delete"
  ON public.store_rider_roster_uploads FOR DELETE
  TO authenticated
  USING (
    (SELECT public.is_active_admin())
    OR store_id = ANY ((SELECT public.get_user_assigned_store_ids_array())::UUID[])
  );

-- K. public.store_rider_shifts
DROP POLICY IF EXISTS "store_rider_shifts_select" ON public.store_rider_shifts;
CREATE POLICY "store_rider_shifts_select"
  ON public.store_rider_shifts FOR SELECT
  TO authenticated
  USING (
    (SELECT public.is_active_admin())
    OR store_id = ANY ((SELECT public.get_user_assigned_store_ids_array())::UUID[])
  );

DROP POLICY IF EXISTS "store_rider_shifts_insert" ON public.store_rider_shifts;
CREATE POLICY "store_rider_shifts_insert"
  ON public.store_rider_shifts FOR INSERT
  TO authenticated
  WITH CHECK (
    (SELECT public.is_active_admin())
    OR store_id = ANY ((SELECT public.get_user_assigned_store_ids_array())::UUID[])
  );

DROP POLICY IF EXISTS "store_rider_shifts_update" ON public.store_rider_shifts;
CREATE POLICY "store_rider_shifts_update"
  ON public.store_rider_shifts FOR UPDATE
  TO authenticated
  USING (
    (SELECT public.is_active_admin())
    OR store_id = ANY ((SELECT public.get_user_assigned_store_ids_array())::UUID[])
  )
  WITH CHECK (
    (SELECT public.is_active_admin())
    OR store_id = ANY ((SELECT public.get_user_assigned_store_ids_array())::UUID[])
  );

DROP POLICY IF EXISTS "store_rider_shifts_delete" ON public.store_rider_shifts;
CREATE POLICY "store_rider_shifts_delete"
  ON public.store_rider_shifts FOR DELETE
  TO authenticated
  USING (
    (SELECT public.is_active_admin())
    OR store_id = ANY ((SELECT public.get_user_assigned_store_ids_array())::UUID[])
  );

-- ------------------------------------------------------------------------------
-- 3. Optimize Analytics RPCs: Check has_store_access() ONCE & Single-Pass Scan
-- ------------------------------------------------------------------------------

-- A. get_s2p_otp_slot_metrics: Single scan of public.orders + one-time auth guard
CREATE OR REPLACE FUNCTION public.get_s2p_otp_slot_metrics(
  p_store_id UUID,
  p_start_date DATE,
  p_end_date DATE
)
RETURNS TABLE (
  order_date DATE,
  slot_hour SMALLINT,
  orders_count BIGINT,
  riders_count BIGINT,
  s2p_sum NUMERIC,
  s2p_count BIGINT,
  otp_achieved_count BIGINT,
  otp_breached_count BIGINT,
  completed_orders_count BIGINT,
  dsr_eligible_orders_count BIGINT,
  day_distinct_riders BIGINT,
  period_distinct_riders BIGINT
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_tz TEXT;
  v_store_today DATE;
BEGIN
  IF NOT public.has_store_access(p_store_id) THEN
    RETURN;
  END IF;

  SELECT COALESCE(s.timezone, 'Asia/Kolkata')
  INTO v_tz
  FROM public.stores s
  WHERE s.id = p_store_id
  LIMIT 1;

  v_store_today := (NOW() AT TIME ZONE COALESCE(v_tz, 'Asia/Kolkata'))::DATE;

  RETURN QUERY
  WITH filtered_orders AS MATERIALIZED (
    SELECT
      o.order_date,
      o.slot_hour,
      o.order_id,
      o.rider_number,
      o.s2p_minutes,
      o.otp_plus_3_performance,
      UPPER(TRIM(o.status)) AS norm_status
    FROM public.orders o
    WHERE o.store_id = p_store_id
      AND o.order_date >= p_start_date
      AND o.order_date <= p_end_date
  ),
  slot_agg AS (
    SELECT
      fo.order_date,
      fo.slot_hour,
      COUNT(fo.order_id)::BIGINT AS orders_count,
      COUNT(DISTINCT fo.rider_number)::BIGINT AS riders_count,
      COALESCE(SUM(fo.s2p_minutes), 0)::NUMERIC AS s2p_sum,
      COUNT(fo.s2p_minutes)::BIGINT AS s2p_count,
      COUNT(*) FILTER (WHERE fo.otp_plus_3_performance = 'OTP Achieved')::BIGINT AS otp_achieved_count,
      COUNT(*) FILTER (WHERE fo.otp_plus_3_performance = 'OTP Breached')::BIGINT AS otp_breached_count,
      COUNT(*) FILTER (WHERE fo.norm_status = 'COMPLETED')::BIGINT AS completed_orders_count,
      COUNT(*) FILTER (
        WHERE (
          fo.order_date = v_store_today
          AND fo.norm_status IN ('COMPLETED', 'RTO_DELIVERED')
        ) OR (
          fo.order_date < v_store_today
          AND COALESCE(fo.norm_status, '') <> 'CANCELLED'
        )
      )::BIGINT AS dsr_eligible_orders_count
    FROM filtered_orders fo
    GROUP BY fo.order_date, fo.slot_hour
  ),
  day_riders AS (
    SELECT
      fo.order_date,
      COUNT(DISTINCT fo.rider_number)::BIGINT AS day_distinct_riders
    FROM filtered_orders fo
    GROUP BY fo.order_date
  ),
  period_riders AS (
    SELECT
      COUNT(DISTINCT fo.rider_number)::BIGINT AS period_distinct_riders
    FROM filtered_orders fo
  )
  SELECT
    s.order_date,
    s.slot_hour,
    s.orders_count,
    s.riders_count,
    s.s2p_sum,
    s.s2p_count,
    s.otp_achieved_count,
    s.otp_breached_count,
    s.completed_orders_count,
    s.dsr_eligible_orders_count,
    COALESCE(d.day_distinct_riders, 0)::BIGINT AS day_distinct_riders,
    COALESCE(p.period_distinct_riders, 0)::BIGINT AS period_distinct_riders
  FROM slot_agg s
  JOIN day_riders d ON d.order_date = s.order_date
  CROSS JOIN period_riders p
  ORDER BY s.order_date DESC, s.slot_hour ASC;
END;
$$;

REVOKE ALL ON FUNCTION public.get_s2p_otp_slot_metrics(UUID, DATE, DATE) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_s2p_otp_slot_metrics(UUID, DATE, DATE) TO authenticated, service_role;

-- B. get_rider_daily_performance: One-time auth guard + single regex clean per row
CREATE OR REPLACE FUNCTION public.get_rider_daily_performance(
  p_store_id UUID,
  p_start_date DATE,
  p_end_date DATE
)
RETURNS TABLE (
  rider_name TEXT,
  order_date DATE,
  hours BIGINT,
  orders BIGINT,
  distance_meters BIGINT,
  otp_breached_count BIGINT,
  bto_count BIGINT
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT public.has_store_access(p_store_id) THEN
    RETURN;
  END IF;

  RETURN QUERY
  WITH cleaned AS (
    SELECT
      TRIM(REGEXP_REPLACE(o.rider_name, '\*+', '', 'g')) AS clean_name,
      o.order_date,
      o.slot_hour,
      o.order_id,
      COALESCE(o.distance_meters, o.lm_distance, 0) AS dist_m,
      o.otp_plus_3_performance,
      UPPER(TRIM(o.status)) AS norm_status
    FROM public.orders o
    WHERE o.store_id = p_store_id
      AND o.order_date >= p_start_date
      AND o.order_date <= p_end_date
      AND o.rider_name IS NOT NULL
  )
  SELECT
    MIN(c.clean_name) AS rider_name,
    c.order_date,
    COUNT(DISTINCT c.slot_hour)::BIGINT AS hours,
    COUNT(c.order_id)::BIGINT AS orders,
    COALESCE(SUM(c.dist_m), 0)::BIGINT AS distance_meters,
    COUNT(*) FILTER (WHERE c.otp_plus_3_performance = 'OTP Breached')::BIGINT AS otp_breached_count,
    COUNT(*) FILTER (WHERE c.norm_status = 'RTO_DELIVERED')::BIGINT AS bto_count
  FROM cleaned c
  WHERE c.clean_name <> ''
    AND c.clean_name <> '-'
  GROUP BY LOWER(c.clean_name), c.order_date
  ORDER BY MIN(c.clean_name) ASC, c.order_date ASC;
END;
$$;

REVOKE ALL ON FUNCTION public.get_rider_daily_performance(UUID, DATE, DATE) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_rider_daily_performance(UUID, DATE, DATE) TO authenticated, service_role;

-- C. get_store_riders_first_dates: One-time auth guard + single regex clean per row
CREATE OR REPLACE FUNCTION public.get_store_riders_first_dates(p_store_id UUID)
RETURNS TABLE (
  rider_name TEXT,
  first_active_date DATE,
  last_active_date DATE,
  total_active_days BIGINT,
  total_orders BIGINT
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT public.has_store_access(p_store_id) THEN
    RETURN;
  END IF;

  RETURN QUERY
  WITH cleaned AS (
    SELECT
      TRIM(REGEXP_REPLACE(r.rider_name, '\*+', '', 'g')) AS clean_name,
      r.order_date,
      r.order_id
    FROM public.orders r
    WHERE r.store_id = p_store_id
      AND r.rider_name IS NOT NULL
  )
  SELECT
    MIN(c.clean_name) AS rider_name,
    MIN(c.order_date)::DATE AS first_active_date,
    MAX(c.order_date)::DATE AS last_active_date,
    COUNT(DISTINCT c.order_date)::BIGINT AS total_active_days,
    COUNT(c.order_id)::BIGINT AS total_orders
  FROM cleaned c
  WHERE c.clean_name <> ''
  GROUP BY LOWER(c.clean_name);
END;
$$;

REVOKE ALL ON FUNCTION public.get_store_riders_first_dates(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_store_riders_first_dates(UUID) TO authenticated, service_role;

-- Refresh planner statistics on authorization lookup tables
ANALYZE public.portal_users;
ANALYZE public.portal_user_stores;
ANALYZE public.admin_users;
ANALYZE public.store_users;
ANALYZE public.stores;

COMMIT;
