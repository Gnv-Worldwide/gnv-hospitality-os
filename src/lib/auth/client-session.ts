'use client';

import type { ClientSessionPolicy } from './session-config';

export type ClientAuthCheckResult =
  | {
      status: 'authenticated';
      user: Record<string, unknown>;
      business: Record<string, unknown> | null;
      branch: Record<string, unknown> | null;
      sessionPolicy?: ClientSessionPolicy;
    }
  | { status: 'unauthenticated' }
  | { status: 'transient_error'; httpStatus?: number };

/**
 * Checks `/api/auth/me` without treating transient HTTP 5xx, rate limits, or offline network errors
 * as an expired session. Only HTTP 401 or HTTP 200 `{ user: null }` indicates unauthenticated state.
 */
export async function checkClientAuthMe(): Promise<ClientAuthCheckResult> {
  try {
    const res = await fetch('/api/auth/me', { cache: 'no-store' });
    if (res.status === 401) {
      return { status: 'unauthenticated' };
    }
    if (!res.ok) {
      return { status: 'transient_error', httpStatus: res.status };
    }
    const data = (await res.json()) as {
      user?: Record<string, unknown> | null;
      business?: Record<string, unknown> | null;
      branch?: Record<string, unknown> | null;
      sessionPolicy?: ClientSessionPolicy;
    };
    if (!data || !data.user) {
      return { status: 'unauthenticated' };
    }
    return {
      status: 'authenticated',
      user: data.user,
      business: data.business ?? null,
      branch: data.branch ?? null,
      sessionPolicy: data.sessionPolicy,
    };
  } catch {
    return { status: 'transient_error' };
  }
}

/**
 * Confirms whether an unexpected HTTP 401 from a portal API reflects an actually expired/revoked
 * session rather than a transient error or misrouted check.
 */
export async function confirmSessionStillAuthenticated(): Promise<'valid' | 'invalid' | 'unknown'> {
  const me = await checkClientAuthMe();
  if (me.status === 'authenticated') return 'valid';
  if (me.status === 'unauthenticated') return 'invalid';
  return 'unknown';
}
