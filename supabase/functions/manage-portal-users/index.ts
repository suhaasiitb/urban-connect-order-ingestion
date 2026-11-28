// ==============================================================================
// Supabase Edge Function: manage-portal-users
// Endpoint: POST /functions/v1/manage-portal-users
// Responsibilities:
//   1. Enforce strict origin-allowlist CORS (ALLOWED_ORIGINS + localhost dev).
//   2. Verify caller JWT belongs to an active Admin (portal_users role='admin'
//      or legacy admin_users).
//   3. Manage phone-based RBAC users (Admin, SFM, FM) across auth.users,
//      public.portal_users, and public.portal_user_stores using service_role.
//   4. Support one-time idempotent bootstrap of primary Admin (+918919219805)
//      strictly when zero admin rows exist in public.portal_users.
// ==============================================================================

import { createClient } from 'npm:@supabase/supabase-js@2.49.1';
import { evaluateCorsOrigin, parseAllowedOrigins } from '../_shared/cors.ts';

declare const Deno: {
  env: {
    get(key: string): string | undefined;
  };
  serve(handler: (req: Request) => Response | Promise<Response>): void;
};

type PortalRole = 'admin' | 'sfm' | 'fm';

const PRIMARY_ADMIN_PHONE = '+918919219805';
const PRIMARY_ADMIN_NAME = 'Primary Admin';
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function normalizeIndianPhone(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 10) {
    return `+91${digits}`;
  }
  if (digits.length === 11 && digits.startsWith('0')) {
    return `+91${digits.slice(1)}`;
  }
  if (digits.length === 12 && digits.startsWith('91')) {
    return `+${digits}`;
  }
  return null;
}

function normalizeRole(raw: unknown): PortalRole | null {
  if (typeof raw !== 'string') return null;
  const val = raw.trim().toLowerCase();
  if (val === 'admin' || val === 'sfm' || val === 'fm') {
    return val;
  }
  return null;
}

function normalizeStoreIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const unique = new Set<string>();
  for (const item of raw) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (UUID_REGEX.test(trimmed)) {
        unique.add(trimmed);
      }
    }
  }
  return Array.from(unique);
}

function jsonResponse(
  body: Record<string, unknown>,
  status: number,
  corsHeaders: Record<string, string>
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      'Content-Type': 'application/json',
    },
  });
}

async function findAuthUserByPhone(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabaseAdmin: any,
  normalizedPhone: string
): Promise<{ id: string; phone?: string } | null> {
  const targetDigits = normalizedPhone.replace(/\D/g, '');
  let page = 1;
  const perPage = 1000;

  while (page <= 10) {
    const { data, error } = await supabaseAdmin.auth.admin.listUsers({
      page,
      perPage,
    });
    if (error || !data?.users) return null;

    const users = data.users as Array<{ id: string; phone?: string | null }>;
    const match = users.find((u) => {
      const userDigits = (u.phone ?? '').replace(/\D/g, '');
      return userDigits.length > 0 && userDigits === targetDigits;
    });
    if (match) {
      return { id: match.id, phone: match.phone ?? undefined };
    }
    if (users.length < perPage) break;
    page += 1;
  }

  return null;
}

async function fetchFormattedPortalUsers(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabaseAdmin: any
) {
  const { data, error } = await supabaseAdmin
    .from('portal_users')
    .select(
      `
      user_id,
      phone,
      full_name,
      role,
      is_active,
      created_at,
      updated_at,
      portal_user_stores (
        store_id,
        stores (
          id,
          store_code,
          store_name
        )
      )
    `
    )
    .order('created_at', { ascending: false });

  if (error) {
    return { users: null, error: error.message as string };
  }

  type RawRow = {
    user_id: string;
    phone: string;
    full_name: string | null;
    role: PortalRole;
    is_active: boolean;
    created_at: string;
    updated_at: string;
    portal_user_stores?: Array<{
      store_id: string;
      stores?:
        | { id: string; store_code: string; store_name: string }
        | Array<{ id: string; store_code: string; store_name: string }>
        | null;
    }>;
  };

  const roleOrder: Record<PortalRole, number> = { admin: 0, sfm: 1, fm: 2 };

  const users = ((data ?? []) as RawRow[])
    .map((row) => {
      const assignedStores = (row.portal_user_stores ?? [])
        .map((link) => {
          const storeObj = Array.isArray(link.stores)
            ? link.stores[0]
            : link.stores;
          if (!storeObj) return null;
          return {
            id: storeObj.id,
            store_code: storeObj.store_code,
            store_name: storeObj.store_name,
          };
        })
        .filter(
          (s): s is { id: string; store_code: string; store_name: string } =>
            s !== null
        )
        .sort((a, b) => a.store_code.localeCompare(b.store_code));

      return {
        user_id: row.user_id,
        phone: row.phone,
        full_name: row.full_name,
        role: row.role,
        is_active: row.is_active,
        created_at: row.created_at,
        updated_at: row.updated_at,
        stores: assignedStores,
      };
    })
    .sort((a, b) => {
      const rankDiff = (roleOrder[a.role] ?? 9) - (roleOrder[b.role] ?? 9);
      if (rankDiff !== 0) return rankDiff;
      return b.created_at.localeCompare(a.created_at);
    });

  return { users, error: null };
}

Deno.serve(async (req: Request): Promise<Response> => {
  const allowedOrigins = parseAllowedOrigins(Deno.env.get('ALLOWED_ORIGINS'));
  const requestOrigin = req.headers.get('Origin');
  const cors = evaluateCorsOrigin(requestOrigin, allowedOrigins);

  if (!cors.allowed) {
    return jsonResponse(
      {
        ok: false,
        code: 'CORS_ORIGIN_FORBIDDEN',
        message: 'Origin is not permitted by CORS policy.',
      },
      403,
      cors.headers
    );
  }

  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: cors.headers });
  }

  if (req.method !== 'POST') {
    return jsonResponse(
      {
        ok: false,
        code: 'METHOD_NOT_ALLOWED',
        message: 'Only POST requests are supported.',
      },
      405,
      cors.headers
    );
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
  const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
  const supabaseServiceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';

  if (!supabaseUrl || !supabaseAnonKey || !supabaseServiceRoleKey) {
    return jsonResponse(
      {
        ok: false,
        code: 'SERVER_MISCONFIGURED',
        message: 'Required backend Supabase environment configuration is missing.',
      },
      500,
      cors.headers
    );
  }

  const supabaseAdmin = createClient(supabaseUrl, supabaseServiceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  let payload: Record<string, unknown>;
  try {
    const parsed = await req.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return jsonResponse(
        {
          ok: false,
          code: 'INVALID_JSON',
          message: 'Request body must be a JSON object.',
        },
        400,
        cors.headers
      );
    }
    payload = parsed as Record<string, unknown>;
  } catch {
    return jsonResponse(
      {
        ok: false,
        code: 'INVALID_JSON',
        message: 'Request body must be valid JSON.',
      },
      400,
      cors.headers
    );
  }

  const action = typeof payload.action === 'string' ? payload.action.trim() : '';

  // ----------------------------------------------------------------------------
  // One-Time Idempotent Primary Admin Bootstrap (+918919219805 ONLY)
  // Permanently self-locks once any admin row exists in public.portal_users.
  // ----------------------------------------------------------------------------
  if (action === 'bootstrap_initial_admin') {
    const { count, error: countErr } = await supabaseAdmin
      .from('portal_users')
      .select('user_id', { count: 'exact', head: true })
      .eq('role', 'admin');

    if (countErr) {
      return jsonResponse(
        { ok: false, code: 'DB_ERROR', message: countErr.message },
        500,
        cors.headers
      );
    }

    if ((count ?? 0) > 0) {
      return jsonResponse(
        {
          ok: false,
          code: 'ALREADY_BOOTSTRAPPED',
          message: 'Primary admin has already been provisioned.',
        },
        403,
        cors.headers
      );
    }

    let adminUserId: string | null = null;
    const existingAuth = await findAuthUserByPhone(
      supabaseAdmin,
      PRIMARY_ADMIN_PHONE
    );

    if (existingAuth) {
      adminUserId = existingAuth.id;
      await supabaseAdmin.auth.admin.updateUserById(adminUserId, {
        phone: PRIMARY_ADMIN_PHONE,
        phone_confirm: true,
        ban_duration: 'none',
        user_metadata: { full_name: PRIMARY_ADMIN_NAME },
      });
    } else {
      const { data: created, error: createErr } =
        await supabaseAdmin.auth.admin.createUser({
          phone: PRIMARY_ADMIN_PHONE,
          phone_confirm: true,
          user_metadata: { full_name: PRIMARY_ADMIN_NAME },
        });
      if (createErr || !created?.user?.id) {
        return jsonResponse(
          {
            ok: false,
            code: 'AUTH_CREATE_FAILED',
            message: createErr?.message || 'Failed to create initial admin auth user.',
          },
          500,
          cors.headers
        );
      }
      adminUserId = created.user.id;
    }

    const { error: syncErr } = await supabaseAdmin.rpc('sync_portal_user_access', {
      p_user_id: adminUserId,
      p_phone: PRIMARY_ADMIN_PHONE,
      p_full_name: PRIMARY_ADMIN_NAME,
      p_role: 'admin',
      p_store_ids: [],
      p_is_active: true,
      p_actor_id: adminUserId,
    });

    if (syncErr) {
      return jsonResponse(
        { ok: false, code: 'SYNC_FAILED', message: syncErr.message },
        500,
        cors.headers
      );
    }

    return jsonResponse(
      {
        ok: true,
        user_id: adminUserId,
        phone: PRIMARY_ADMIN_PHONE,
        role: 'admin',
        message: 'Primary admin bootstrapped successfully.',
      },
      200,
      cors.headers
    );
  }

  // ----------------------------------------------------------------------------
  // All Other Actions Require Authenticated Active Admin Session
  // ----------------------------------------------------------------------------
  const authHeader = req.headers.get('Authorization');
  if (!authHeader || !authHeader.toLowerCase().startsWith('bearer ')) {
    return jsonResponse(
      { ok: false, code: 'UNAUTHORIZED', message: 'Missing Authorization token.' },
      401,
      cors.headers
    );
  }
  const token = authHeader.slice(7).trim();
  if (!token) {
    return jsonResponse(
      { ok: false, code: 'UNAUTHORIZED', message: 'Empty Authorization token.' },
      401,
      cors.headers
    );
  }

  const supabaseUserClient = createClient(supabaseUrl, supabaseAnonKey, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { data: userData, error: userErr } = await supabaseUserClient.auth.getUser(token);
  if (userErr || !userData?.user?.id) {
    return jsonResponse(
      { ok: false, code: 'UNAUTHORIZED', message: 'Invalid or expired session.' },
      401,
      cors.headers
    );
  }

  const callerUserId = userData.user.id;

  const [{ data: portalAdmin }, { data: legacyAdmin }] = await Promise.all([
    supabaseAdmin
      .from('portal_users')
      .select('user_id')
      .eq('user_id', callerUserId)
      .eq('role', 'admin')
      .eq('is_active', true)
      .maybeSingle(),
    supabaseAdmin
      .from('admin_users')
      .select('user_id')
      .eq('user_id', callerUserId)
      .eq('is_active', true)
      .maybeSingle(),
  ]);

  if (!portalAdmin && !legacyAdmin) {
    return jsonResponse(
      {
        ok: false,
        code: 'FORBIDDEN',
        message: 'Access denied: Only active Admins can manage portal user access.',
      },
      403,
      cors.headers
    );
  }

  // ----------------------------------------------------------------------------
  // Action: list
  // ----------------------------------------------------------------------------
  if (action === 'list') {
    const { users, error } = await fetchFormattedPortalUsers(supabaseAdmin);
    if (error || !users) {
      return jsonResponse(
        { ok: false, code: 'LIST_FAILED', message: error || 'Failed to load users.' },
        500,
        cors.headers
      );
    }
    return jsonResponse({ ok: true, users }, 200, cors.headers);
  }

  // ----------------------------------------------------------------------------
  // Action: create
  // ----------------------------------------------------------------------------
  if (action === 'create') {
    const phone = normalizeIndianPhone(payload.phone);
    if (!phone) {
      return jsonResponse(
        {
          ok: false,
          code: 'INVALID_PHONE',
          message: 'Please enter a valid 10-digit Indian mobile number (+91).',
        },
        400,
        cors.headers
      );
    }

    const role = normalizeRole(payload.role);
    if (!role) {
      return jsonResponse(
        {
          ok: false,
          code: 'INVALID_ROLE',
          message: 'Role must be one of: Admin, SFM, or FM.',
        },
        400,
        cors.headers
      );
    }

    const storeIds = normalizeStoreIds(payload.storeIds);
    if (role === 'fm' && storeIds.length !== 1) {
      return jsonResponse(
        {
          ok: false,
          code: 'INVALID_STORE_COUNT',
          message: 'FM users must be tagged to exactly 1 store.',
        },
        400,
        cors.headers
      );
    }
    if (role === 'sfm' && storeIds.length < 1) {
      return jsonResponse(
        {
          ok: false,
          code: 'INVALID_STORE_COUNT',
          message: 'SFM users must be tagged to at least 1 store.',
        },
        400,
        cors.headers
      );
    }

    const fullName =
      typeof payload.fullName === 'string' && payload.fullName.trim().length > 0
        ? payload.fullName.trim()
        : null;

    // Ensure phone is not already registered in portal_users
    const { data: existingPortal } = await supabaseAdmin
      .from('portal_users')
      .select('user_id')
      .eq('phone', phone)
      .maybeSingle();

    if (existingPortal) {
      return jsonResponse(
        {
          ok: false,
          code: 'PHONE_ALREADY_EXISTS',
          message: `${phone} is already registered. Use Edit to change their role or assigned stores.`,
        },
        409,
        cors.headers
      );
    }

    let targetUserId: string | null = null;
    let createdNewAuthUser = false;

    const existingAuth = await findAuthUserByPhone(supabaseAdmin, phone);
    if (existingAuth) {
      targetUserId = existingAuth.id;
      const { error: updErr } = await supabaseAdmin.auth.admin.updateUserById(
        targetUserId,
        {
          phone,
          phone_confirm: true,
          ban_duration: 'none',
          user_metadata: fullName ? { full_name: fullName } : undefined,
        }
      );
      if (updErr) {
        return jsonResponse(
          { ok: false, code: 'AUTH_UPDATE_FAILED', message: updErr.message },
          500,
          cors.headers
        );
      }
    } else {
      const { data: created, error: createErr } =
        await supabaseAdmin.auth.admin.createUser({
          phone,
          phone_confirm: true,
          user_metadata: fullName ? { full_name: fullName } : {},
        });

      if (createErr || !created?.user?.id) {
        return jsonResponse(
          {
            ok: false,
            code: 'AUTH_CREATE_FAILED',
            message: createErr?.message || 'Failed to provision phone user in Auth.',
          },
          500,
          cors.headers
        );
      }
      targetUserId = created.user.id;
      createdNewAuthUser = true;
    }

    const { error: syncErr } = await supabaseAdmin.rpc('sync_portal_user_access', {
      p_user_id: targetUserId,
      p_phone: phone,
      p_full_name: fullName,
      p_role: role,
      p_store_ids: role === 'admin' ? [] : storeIds,
      p_is_active: true,
      p_actor_id: callerUserId,
    });

    if (syncErr) {
      if (createdNewAuthUser && targetUserId) {
        await supabaseAdmin.auth.admin.deleteUser(targetUserId);
      }
      return jsonResponse(
        { ok: false, code: 'SYNC_FAILED', message: syncErr.message },
        400,
        cors.headers
      );
    }

    const { users } = await fetchFormattedPortalUsers(supabaseAdmin);
    return jsonResponse(
      {
        ok: true,
        user_id: targetUserId,
        phone,
        role,
        users: users ?? [],
        message: `Access created for ${phone} (${role.toUpperCase()}).`,
      },
      200,
      cors.headers
    );
  }

  // ----------------------------------------------------------------------------
  // Action: update
  // ----------------------------------------------------------------------------
  if (action === 'update') {
    const userId =
      typeof payload.userId === 'string' ? payload.userId.trim() : '';
    if (!UUID_REGEX.test(userId)) {
      return jsonResponse(
        { ok: false, code: 'INVALID_USER_ID', message: 'Valid userId is required.' },
        400,
        cors.headers
      );
    }

    const role = normalizeRole(payload.role);
    if (!role) {
      return jsonResponse(
        {
          ok: false,
          code: 'INVALID_ROLE',
          message: 'Role must be one of: Admin, SFM, or FM.',
        },
        400,
        cors.headers
      );
    }

    if (userId === callerUserId && role !== 'admin') {
      return jsonResponse(
        {
          ok: false,
          code: 'SELF_DEMOTION_FORBIDDEN',
          message: 'You cannot change your own Admin role.',
        },
        400,
        cors.headers
      );
    }

    const storeIds = normalizeStoreIds(payload.storeIds);
    if (role === 'fm' && storeIds.length !== 1) {
      return jsonResponse(
        {
          ok: false,
          code: 'INVALID_STORE_COUNT',
          message: 'FM users must be tagged to exactly 1 store.',
        },
        400,
        cors.headers
      );
    }
    if (role === 'sfm' && storeIds.length < 1) {
      return jsonResponse(
        {
          ok: false,
          code: 'INVALID_STORE_COUNT',
          message: 'SFM users must be tagged to at least 1 store.',
        },
        400,
        cors.headers
      );
    }

    const { data: existingRow, error: existingErr } = await supabaseAdmin
      .from('portal_users')
      .select('user_id, phone, full_name, role, is_active')
      .eq('user_id', userId)
      .maybeSingle();

    if (existingErr || !existingRow) {
      return jsonResponse(
        { ok: false, code: 'USER_NOT_FOUND', message: 'Portal user not found.' },
        404,
        cors.headers
      );
    }

    const nextPhone =
      payload.phone !== undefined
        ? normalizeIndianPhone(payload.phone)
        : existingRow.phone;
    if (!nextPhone) {
      return jsonResponse(
        {
          ok: false,
          code: 'INVALID_PHONE',
          message: 'Please enter a valid 10-digit Indian mobile number (+91).',
        },
        400,
        cors.headers
      );
    }

    if (nextPhone !== existingRow.phone) {
      const { data: dupRow } = await supabaseAdmin
        .from('portal_users')
        .select('user_id')
        .eq('phone', nextPhone)
        .neq('user_id', userId)
        .maybeSingle();

      if (dupRow) {
        return jsonResponse(
          {
            ok: false,
            code: 'PHONE_ALREADY_EXISTS',
            message: `${nextPhone} is already assigned to another user.`,
          },
          409,
          cors.headers
        );
      }
    }

    const nextFullName =
      payload.fullName !== undefined
        ? typeof payload.fullName === 'string' && payload.fullName.trim().length > 0
          ? payload.fullName.trim()
          : null
        : existingRow.full_name;

    const { error: authUpdErr } = await supabaseAdmin.auth.admin.updateUserById(
      userId,
      {
        phone: nextPhone,
        phone_confirm: true,
        user_metadata: { full_name: nextFullName ?? '' },
      }
    );

    if (authUpdErr) {
      return jsonResponse(
        { ok: false, code: 'AUTH_UPDATE_FAILED', message: authUpdErr.message },
        500,
        cors.headers
      );
    }

    const { error: syncErr } = await supabaseAdmin.rpc('sync_portal_user_access', {
      p_user_id: userId,
      p_phone: nextPhone,
      p_full_name: nextFullName,
      p_role: role,
      p_store_ids: role === 'admin' ? [] : storeIds,
      p_is_active: existingRow.is_active,
      p_actor_id: callerUserId,
    });

    if (syncErr) {
      return jsonResponse(
        { ok: false, code: 'SYNC_FAILED', message: syncErr.message },
        400,
        cors.headers
      );
    }

    const { users } = await fetchFormattedPortalUsers(supabaseAdmin);
    return jsonResponse(
      {
        ok: true,
        user_id: userId,
        phone: nextPhone,
        role,
        users: users ?? [],
        message: `Updated access for ${nextPhone}.`,
      },
      200,
      cors.headers
    );
  }

  // ----------------------------------------------------------------------------
  // Action: toggle_active
  // ----------------------------------------------------------------------------
  if (action === 'toggle_active') {
    const userId =
      typeof payload.userId === 'string' ? payload.userId.trim() : '';
    if (!UUID_REGEX.test(userId) || typeof payload.isActive !== 'boolean') {
      return jsonResponse(
        {
          ok: false,
          code: 'INVALID_PARAMS',
          message: 'Valid userId and boolean isActive are required.',
        },
        400,
        cors.headers
      );
    }

    if (userId === callerUserId && !payload.isActive) {
      return jsonResponse(
        {
          ok: false,
          code: 'SELF_DEACTIVATE_FORBIDDEN',
          message: 'You cannot deactivate your own Admin account.',
        },
        400,
        cors.headers
      );
    }

    const { error: updErr } = await supabaseAdmin
      .from('portal_users')
      .update({
        is_active: payload.isActive,
        updated_at: new Date().toISOString(),
      })
      .eq('user_id', userId);

    if (updErr) {
      return jsonResponse(
        { ok: false, code: 'UPDATE_FAILED', message: updErr.message },
        500,
        cors.headers
      );
    }

    const { error: authErr } = await supabaseAdmin.auth.admin.updateUserById(
      userId,
      {
        ban_duration: payload.isActive ? 'none' : '876000h',
      }
    );

    if (authErr) {
      return jsonResponse(
        { ok: false, code: 'AUTH_UPDATE_FAILED', message: authErr.message },
        500,
        cors.headers
      );
    }

    const { users } = await fetchFormattedPortalUsers(supabaseAdmin);
    return jsonResponse(
      {
        ok: true,
        users: users ?? [],
        message: payload.isActive
          ? 'User access reactivated.'
          : 'User access deactivated.',
      },
      200,
      cors.headers
    );
  }

  // ----------------------------------------------------------------------------
  // Action: delete
  // ----------------------------------------------------------------------------
  if (action === 'delete') {
    const userId =
      typeof payload.userId === 'string' ? payload.userId.trim() : '';
    if (!UUID_REGEX.test(userId)) {
      return jsonResponse(
        { ok: false, code: 'INVALID_USER_ID', message: 'Valid userId is required.' },
        400,
        cors.headers
      );
    }

    if (userId === callerUserId) {
      return jsonResponse(
        {
          ok: false,
          code: 'SELF_DELETE_FORBIDDEN',
          message: 'You cannot delete your own Admin account.',
        },
        400,
        cors.headers
      );
    }

    const { error: delPortalErr } = await supabaseAdmin
      .from('portal_users')
      .delete()
      .eq('user_id', userId);

    if (delPortalErr) {
      return jsonResponse(
        { ok: false, code: 'DELETE_FAILED', message: delPortalErr.message },
        500,
        cors.headers
      );
    }

    // Only delete from auth.users if this UID is not also a legacy email admin/store user
    const [{ data: legacyA }, { data: legacyS }] = await Promise.all([
      supabaseAdmin
        .from('admin_users')
        .select('user_id')
        .eq('user_id', userId)
        .maybeSingle(),
      supabaseAdmin
        .from('store_users')
        .select('user_id')
        .eq('user_id', userId)
        .maybeSingle(),
    ]);

    if (!legacyA && !legacyS) {
      await supabaseAdmin.auth.admin.deleteUser(userId);
    }

    const { users } = await fetchFormattedPortalUsers(supabaseAdmin);
    return jsonResponse(
      {
        ok: true,
        users: users ?? [],
        message: 'User access removed permanently.',
      },
      200,
      cors.headers
    );
  }

  return jsonResponse(
    {
      ok: false,
      code: 'UNKNOWN_ACTION',
      message: `Unsupported action "${action}".`,
    },
    400,
    cors.headers
  );
});
