// ==============================================================================
// Portal User Access Management Service (Admin-Only)
// Calls the secured `manage-portal-users` Supabase Edge Function to add, edit,
// activate/deactivate, and delete phone-based RBAC users (Admin, SFM, FM).
// ==============================================================================

import {
  isSupabaseConfigured,
  supabase,
  supabaseAnonKey,
  supabaseUrl,
} from '../config/supabaseClient';

export type PortalUserRole = 'admin' | 'sfm' | 'fm';

export interface PortalAssignedStore {
  id: string;
  store_code: string;
  store_name: string;
}

export interface PortalUserRecord {
  user_id: string;
  phone: string;
  full_name: string | null;
  role: PortalUserRole;
  is_active: boolean;
  created_at: string;
  updated_at: string;
  stores: PortalAssignedStore[];
}

export interface SavePortalUserParams {
  userId?: string;
  phone: string;
  fullName?: string;
  role: PortalUserRole;
  storeIds: string[];
}

interface ManageUsersResponse {
  ok: boolean;
  code?: string;
  message?: string;
  users?: PortalUserRecord[];
  user_id?: string;
  phone?: string;
  role?: PortalUserRole;
}

async function callManagePortalUsers(
  body: Record<string, unknown>
): Promise<ManageUsersResponse> {
  if (!isSupabaseConfigured) {
    return {
      ok: false,
      code: 'NOT_CONFIGURED',
      message: 'Supabase is not configured.',
    };
  }

  const { data: sessionData, error: sessionErr } = await supabase.auth.getSession();
  const accessToken = sessionData.session?.access_token;
  if (sessionErr || !accessToken) {
    return {
      ok: false,
      code: 'UNAUTHORIZED',
      message: 'Your session has expired. Please sign in again.',
    };
  }

  try {
    const response = await fetch(
      `${supabaseUrl}/functions/v1/manage-portal-users`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
          apikey: supabaseAnonKey,
        },
        body: JSON.stringify(body),
      }
    );

    const parsed = (await response.json().catch(() => null)) as ManageUsersResponse | null;
    if (!response.ok || !parsed?.ok) {
      return {
        ok: false,
        code: parsed?.code || `HTTP_${response.status}`,
        message:
          parsed?.message ||
          `Request failed with status ${response.status}.`,
      };
    }

    return parsed;
  } catch (err) {
    return {
      ok: false,
      code: 'NETWORK_ERROR',
      message:
        err instanceof Error
          ? err.message
          : 'Network error communicating with user management service.',
    };
  }
}

/**
 * Fetches all registered phone-based portal users with their roles and store tags.
 */
export async function fetchPortalUsers(): Promise<{
  users: PortalUserRecord[];
  error?: string;
}> {
  const res = await callManagePortalUsers({ action: 'list' });
  if (!res.ok) {
    return {
      users: [],
      error: res.message || 'Failed to load portal users.',
    };
  }
  return { users: res.users ?? [] };
}

/**
 * Provisions a new phone number with a role (Admin, SFM, FM) and store assignment(s).
 */
export async function createPortalUser(
  params: Omit<SavePortalUserParams, 'userId'>
): Promise<{ ok: boolean; users?: PortalUserRecord[]; message?: string; error?: string }> {
  const res = await callManagePortalUsers({
    action: 'create',
    phone: params.phone,
    fullName: params.fullName?.trim() || undefined,
    role: params.role,
    storeIds: params.role === 'admin' ? [] : params.storeIds,
  });

  if (!res.ok) {
    return { ok: false, error: res.message || 'Failed to add user.' };
  }
  return { ok: true, users: res.users, message: res.message };
}

/**
 * Updates an existing user's phone number, name, role, or tagged store(s).
 */
export async function updatePortalUser(
  params: Required<Pick<SavePortalUserParams, 'userId'>> & Omit<SavePortalUserParams, 'userId'>
): Promise<{ ok: boolean; users?: PortalUserRecord[]; message?: string; error?: string }> {
  const res = await callManagePortalUsers({
    action: 'update',
    userId: params.userId,
    phone: params.phone,
    fullName: params.fullName?.trim() || '',
    role: params.role,
    storeIds: params.role === 'admin' ? [] : params.storeIds,
  });

  if (!res.ok) {
    return { ok: false, error: res.message || 'Failed to update user.' };
  }
  return { ok: true, users: res.users, message: res.message };
}

/**
 * Activates or deactivates a user's portal login access (syncs Auth ban immediately).
 */
export async function setPortalUserActive(
  userId: string,
  isActive: boolean
): Promise<{ ok: boolean; users?: PortalUserRecord[]; message?: string; error?: string }> {
  const res = await callManagePortalUsers({
    action: 'toggle_active',
    userId,
    isActive,
  });

  if (!res.ok) {
    return { ok: false, error: res.message || 'Failed to update user status.' };
  }
  return { ok: true, users: res.users, message: res.message };
}

/**
 * Permanently deletes a user's portal access and phone auth account.
 */
export async function deletePortalUser(
  userId: string
): Promise<{ ok: boolean; users?: PortalUserRecord[]; message?: string; error?: string }> {
  const res = await callManagePortalUsers({
    action: 'delete',
    userId,
  });

  if (!res.ok) {
    return { ok: false, error: res.message || 'Failed to delete user.' };
  }
  return { ok: true, users: res.users, message: res.message };
}
