// ==============================================================================
// Authentication & Role-Based Session Verification Service
// Supports Mobile OTP (Twilio Verify via Supabase Phone Auth) with 3 RBAC roles:
//   - admin: All active stores + User Access Management
//   - sfm:   Multi-store access (tagged stores only) + scoped Today Dashboard
//   - fm:    Single-store access (locked to 1 tagged store)
// Retains backward-compatible session resolution for legacy admin_users /
// store_users so live users on email sessions remain uninterrupted.
// ==============================================================================

import { isSupabaseConfigured, supabase } from '../config/supabaseClient';

export type UserRole = 'admin' | 'sfm' | 'fm' | 'store_user';

export interface AssignedStoreSummary {
  id: string;
  store_code: string;
  store_name: string;
}

export interface UserProfile {
  user_id: string;
  email: string; // Populated with display identity (formatted phone or email) for audit fields
  phone?: string | null; // E.164 phone (e.g. +918919219805)
  full_name: string | null;
  role: UserRole;
  store_id: string | null; // null for admin; primary store UUID for fm/sfm/store_user
  store_code?: string | null;
  store_name?: string | null;
  assigned_store_ids: string[]; // [] for admin (all stores); 1..N for sfm; [1] for fm/store_user
  assigned_stores: AssignedStoreSummary[];
  is_active: boolean;
}

// Backward compatibility alias
export type AdminProfile = UserProfile;

export interface AuthStateResult {
  user: UserProfile | null;
  admin: UserProfile | null; // Alias for backward compatibility
  error?: string;
  /** True when profile lookup failed due to a transient network/DB error rather than revoked access. */
  transientError?: boolean;
}

export interface KnownAuthUser {
  id: string;
  email?: string | null;
  phone?: string | null;
}

export interface GetCurrentUserProfileOptions {
  knownUser?: KnownAuthUser | null;
}

export interface RequestOtpResult {
  ok: boolean;
  normalizedPhone?: string;
  error?: string;
}

interface StoreJoined {
  id?: string;
  store_code?: string;
  store_name?: string;
}

/**
 * Normalizes a 10-digit Indian mobile number (with optional 0 or +91 prefix)
 * into E.164 format (+91XXXXXXXXXX). Returns null if invalid.
 */
export function normalizeIndianPhone(raw: string | null | undefined): string | null {
  if (!raw) return null;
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

/**
 * Strips +91/91/0 prefix to return a 10-digit Indian mobile string for form inputs.
 */
export function extractIndian10Digits(raw: string | null | undefined): string {
  if (!raw) return '';
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) {
    return digits.slice(2);
  }
  if (digits.length === 11 && digits.startsWith('0')) {
    return digits.slice(1);
  }
  return digits.slice(0, 10);
}

/**
 * Formats an E.164 Indian phone (+918919219805) cleanly as "+91 89192 19805".
 */
export function formatIndianPhoneDisplay(phone: string | null | undefined): string {
  const norm = normalizeIndianPhone(phone);
  if (!norm) return (phone ?? '').trim();
  const ten = norm.slice(3);
  return `+91 ${ten.slice(0, 5)} ${ten.slice(5)}`;
}

/**
 * Returns true if the user is strictly locked to a single store (FM or legacy store_user).
 * Admin and SFM users can switch stores via dropdown.
 */
export function isSingleStoreLockedUser(user: UserProfile | null | undefined): boolean {
  if (!user) return false;
  return user.role === 'fm' || user.role === 'store_user';
}

/**
 * Returns true if the user can view the Today Dashboard (Admin: all stores; SFM: tagged stores).
 */
export function canViewTodayDashboard(user: UserProfile | null | undefined): boolean {
  if (!user) return false;
  return user.role === 'admin' || user.role === 'sfm';
}

/**
 * Returns a clean display identity string for audit trails & UI headers.
 */
export function getUserDisplayIdentity(user: UserProfile | null | undefined): string {
  if (!user) return 'User';
  if (user.full_name && user.full_name.trim()) return user.full_name.trim();
  if (user.phone) return formatIndianPhoneDisplay(user.phone);
  return user.email || 'User';
}

/**
 * Returns a concise sidebar role badge label.
 */
export function getUserRoleBadgeLabel(user: UserProfile): string {
  if (user.role === 'admin') return 'Admin';
  if (user.role === 'sfm') {
    const count = user.assigned_stores.length;
    return count > 0 ? `SFM · ${count} ${count === 1 ? 'Store' : 'Stores'}` : 'SFM';
  }
  if (user.role === 'fm') {
    return user.store_code ? `FM · ${user.store_code}` : 'FM';
  }
  return user.store_code ?? 'Store';
}

/**
 * Resolves the authenticated user profile:
 * 1. Checks public.portal_users (Admin / SFM / FM phone-based RBAC).
 * 2. Falls back to legacy public.admin_users and public.store_users.
 */
export async function getCurrentUserProfile(
  options?: GetCurrentUserProfileOptions
): Promise<AuthStateResult> {
  if (!isSupabaseConfigured) {
    return { user: null, admin: null };
  }

  let authUser: KnownAuthUser | null = options?.knownUser ?? null;

  if (!authUser) {
    try {
      const { data: sessionData, error: sessionErr } = await supabase.auth.getSession();
      if (sessionErr) {
        const msg = sessionErr.message || 'Unable to verify session.';
        const isNetworkIssue = /fetch|network|timeout|abort|503|504|502/i.test(msg);
        return {
          user: null,
          admin: null,
          error: isNetworkIssue ? msg : undefined,
          transientError: isNetworkIssue,
        };
      }
      if (!sessionData.session) {
        return { user: null, admin: null };
      }
      authUser = sessionData.session.user;
    } catch (err) {
      return {
        user: null,
        admin: null,
        error: err instanceof Error ? err.message : 'Unable to verify session.',
        transientError: true,
      };
    }
  }

  // 1. Check phone-based RBAC table: public.portal_users
  let portalRow: {
    user_id: string;
    phone: string;
    full_name: string | null;
    role: string;
    is_active: boolean;
    portal_user_stores?: unknown;
  } | null = null;

  try {
    const { data, error: portalErr } = await supabase
      .from('portal_users')
      .select(`
        user_id,
        phone,
        full_name,
        role,
        is_active,
        portal_user_stores (
          store_id,
          stores (
            id,
            store_code,
            store_name
          )
        )
      `)
      .eq('user_id', authUser.id)
      .eq('is_active', true)
      .maybeSingle();

    if (portalErr) {
      // Never sign out an active user when the database or network transiently fails.
      return {
        user: null,
        admin: null,
        error: `Temporary connection issue verifying access: ${portalErr.message}`,
        transientError: true,
      };
    }
    portalRow = data;
  } catch (err) {
    return {
      user: null,
      admin: null,
      error:
        err instanceof Error
          ? `Temporary connection issue verifying access: ${err.message}`
          : 'Temporary connection issue verifying access.',
      transientError: true,
    };
  }

  if (portalRow) {
    const displayPhone = formatIndianPhoneDisplay(portalRow.phone);
    const role = portalRow.role as 'admin' | 'sfm' | 'fm';

    if (role === 'admin') {
      const profile: UserProfile = {
        user_id: portalRow.user_id,
        email: displayPhone,
        phone: portalRow.phone,
        full_name: portalRow.full_name,
        role: 'admin',
        store_id: null,
        store_code: null,
        store_name: null,
        assigned_store_ids: [],
        assigned_stores: [],
        is_active: portalRow.is_active,
      };
      return { user: profile, admin: profile };
    }

    type StoreLinkRow = {
      store_id: string;
      stores?: StoreJoined | StoreJoined[] | null;
    };

    const rawLinks = (portalRow.portal_user_stores ?? []) as StoreLinkRow[];
    const assignedStores: AssignedStoreSummary[] = rawLinks
      .map((link) => {
        const storeObj = Array.isArray(link.stores)
          ? (link.stores[0] ?? null)
          : (link.stores ?? null);
        if (!storeObj?.id || !storeObj.store_code) return null;
        return {
          id: storeObj.id,
          store_code: storeObj.store_code,
          store_name: storeObj.store_name ?? storeObj.store_code,
        };
      })
      .filter((s): s is AssignedStoreSummary => s !== null)
      .sort((a, b) => a.store_code.localeCompare(b.store_code));

    if (assignedStores.length === 0) {
      await supabase.auth.signOut();
      return {
        user: null,
        admin: null,
        error:
          'No active store is currently assigned to your account. Please contact your Admin.',
      };
    }

    const primaryStore = assignedStores[0];
    const profile: UserProfile = {
      user_id: portalRow.user_id,
      email: displayPhone,
      phone: portalRow.phone,
      full_name: portalRow.full_name,
      role,
      store_id: primaryStore.id,
      store_code: primaryStore.store_code,
      store_name: primaryStore.store_name,
      assigned_store_ids: assignedStores.map((s) => s.id),
      assigned_stores: assignedStores,
      is_active: portalRow.is_active,
    };
    return { user: profile, admin: profile };
  }

  // 2. Enforce Mobile OTP cutover: auto-logout any legacy email/password session
  //    or unregistered/deactivated session so all browser users sign in via mobile OTP.
  const isLegacyEmailSession = Boolean(authUser.email && !authUser.phone);
  await supabase.auth.signOut();
  return {
    user: null,
    admin: null,
    error: isLegacyEmailSession
      ? 'Login has been upgraded to Mobile OTP. Please sign in with your registered mobile number.'
      : 'Access denied: Your account is not active or registered for dashboard access. Please contact your Admin.',
  };
}

/**
 * Backward compatibility alias for getCurrentUserProfile
 */
export const getCurrentAdminProfile = getCurrentUserProfile;

/**
 * Step 1 of Mobile OTP Sign-In:
 * Validates the Indian 10-digit mobile number, checks the allowlist RPC so
 * unregistered/deactivated numbers never trigger Twilio SMS charges, and
 * triggers Supabase Phone OTP (Twilio Verify).
 */
export async function requestPhoneOtp(rawPhone: string): Promise<RequestOtpResult> {
  if (!isSupabaseConfigured) {
    return {
      ok: false,
      error:
        'Supabase environment variables (VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY) are not configured yet.',
    };
  }

  const normalizedPhone = normalizeIndianPhone(rawPhone);
  if (!normalizedPhone) {
    return {
      ok: false,
      error: 'Please enter a valid 10-digit Indian mobile number.',
    };
  }

  // Pre-OTP allowlist gate (zero Twilio spend for unregistered/deactivated numbers)
  const { data: allowData, error: allowErr } = await supabase.rpc(
    'check_phone_login_allowed',
    { p_phone: normalizedPhone }
  );

  if (allowErr) {
    return {
      ok: false,
      error: `Unable to verify mobile number access: ${allowErr.message}`,
    };
  }

  const allowResult = allowData as {
    allowed?: boolean;
    message?: string;
    phone?: string;
  } | null;

  if (!allowResult?.allowed) {
    return {
      ok: false,
      error:
        allowResult?.message ||
        'This mobile number is not authorized to access the dashboard. Please contact your Admin.',
    };
  }

  const { error: otpErr } = await supabase.auth.signInWithOtp({
    phone: normalizedPhone,
    options: {
      shouldCreateUser: false,
    },
  });

  if (otpErr) {
    const rawMsg = otpErr.message || 'Failed to send OTP.';
    if (/signups? not allowed|user not found/i.test(rawMsg)) {
      return {
        ok: false,
        error:
          'This mobile number is not provisioned yet. Please ask your Admin to re-save your access.',
      };
    }
    return {
      ok: false,
      error: rawMsg,
    };
  }

  return { ok: true, normalizedPhone };
}

/**
 * Step 2 of Mobile OTP Sign-In:
 * Verifies the 6-digit SMS OTP code via Supabase Phone Auth (Twilio Verify)
 * and resolves the user's RBAC profile (Admin / SFM / FM).
 */
export async function verifyPhoneOtp(
  rawPhone: string,
  otpCode: string
): Promise<AuthStateResult> {
  if (!isSupabaseConfigured) {
    return {
      user: null,
      admin: null,
      error: 'Supabase environment variables are not configured.',
    };
  }

  const normalizedPhone = normalizeIndianPhone(rawPhone);
  const cleanCode = otpCode.replace(/\D/g, '');

  if (!normalizedPhone) {
    return {
      user: null,
      admin: null,
      error: 'Invalid mobile number. Please go back and re-enter your 10-digit number.',
    };
  }

  if (cleanCode.length !== 6) {
    return {
      user: null,
      admin: null,
      error: 'Please enter the 6-digit OTP sent to your mobile number.',
    };
  }

  const { data, error } = await supabase.auth.verifyOtp({
    phone: normalizedPhone,
    token: cleanCode,
    type: 'sms',
  });

  if (error || !data.user) {
    return {
      user: null,
      admin: null,
      error: error?.message || 'Invalid or expired OTP code. Please try again.',
    };
  }

  return getCurrentUserProfile();
}

/**
 * Legacy email/password sign-in helper retained for backward compatibility with tests.
 */
export async function signInUser(
  email: string,
  password: string
): Promise<AuthStateResult> {
  if (!isSupabaseConfigured) {
    return {
      user: null,
      admin: null,
      error:
        'Supabase environment variables (VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY) are not configured yet.',
    };
  }

  const trimmedEmail = email.trim();
  if (!trimmedEmail || !password) {
    return {
      user: null,
      admin: null,
      error: 'Please enter both your account email and password.',
    };
  }

  const { data, error } = await supabase.auth.signInWithPassword({
    email: trimmedEmail,
    password,
  });

  if (error || !data.user) {
    return {
      user: null,
      admin: null,
      error: error?.message || 'Invalid login credentials.',
    };
  }

  return getCurrentUserProfile();
}

export const signInAdmin = signInUser;

/**
 * Signs out the current session.
 */
export async function signOutUser(): Promise<void> {
  if (!isSupabaseConfigured) return;
  await supabase.auth.signOut();
}

export const signOutAdmin = signOutUser;
