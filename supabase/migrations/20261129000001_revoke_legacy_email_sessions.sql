-- ==============================================================================
-- Migration: 20261129000001_revoke_legacy_email_sessions.sql
-- Purpose:   Force immediate server-side logout of all legacy email/password
--            browser sessions after Mobile OTP RBAC launch:
--            1. Delete all auth.refresh_tokens and auth.sessions belonging to
--               legacy email users (any auth.users row not in public.portal_users).
--               Active Mobile OTP sessions (public.portal_users) stay logged in.
--            2. Deactivate legacy public.store_users browser accounts so even
--               open tabs with cached bundles lose store RLS access immediately.
-- ==============================================================================

BEGIN;

-- 1. Deactivate all legacy email store operator accounts (human browser logins)
UPDATE public.store_users
SET is_active = false,
    updated_at = now()
WHERE is_active = true;

-- 2. Revoke all active refresh tokens & sessions for legacy email-only users
--    (Guarded so PGlite unit tests without auth.sessions still succeed cleanly)
DO $$
BEGIN
  IF to_regclass('auth.refresh_tokens') IS NOT NULL THEN
    DELETE FROM auth.refresh_tokens
    WHERE user_id::text IN (
      SELECT u.id::text
      FROM auth.users u
      LEFT JOIN public.portal_users pu ON pu.user_id = u.id
      WHERE pu.user_id IS NULL
    );
  END IF;

  IF to_regclass('auth.sessions') IS NOT NULL THEN
    DELETE FROM auth.sessions
    WHERE user_id IN (
      SELECT u.id
      FROM auth.users u
      LEFT JOIN public.portal_users pu ON pu.user_id = u.id
      WHERE pu.user_id IS NULL
    );
  END IF;
END
$$;

COMMIT;
