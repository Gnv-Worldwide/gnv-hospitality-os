/**
 * Centralized authentication session & inactivity timeout configuration.
 * All business user roles (owner, CEO, manager, accountant, receptionist, cashier, kitchen, bar, waiter, rider)
 * share one uniform inactivity timeout policy.
 */

export const DEFAULT_SESSION_INACTIVITY_TIMEOUT_SECONDS = 300; // 5 minutes
export const DEFAULT_SESSION_INACTIVITY_TIMEOUT_MS = DEFAULT_SESSION_INACTIVITY_TIMEOUT_SECONDS * 1000;
export const DEFAULT_SESSION_WARNING_BEFORE_LOGOUT_SECONDS = 60; // 60 seconds warning before logout
export const DEFAULT_SESSION_WARNING_BEFORE_LOGOUT_MS =
  DEFAULT_SESSION_WARNING_BEFORE_LOGOUT_SECONDS * 1000;
export const PLATFORM_SESSION_IDLE_TIMEOUT_MS = 15 * 60 * 1000; // 15 minutes idle limit for GNV platform staff
export const PLATFORM_SESSION_ABSOLUTE_TTL_MS = 8 * 3600 * 1000; // 8-hour hard re-auth cap for platform admins
export const SESSION_REFRESH_THROTTLE_MS = 30_000; // Max 1 server refresh call every 30s of active usage
export const SESSION_COOKIE_MAX_AGE_SECONDS = 72 * 3600; // Long transport cookie TTL; idle enforcement is sliding

export type PortalAccountType = 'customer' | 'staff' | 'ceo' | 'platform_admin';

/**
 * Resolves the uniform inactivity timeout (in ms) from central environment config,
 * defaulting to exactly 5 minutes (300,000 ms).
 */
export function getSessionInactivityTimeoutMs(): number {
  const publicRaw = process.env.NEXT_PUBLIC_SESSION_INACTIVITY_TIMEOUT_SECONDS;
  const serverRaw =
    typeof window === 'undefined' ? process.env.SESSION_INACTIVITY_TIMEOUT_SECONDS : undefined;
  const raw = (publicRaw || serverRaw || '').trim();
  if (!raw) {
    return DEFAULT_SESSION_INACTIVITY_TIMEOUT_MS;
  }
  const parsedSeconds = Number(raw);
  if (!Number.isFinite(parsedSeconds) || parsedSeconds < 30 || parsedSeconds > 86_400) {
    return DEFAULT_SESSION_INACTIVITY_TIMEOUT_MS;
  }
  return Math.round(parsedSeconds) * 1000;
}

/**
 * Resolves how many milliseconds before timeout the inactivity warning is shown (default 60s).
 */
export function getSessionWarningBeforeLogoutMs(
  timeoutMs: number = getSessionInactivityTimeoutMs()
): number {
  return Math.min(DEFAULT_SESSION_WARNING_BEFORE_LOGOUT_MS, Math.max(5_000, Math.floor(timeoutMs / 2)));
}

/**
 * All hospitality business portals (CEO/Owner, Managers, Accountants, Receptionists, Staff, Riders)
 * share the unified 5-minute inactivity timeout policy.
 */
export function isBusinessInactivityManagedPortal(portalType: string | null | undefined): boolean {
  return portalType === 'ceo' || portalType === 'staff';
}

export interface ClientSessionPolicy {
  enforceInactivity: boolean;
  inactivityTimeoutMs: number;
  warningBeforeLogoutMs: number;
  refreshThrottleMs: number;
  expiresAt: string;
}

/**
 * Resolves the canonical landing portal path for an authenticated user across client portals.
 */
export function resolveAuthorizedPortalPath(user: {
  portalType?: string | null;
  platformRole?: string | null;
  role?: string | null;
  riderId?: string | null;
  mustChangePassword?: boolean | number | null;
}): string {
  if (Boolean(user.mustChangePassword)) return '/change-password';
  if (user.portalType === 'platform_admin') {
    if (user.platformRole === 'root_admin') return '/root-control';
    if (user.platformRole && user.platformRole !== 'super_admin') return '/gnv-staff';
    return '/super-admin';
  }
  if (user.role === 'rider' || user.riderId) return '/rider';
  if (user.portalType === 'ceo' && user.role === 'ceo') return '/ceo';
  if (
    user.role === 'manager' ||
    user.role === 'branch_manager' ||
    user.role === 'delivery_manager'
  ) {
    return '/manager';
  }
  if (user.role === 'accountant') return '/accountant';
  if (user.portalType === 'staff') return '/staff';
  return '/customer';
}
