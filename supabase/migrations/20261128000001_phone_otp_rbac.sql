-- ==============================================================================
-- Migration: 20261128000001_phone_otp_rbac.sql
-- Purpose:   Additive, backward-compatible Mobile OTP RBAC (Admin, SFM, FM):
--            1. Create public.portal_users (phone E.164 +91, role: admin|sfm|fm)
--               and public.portal_user_stores (multi-store for SFM, 1-store for FM).
--            2. Enforce FM single-store constraint via PostgreSQL triggers.
--            3. Update is_active_admin(), has_store_access(), user_has_store_access(),
--               get_user_assigned_store_id(), get_user_assigned_store_ids(), and
--               ingest_order_batch() to support BOTH new portal_users AND legacy
--               admin_users/store_users (zero disruption to live email users).
--            4. Add check_phone_login_allowed() RPC for pre-OTP allowlist gate
--               and sync_portal_user_access() RPC for atomic admin provisioning.
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. Helper: Normalize Indian 10-digit phone numbers to E.164 (+91XXXXXXXXXX)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.normalize_indian_phone(p_raw TEXT)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_digits TEXT;
BEGIN
  IF p_raw IS NULL THEN
    RETURN NULL;
  END IF;

  v_digits := regexp_replace(trim(p_raw), '[^0-9]', '', 'g');

  IF length(v_digits) = 10 THEN
    RETURN '+91' || v_digits;
  ELSIF length(v_digits) = 11 AND left(v_digits, 1) = '0' THEN
    RETURN '+91' || substr(v_digits, 2);
  ELSIF length(v_digits) = 12 AND left(v_digits, 2) = '91' THEN
    RETURN '+' || v_digits;
  END IF;

  RETURN NULL;
END;
$$;

COMMENT ON FUNCTION public.normalize_indian_phone(TEXT) IS
  'Normalizes 10-digit Indian mobile numbers (with optional 0 or +91 prefix) into E.164 format (+91XXXXXXXXXX).';

REVOKE ALL ON FUNCTION public.normalize_indian_phone(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.normalize_indian_phone(TEXT) TO anon, authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 2. Table: public.portal_users
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.portal_users (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  phone TEXT NOT NULL UNIQUE CHECK (phone ~ '^\+91[0-9]{10}$'),
  full_name TEXT,
  role TEXT NOT NULL CHECK (role IN ('admin', 'sfm', 'fm')),
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.portal_users IS
  'Phone-authenticated portal users with role-based access control: admin (all stores), sfm (multi-store), fm (single store).';

CREATE INDEX IF NOT EXISTS idx_portal_users_role_active ON public.portal_users(role, is_active);

DROP TRIGGER IF EXISTS trg_portal_users_updated_at ON public.portal_users;
CREATE TRIGGER trg_portal_users_updated_at
  BEFORE UPDATE ON public.portal_users
  FOR EACH ROW
  EXECUTE FUNCTION public.set_updated_at();

-- ------------------------------------------------------------------------------
-- 3. Table: public.portal_user_stores
--    Maps SFM users to 1..N stores and FM users to strictly 1 store.
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.portal_user_stores (
  user_id UUID NOT NULL REFERENCES public.portal_users(user_id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, store_id)
);

COMMENT ON TABLE public.portal_user_stores IS
  'Store assignments for SFM (multiple stores) and FM (strictly single store) portal users.';

CREATE INDEX IF NOT EXISTS idx_portal_user_stores_store_id ON public.portal_user_stores(store_id);

-- Enforce FM single-store constraint at the database layer
CREATE OR REPLACE FUNCTION public.enforce_portal_user_store_limits()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_role TEXT;
  v_other_store_count INTEGER;
BEGIN
  SELECT role INTO v_role
  FROM public.portal_users
  WHERE user_id = NEW.user_id;

  IF v_role = 'fm' THEN
    SELECT COUNT(*) INTO v_other_store_count
    FROM public.portal_user_stores
    WHERE user_id = NEW.user_id
      AND store_id <> NEW.store_id;

    IF v_other_store_count >= 1 THEN
      RAISE EXCEPTION 'FM users can only be tagged to a single store.'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_portal_user_stores_limit ON public.portal_user_stores;
CREATE TRIGGER trg_portal_user_stores_limit
  BEFORE INSERT OR UPDATE ON public.portal_user_stores
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_portal_user_store_limits();

CREATE OR REPLACE FUNCTION public.enforce_portal_user_role_store_limits()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_store_count INTEGER;
BEGIN
  IF NEW.role = 'fm' THEN
    SELECT COUNT(*) INTO v_store_count
    FROM public.portal_user_stores
    WHERE user_id = NEW.user_id;

    IF v_store_count > 1 THEN
      RAISE EXCEPTION 'Cannot assign FM role while user is tagged to % stores. FM users can only be tagged to a single store.', v_store_count
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_portal_users_role_store_limit ON public.portal_users;
CREATE TRIGGER trg_portal_users_role_store_limit
  AFTER UPDATE OF role ON public.portal_users
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_portal_user_role_store_limits();

-- ------------------------------------------------------------------------------
-- 4. RLS & Least-Privilege Grants on portal_users and portal_user_stores
-- ------------------------------------------------------------------------------
ALTER TABLE public.portal_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.portal_user_stores ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.portal_users, public.portal_user_stores FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.portal_users, public.portal_user_stores TO authenticated;
GRANT ALL PRIVILEGES ON TABLE public.portal_users, public.portal_user_stores TO service_role;

-- ------------------------------------------------------------------------------
-- 5. Updated Security Helpers (Backward-Compatible with Legacy Email Tables)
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
      WHERE user_id = auth.uid()
        AND role = 'admin'
        AND is_active = true
    )
    OR EXISTS (
      SELECT 1
      FROM public.admin_users
      WHERE user_id = auth.uid()
        AND is_active = true
    )
  );
$$;

COMMENT ON FUNCTION public.is_active_admin() IS
  'Returns true if the current authenticated user is an active Admin in portal_users or legacy admin_users.';

CREATE OR REPLACE FUNCTION public.user_has_store_access(
  p_user_id UUID,
  p_store_id UUID
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT (
    p_user_id IS NOT NULL
    AND p_store_id IS NOT NULL
    AND (
      EXISTS (
        SELECT 1
        FROM public.portal_users
        WHERE user_id = p_user_id
          AND role = 'admin'
          AND is_active = true
      )
      OR EXISTS (
        SELECT 1
        FROM public.admin_users
        WHERE user_id = p_user_id
          AND is_active = true
      )
      OR EXISTS (
        SELECT 1
        FROM public.portal_users pu
        JOIN public.portal_user_stores pus ON pus.user_id = pu.user_id
        WHERE pu.user_id = p_user_id
          AND pu.is_active = true
          AND pu.role IN ('sfm', 'fm')
          AND pus.store_id = p_store_id
      )
      OR EXISTS (
        SELECT 1
        FROM public.store_users
        WHERE user_id = p_user_id
          AND store_id = p_store_id
          AND is_active = true
      )
    )
  );
$$;

COMMENT ON FUNCTION public.user_has_store_access(UUID, UUID) IS
  'Returns true if p_user_id is an active Admin (all stores), active SFM/FM tagged to p_store_id, or legacy active store_user for p_store_id.';

CREATE OR REPLACE FUNCTION public.has_store_access(p_store_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT public.user_has_store_access(auth.uid(), p_store_id);
$$;

COMMENT ON FUNCTION public.has_store_access(UUID) IS
  'Returns true if the current authenticated user is an active Admin, active SFM/FM assigned to p_store_id, or legacy store_user.';

CREATE OR REPLACE FUNCTION public.get_user_assigned_store_id()
RETURNS UUID
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(
    (
      SELECT pus.store_id
      FROM public.portal_users pu
      JOIN public.portal_user_stores pus ON pus.user_id = pu.user_id
      WHERE pu.user_id = auth.uid()
        AND pu.is_active = true
        AND pu.role IN ('sfm', 'fm')
      ORDER BY pus.created_at ASC
      LIMIT 1
    ),
    (
      SELECT store_id
      FROM public.store_users
      WHERE user_id = auth.uid()
        AND is_active = true
      LIMIT 1
    )
  );
$$;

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
    AND public.is_active_admin()
  UNION
  SELECT pus.store_id
  FROM public.portal_users pu
  JOIN public.portal_user_stores pus ON pus.user_id = pu.user_id
  WHERE pu.user_id = auth.uid()
    AND pu.is_active = true
    AND pu.role IN ('sfm', 'fm')
  UNION
  SELECT su.store_id
  FROM public.store_users su
  WHERE su.user_id = auth.uid()
    AND su.is_active = true;
$$;

REVOKE ALL ON FUNCTION public.is_active_admin() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.is_active_admin() TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.user_has_store_access(UUID, UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.user_has_store_access(UUID, UUID) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.has_store_access(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.has_store_access(UUID) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.get_user_assigned_store_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_user_assigned_store_id() TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.get_user_assigned_store_ids() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_user_assigned_store_ids() TO authenticated, service_role;

-- RLS Policies on portal_users & portal_user_stores (created after is_active_admin is updated)
DROP POLICY IF EXISTS portal_users_select_own_or_admin ON public.portal_users;
CREATE POLICY portal_users_select_own_or_admin
  ON public.portal_users
  FOR SELECT
  TO authenticated
  USING (user_id = auth.uid() OR public.is_active_admin());

DROP POLICY IF EXISTS portal_user_stores_select_own_or_admin ON public.portal_user_stores;
CREATE POLICY portal_user_stores_select_own_or_admin
  ON public.portal_user_stores
  FOR SELECT
  TO authenticated
  USING (user_id = auth.uid() OR public.is_active_admin());

-- ------------------------------------------------------------------------------
-- 6. Pre-OTP Allowlist Gate RPC: public.check_phone_login_allowed(p_phone TEXT)
--    Callable by anon before signInWithOtp so unregistered/inactive phones never
--    trigger Twilio Verify SMS charges. Never returns PII (no name/role/stores).
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.check_phone_login_allowed(p_phone TEXT)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_norm_phone TEXT;
  v_user RECORD;
  v_active_store_count INTEGER := 0;
BEGIN
  v_norm_phone := public.normalize_indian_phone(p_phone);
  IF v_norm_phone IS NULL THEN
    RETURN jsonb_build_object(
      'allowed', false,
      'code', 'INVALID_PHONE',
      'message', 'Please enter a valid 10-digit Indian mobile number.'
    );
  END IF;

  SELECT user_id, role, is_active
  INTO v_user
  FROM public.portal_users
  WHERE phone = v_norm_phone
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'allowed', false,
      'code', 'NOT_REGISTERED',
      'message', 'This mobile number is not registered. Please contact your Admin for access.'
    );
  END IF;

  IF NOT COALESCE(v_user.is_active, false) THEN
    RETURN jsonb_build_object(
      'allowed', false,
      'code', 'INACTIVE',
      'message', 'Your account has been deactivated. Please contact your Admin.'
    );
  END IF;

  IF v_user.role IN ('sfm', 'fm') THEN
    SELECT COUNT(*) INTO v_active_store_count
    FROM public.portal_user_stores pus
    JOIN public.stores s ON s.id = pus.store_id AND s.is_active = true
    WHERE pus.user_id = v_user.user_id;

    IF v_active_store_count = 0 THEN
      RETURN jsonb_build_object(
        'allowed', false,
        'code', 'NO_STORE_ASSIGNED',
        'message', 'No active store is assigned to this account. Please contact your Admin.'
      );
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'allowed', true,
    'code', 'ALLOWED',
    'phone', v_norm_phone
  );
END;
$$;

COMMENT ON FUNCTION public.check_phone_login_allowed(TEXT) IS
  'Pre-OTP allowlist check preventing unauthorized or inactive phone numbers from triggering Twilio OTP SMS.';

REVOKE ALL ON FUNCTION public.check_phone_login_allowed(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.check_phone_login_allowed(TEXT) TO anon, authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 7. Service-Role Atomic Access Sync Helper for manage-portal-users Edge Function
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.sync_portal_user_access(
  p_user_id UUID,
  p_phone TEXT,
  p_full_name TEXT,
  p_role TEXT,
  p_store_ids UUID[],
  p_is_active BOOLEAN DEFAULT true,
  p_actor_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_norm_phone TEXT;
  v_role TEXT;
  v_valid_store_ids UUID[];
  v_store_count INTEGER := 0;
BEGIN
  v_norm_phone := public.normalize_indian_phone(p_phone);
  IF v_norm_phone IS NULL THEN
    RAISE EXCEPTION 'Invalid Indian mobile number format. Must be 10 digits (+91).'
      USING ERRCODE = '22023';
  END IF;

  v_role := LOWER(TRIM(COALESCE(p_role, '')));
  IF v_role NOT IN ('admin', 'sfm', 'fm') THEN
    RAISE EXCEPTION 'Invalid role "%". Allowed roles: admin, sfm, fm.', p_role
      USING ERRCODE = '22023';
  END IF;

  -- Deduplicate and keep only active stores
  SELECT COALESCE(array_agg(DISTINCT s.id), ARRAY[]::UUID[])
  INTO v_valid_store_ids
  FROM public.stores s
  WHERE s.is_active = true
    AND s.id = ANY(COALESCE(p_store_ids, ARRAY[]::UUID[]));

  v_store_count := COALESCE(array_length(v_valid_store_ids, 1), 0);

  IF v_role = 'fm' AND v_store_count <> 1 THEN
    RAISE EXCEPTION 'FM role requires exactly 1 active store assignment.'
      USING ERRCODE = '23514';
  END IF;

  IF v_role = 'sfm' AND v_store_count < 1 THEN
    RAISE EXCEPTION 'SFM role requires at least 1 active store assignment.'
      USING ERRCODE = '23514';
  END IF;

  -- Clear prior store assignments first so role transitions (e.g. SFM -> FM) succeed atomically
  DELETE FROM public.portal_user_stores WHERE user_id = p_user_id;

  INSERT INTO public.portal_users (
    user_id,
    phone,
    full_name,
    role,
    is_active,
    created_by
  ) VALUES (
    p_user_id,
    v_norm_phone,
    NULLIF(TRIM(COALESCE(p_full_name, '')), ''),
    v_role,
    COALESCE(p_is_active, true),
    p_actor_id
  )
  ON CONFLICT (user_id) DO UPDATE
  SET phone = EXCLUDED.phone,
      full_name = EXCLUDED.full_name,
      role = EXCLUDED.role,
      is_active = EXCLUDED.is_active,
      updated_at = now();

  IF v_role IN ('sfm', 'fm') THEN
    INSERT INTO public.portal_user_stores (user_id, store_id)
    SELECT p_user_id, unnest(v_valid_store_ids)
    ON CONFLICT (user_id, store_id) DO NOTHING;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'user_id', p_user_id,
    'phone', v_norm_phone,
    'role', v_role,
    'is_active', COALESCE(p_is_active, true),
    'store_ids', CASE WHEN v_role = 'admin' THEN to_jsonb(ARRAY[]::UUID[]) ELSE to_jsonb(v_valid_store_ids) END
  );
END;
$$;

REVOKE ALL ON FUNCTION public.sync_portal_user_access(UUID, TEXT, TEXT, TEXT, UUID[], BOOLEAN, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_portal_user_access(UUID, TEXT, TEXT, TEXT, UUID[], BOOLEAN, UUID) TO service_role;

-- ------------------------------------------------------------------------------
-- 8. Update ingest_order_batch authorization check to use user_has_store_access()
--    (Preserves all 20261118000001 storage optimizations + supports Admin/SFM/FM)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.ingest_order_batch(
  p_store_id UUID,
  p_uploaded_by UUID,
  p_original_filename TEXT,
  p_file_checksum_sha256 TEXT,
  p_records JSONB,
  p_force_reprocess BOOLEAN DEFAULT false,
  p_processing_metadata JSONB DEFAULT '{}'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET statement_timeout = '120s'
AS $$
DECLARE
  v_store RECORD;
  v_prior_batch RECORD;
  v_batch_id UUID;
  v_total_rows INTEGER;
  v_inserted_count INTEGER := 0;
  v_updated_count INTEGER := 0;
  v_unchanged_count INTEGER := 0;
  v_min_date DATE := NULL;
  v_max_date DATE := NULL;
  v_rec JSONB;
  v_norm JSONB;
  v_derived JSONB;
  v_row_num INTEGER;
  v_row_hash TEXT;
  v_order_id TEXT;
  v_order_date DATE;
  v_existing public.orders%ROWTYPE;
  v_previous_source JSONB;
  v_changed_fields JSONB;
  v_key TEXT;
BEGIN
  -- 1. Verify Admin, SFM/FM (assigned store), or legacy store user authorization
  IF NOT public.user_has_store_access(p_uploaded_by, p_store_id) THEN
    RAISE EXCEPTION 'Unauthorized: user % is not authorized to ingest orders for store %.', p_uploaded_by, p_store_id
      USING ERRCODE = '42501';
  END IF;

  -- 2. Verify active store exists
  SELECT * INTO v_store
  FROM public.stores
  WHERE id = p_store_id AND is_active = true;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invalid or inactive store_id: %', p_store_id
      USING ERRCODE = '22023';
  END IF;

  -- 3. Validate payload structure
  IF p_records IS NULL OR jsonb_typeof(p_records) <> 'array' OR jsonb_array_length(p_records) = 0 THEN
    RAISE EXCEPTION 'p_records must be a non-empty JSONB array.'
      USING ERRCODE = '22023';
  END IF;

  v_total_rows := jsonb_array_length(p_records);

  -- 4. Serialize concurrent uploads for the same store + file checksum
  PERFORM pg_advisory_xact_lock(hashtext(p_store_id::text || ':' || p_file_checksum_sha256));

  -- 5. File-level idempotency check
  SELECT id, started_at, completed_at, min_order_date, max_order_date,
         total_rows, inserted_count, updated_count, unchanged_count
  INTO v_prior_batch
  FROM public.ingestion_batches
  WHERE store_id = p_store_id
    AND file_checksum_sha256 = p_file_checksum_sha256
    AND status = 'Succeeded'
  ORDER BY completed_at DESC NULLS LAST, started_at DESC
  LIMIT 1;

  IF FOUND AND NOT COALESCE(p_force_reprocess, false) THEN
    INSERT INTO public.ingestion_batches (
      store_id,
      original_filename,
      file_checksum_sha256,
      uploaded_by,
      status,
      min_order_date,
      max_order_date,
      total_rows,
      inserted_count,
      updated_count,
      unchanged_count,
      rejected_count,
      failed_count,
      prior_batch_id,
      processing_metadata,
      started_at,
      completed_at
    ) VALUES (
      p_store_id,
      p_original_filename,
      p_file_checksum_sha256,
      p_uploaded_by,
      'Duplicate Skipped',
      v_prior_batch.min_order_date,
      v_prior_batch.max_order_date,
      v_total_rows,
      0,
      0,
      v_total_rows,
      0,
      0,
      v_prior_batch.id,
      p_processing_metadata || jsonb_build_object('duplicate_of_batch_id', v_prior_batch.id),
      now(),
      now()
    )
    RETURNING id INTO v_batch_id;

    RETURN jsonb_build_object(
      'batch_id', v_batch_id,
      'prior_batch_id', v_prior_batch.id,
      'already_processed', true,
      'status', 'Duplicate Skipped',
      'store_id', p_store_id,
      'store_code', v_store.store_code,
      'min_order_date', v_prior_batch.min_order_date,
      'max_order_date', v_prior_batch.max_order_date,
      'total_rows', v_total_rows,
      'inserted_count', 0,
      'updated_count', 0,
      'unchanged_count', v_total_rows,
      'rejected_count', 0,
      'failed_count', 0
    );
  END IF;

  -- 6. Create the active ingestion batch record in 'Processing' state
  INSERT INTO public.ingestion_batches (
    store_id,
    original_filename,
    file_checksum_sha256,
    uploaded_by,
    status,
    total_rows,
    prior_batch_id,
    processing_metadata,
    started_at
  ) VALUES (
    p_store_id,
    p_original_filename,
    p_file_checksum_sha256,
    p_uploaded_by,
    'Processing',
    v_total_rows,
    v_prior_batch.id,
    p_processing_metadata,
    now()
  )
  RETURNING id INTO v_batch_id;

  -- 7. Process each normalized + transformed record atomically
  FOR v_rec IN SELECT * FROM jsonb_array_elements(p_records)
  LOOP
    v_row_num := (v_rec->>'source_row_number')::INTEGER;
    v_row_hash := v_rec->>'source_row_hash';
    v_norm := v_rec->'normalized_source';
    v_derived := v_rec->'derived_fields';

    v_order_id := v_norm->>'order_id';
    v_order_date := (v_derived->>'order_date')::DATE;

    IF v_min_date IS NULL OR v_order_date < v_min_date THEN
      v_min_date := v_order_date;
    END IF;
    IF v_max_date IS NULL OR v_order_date > v_max_date THEN
      v_max_date := v_order_date;
    END IF;

    SELECT * INTO v_existing
    FROM public.orders
    WHERE store_id = p_store_id
      AND order_id = v_order_id;

    IF NOT FOUND THEN
      INSERT INTO public.orders (
        store_id,
        rider_number,
        arrived_pickup_at,
        lm_distance,
        resting_point_name,
        total_eta,
        completed_at,
        resting_point_id,
        source_store_name,
        pickup_at,
        order_eta_status,
        staged_at,
        pickup_eta,
        arrive_at_pickup_eta,
        status_text,
        order_created_at,
        status,
        rider_name,
        order_id,
        external_store_id,
        total_time,
        arrive_at_delivery_eta,
        arrived_delivery_at,
        tracking_url,
        customer_id,
        rto_at,
        fm_distance,
        assigned_at,
        delivery_eta,
        source_batch_id,
        order_type,
        store_code,
        slot_hour,
        order_date,
        staging_to_pickup_minutes,
        s2p_minutes,
        distance_meters,
        actual_arrival_minutes,
        arrival_eta_minutes,
        otp_performance,
        otp_plus_3_performance,
        source_row_hash,
        raw_source_snapshot,
        last_ingestion_batch_id,
        created_at,
        updated_at
      ) VALUES (
        p_store_id,
        v_norm->>'rider_number',
        (v_norm->>'arrived_pickup_at')::TIMESTAMPTZ,
        (v_norm->>'lm_distance')::INTEGER,
        v_norm->>'resting_point_name',
        (v_norm->>'total_eta')::NUMERIC(10,2),
        (v_norm->>'completed_at')::TIMESTAMPTZ,
        v_norm->>'resting_point_id',
        v_norm->>'source_store_name',
        (v_norm->>'pickup_at')::TIMESTAMPTZ,
        v_norm->>'order_eta_status',
        (v_norm->>'staged_at')::TIMESTAMPTZ,
        (v_norm->>'pickup_eta')::NUMERIC(10,2),
        (v_norm->>'arrive_at_pickup_eta')::TIMESTAMPTZ,
        v_norm->>'status_text',
        (v_norm->>'order_created_at')::TIMESTAMPTZ,
        v_norm->>'status',
        v_norm->>'rider_name',
        v_order_id,
        v_norm->>'external_store_id',
        (v_norm->>'total_time')::NUMERIC(10,2),
        (v_norm->>'arrive_at_delivery_eta')::TIMESTAMPTZ,
        (v_norm->>'arrived_delivery_at')::TIMESTAMPTZ,
        v_norm->>'tracking_url',
        v_norm->>'customer_id',
        (v_norm->>'rto_at')::TIMESTAMPTZ,
        (v_norm->>'fm_distance')::NUMERIC(10,2),
        (v_norm->>'assigned_at')::TIME,
        (v_norm->>'delivery_eta')::NUMERIC(10,2),
        v_norm->>'source_batch_id',
        v_derived->>'order_type',
        v_derived->>'store_code',
        (v_derived->>'slot_hour')::SMALLINT,
        v_order_date,
        (v_derived->>'staging_to_pickup_minutes')::NUMERIC(10,4),
        (v_derived->>'s2p_minutes')::NUMERIC(10,4),
        (v_derived->>'distance_meters')::INTEGER,
        (v_derived->>'actual_arrival_minutes')::NUMERIC(10,4),
        (v_derived->>'arrival_eta_minutes')::NUMERIC(10,4),
        v_derived->>'otp_performance',
        v_derived->>'otp_plus_3_performance',
        v_row_hash,
        '{}'::jsonb,
        v_batch_id,
        now(),
        now()
      );

      INSERT INTO public.ingestion_batch_rows (
        batch_id,
        source_row_number,
        store_id,
        order_id,
        action,
        row_hash,
        validation_errors,
        source_snapshot
      ) VALUES (
        v_batch_id,
        v_row_num,
        p_store_id,
        v_order_id,
        'inserted',
        v_row_hash,
        '[]'::jsonb,
        '{}'::jsonb
      );

      v_inserted_count := v_inserted_count + 1;

    ELSIF v_existing.source_row_hash = v_row_hash THEN
      v_unchanged_count := v_unchanged_count + 1;

    ELSE
      v_previous_source := jsonb_build_object(
        'rider_number', v_existing.rider_number,
        'arrived_pickup_at', v_existing.arrived_pickup_at,
        'lm_distance', v_existing.lm_distance,
        'resting_point_name', v_existing.resting_point_name,
        'total_eta', v_existing.total_eta,
        'completed_at', v_existing.completed_at,
        'resting_point_id', v_existing.resting_point_id,
        'source_store_name', v_existing.source_store_name,
        'pickup_at', v_existing.pickup_at,
        'order_eta_status', v_existing.order_eta_status,
        'staged_at', v_existing.staged_at,
        'pickup_eta', v_existing.pickup_eta,
        'arrive_at_pickup_eta', v_existing.arrive_at_pickup_eta,
        'status_text', v_existing.status_text,
        'order_created_at', v_existing.order_created_at,
        'status', v_existing.status,
        'rider_name', v_existing.rider_name,
        'order_id', v_existing.order_id,
        'external_store_id', v_existing.external_store_id,
        'total_time', v_existing.total_time,
        'arrive_at_delivery_eta', v_existing.arrive_at_delivery_eta,
        'arrived_delivery_at', v_existing.arrived_delivery_at,
        'tracking_url', v_existing.tracking_url,
        'customer_id', v_existing.customer_id,
        'rto_at', v_existing.rto_at,
        'fm_distance', v_existing.fm_distance,
        'assigned_at', v_existing.assigned_at,
        'delivery_eta', v_existing.delivery_eta,
        'source_batch_id', v_existing.source_batch_id
      );

      v_changed_fields := '{}'::jsonb;
      FOR v_key IN SELECT jsonb_object_keys(v_norm)
      LOOP
        IF (v_previous_source->v_key) IS DISTINCT FROM (v_norm->v_key) THEN
          v_changed_fields := v_changed_fields || jsonb_build_object(
            v_key,
            jsonb_build_object(
              'before', v_previous_source->v_key,
              'after', v_norm->v_key
            )
          );
        END IF;
      END LOOP;

      UPDATE public.orders
      SET
        rider_number = v_norm->>'rider_number',
        arrived_pickup_at = (v_norm->>'arrived_pickup_at')::TIMESTAMPTZ,
        lm_distance = (v_norm->>'lm_distance')::INTEGER,
        resting_point_name = v_norm->>'resting_point_name',
        total_eta = (v_norm->>'total_eta')::NUMERIC(10,2),
        completed_at = (v_norm->>'completed_at')::TIMESTAMPTZ,
        resting_point_id = v_norm->>'resting_point_id',
        source_store_name = v_norm->>'source_store_name',
        pickup_at = (v_norm->>'pickup_at')::TIMESTAMPTZ,
        order_eta_status = v_norm->>'order_eta_status',
        staged_at = (v_norm->>'staged_at')::TIMESTAMPTZ,
        pickup_eta = (v_norm->>'pickup_eta')::NUMERIC(10,2),
        arrive_at_pickup_eta = (v_norm->>'arrive_at_pickup_eta')::TIMESTAMPTZ,
        status_text = v_norm->>'status_text',
        order_created_at = (v_norm->>'order_created_at')::TIMESTAMPTZ,
        status = v_norm->>'status',
        rider_name = v_norm->>'rider_name',
        external_store_id = v_norm->>'external_store_id',
        total_time = (v_norm->>'total_time')::NUMERIC(10,2),
        arrive_at_delivery_eta = (v_norm->>'arrive_at_delivery_eta')::TIMESTAMPTZ,
        arrived_delivery_at = (v_norm->>'arrived_delivery_at')::TIMESTAMPTZ,
        tracking_url = v_norm->>'tracking_url',
        customer_id = v_norm->>'customer_id',
        rto_at = (v_norm->>'rto_at')::TIMESTAMPTZ,
        fm_distance = (v_norm->>'fm_distance')::NUMERIC(10,2),
        assigned_at = (v_norm->>'assigned_at')::TIME,
        delivery_eta = (v_norm->>'delivery_eta')::NUMERIC(10,2),
        source_batch_id = v_norm->>'source_batch_id',
        order_type = v_derived->>'order_type',
        store_code = v_derived->>'store_code',
        slot_hour = (v_derived->>'slot_hour')::SMALLINT,
        order_date = v_order_date,
        staging_to_pickup_minutes = (v_derived->>'staging_to_pickup_minutes')::NUMERIC(10,4),
        s2p_minutes = (v_derived->>'s2p_minutes')::NUMERIC(10,4),
        distance_meters = (v_derived->>'distance_meters')::INTEGER,
        actual_arrival_minutes = (v_derived->>'actual_arrival_minutes')::NUMERIC(10,4),
        arrival_eta_minutes = (v_derived->>'arrival_eta_minutes')::NUMERIC(10,4),
        otp_performance = v_derived->>'otp_performance',
        otp_plus_3_performance = v_derived->>'otp_plus_3_performance',
        source_row_hash = v_row_hash,
        raw_source_snapshot = '{}'::jsonb,
        last_ingestion_batch_id = v_batch_id,
        updated_at = now()
      WHERE id = v_existing.id;

      INSERT INTO public.order_revision_history (
        order_row_id,
        store_id,
        order_id,
        batch_id,
        action_type,
        changed_fields,
        previous_source_snapshot,
        new_source_snapshot,
        previous_derived_snapshot,
        new_derived_snapshot,
        changed_at
      ) VALUES (
        v_existing.id,
        p_store_id,
        v_order_id,
        v_batch_id,
        'UPDATE',
        v_changed_fields,
        NULL,
        '{}'::jsonb,
        jsonb_build_object(
          'otp_performance', v_existing.otp_performance,
          'otp_plus_3_performance', v_existing.otp_plus_3_performance
        ),
        jsonb_build_object(
          'otp_performance', v_derived->>'otp_performance',
          'otp_plus_3_performance', v_derived->>'otp_plus_3_performance'
        ),
        now()
      );

      INSERT INTO public.ingestion_batch_rows (
        batch_id,
        source_row_number,
        store_id,
        order_id,
        action,
        row_hash,
        validation_errors,
        source_snapshot
      ) VALUES (
        v_batch_id,
        v_row_num,
        p_store_id,
        v_order_id,
        'updated',
        v_row_hash,
        '[]'::jsonb,
        '{}'::jsonb
      );

      v_updated_count := v_updated_count + 1;
    END IF;
  END LOOP;

  -- 8. Mark the batch as Succeeded with final counts
  UPDATE public.ingestion_batches
  SET
    status = 'Succeeded',
    min_order_date = v_min_date,
    max_order_date = v_max_date,
    inserted_count = v_inserted_count,
    updated_count = v_updated_count,
    unchanged_count = v_unchanged_count,
    rejected_count = 0,
    failed_count = 0,
    completed_at = now()
  WHERE id = v_batch_id;

  RETURN jsonb_build_object(
    'batch_id', v_batch_id,
    'prior_batch_id', v_prior_batch.id,
    'already_processed', false,
    'status', 'Succeeded',
    'store_id', p_store_id,
    'store_code', v_store.store_code,
    'min_order_date', v_min_date,
    'max_order_date', v_max_date,
    'total_rows', v_total_rows,
    'inserted_count', v_inserted_count,
    'updated_count', v_updated_count,
    'unchanged_count', v_unchanged_count,
    'rejected_count', 0,
    'failed_count', 0
  );
END;
$$;

REVOKE ALL ON FUNCTION public.ingest_order_batch(UUID, UUID, TEXT, TEXT, JSONB, BOOLEAN, JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.ingest_order_batch(UUID, UUID, TEXT, TEXT, JSONB, BOOLEAN, JSONB) TO authenticated, service_role;

COMMIT;
