-- ==============================================================================
-- Migration: 20261225000002_fix_audit_remarks_rls_admin.sql
-- Purpose:   Include public.is_active_admin() in RLS policies for
--            public.plan_vs_actual_audit_remarks so Admin users can read and
--            save remarks alongside store-scoped SFM/FM users.
-- ==============================================================================

BEGIN;

DROP POLICY IF EXISTS "plan_vs_actual_audit_remarks_select" ON public.plan_vs_actual_audit_remarks;
CREATE POLICY "plan_vs_actual_audit_remarks_select"
  ON public.plan_vs_actual_audit_remarks FOR SELECT
  TO authenticated
  USING (
    (SELECT public.is_active_admin())
    OR store_id = ANY ((SELECT public.get_user_assigned_store_ids_array())::UUID[])
  );

DROP POLICY IF EXISTS "plan_vs_actual_audit_remarks_insert" ON public.plan_vs_actual_audit_remarks;
CREATE POLICY "plan_vs_actual_audit_remarks_insert"
  ON public.plan_vs_actual_audit_remarks FOR INSERT
  TO authenticated
  WITH CHECK (
    (SELECT public.is_active_admin())
    OR store_id = ANY ((SELECT public.get_user_assigned_store_ids_array())::UUID[])
  );

DROP POLICY IF EXISTS "plan_vs_actual_audit_remarks_update" ON public.plan_vs_actual_audit_remarks;
CREATE POLICY "plan_vs_actual_audit_remarks_update"
  ON public.plan_vs_actual_audit_remarks FOR UPDATE
  TO authenticated
  USING (
    (SELECT public.is_active_admin())
    OR store_id = ANY ((SELECT public.get_user_assigned_store_ids_array())::UUID[])
  )
  WITH CHECK (
    (SELECT public.is_active_admin())
    OR store_id = ANY ((SELECT public.get_user_assigned_store_ids_array())::UUID[])
  );

DROP POLICY IF EXISTS "plan_vs_actual_audit_remarks_delete" ON public.plan_vs_actual_audit_remarks;
CREATE POLICY "plan_vs_actual_audit_remarks_delete"
  ON public.plan_vs_actual_audit_remarks FOR DELETE
  TO authenticated
  USING (
    (SELECT public.is_active_admin())
    OR store_id = ANY ((SELECT public.get_user_assigned_store_ids_array())::UUID[])
  );

COMMIT;
