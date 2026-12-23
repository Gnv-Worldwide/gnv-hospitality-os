import { NextRequest, NextResponse } from 'next/server';
import {
  refreshActiveSession,
  SESSION_COOKIE_NAME,
  sessionCookieOptions,
} from '@/lib/auth/session';
import {
  getSessionInactivityTimeoutMs,
  getSessionWarningBeforeLogoutMs,
  isBusinessInactivityManagedPortal,
  SESSION_REFRESH_THROTTLE_MS,
} from '@/lib/auth/session-config';
import { handleApiError } from '@/lib/utils/format';

/**
 * Slides an active, valid, unrevoked user session forward by the inactivity timeout window.
 * Never extends expired, revoked, or invalid sessions (fails closed with HTTP 401).
 */
export async function POST(req: NextRequest) {
  try {
    const refreshed = await refreshActiveSession(req);
    if (!refreshed) {
      return NextResponse.json(
        { error: 'Session expired or revoked. Please sign in again.', code: 'SESSION_EXPIRED' },
        { status: 401 }
      );
    }

    const inactivityTimeoutMs = getSessionInactivityTimeoutMs();
    const res = NextResponse.json({
      ok: true,
      expiresAt: refreshed.expiresAt,
      sessionPolicy: {
        enforceInactivity: isBusinessInactivityManagedPortal(refreshed.session.portalType),
        inactivityTimeoutMs,
        warningBeforeLogoutMs: getSessionWarningBeforeLogoutMs(inactivityTimeoutMs),
        refreshThrottleMs: SESSION_REFRESH_THROTTLE_MS,
        expiresAt: refreshed.expiresAt,
      },
    });
    res.cookies.set(SESSION_COOKIE_NAME, refreshed.signedCookie, sessionCookieOptions(req));
    return res;
  } catch (err) {
    return handleApiError(err);
  }
}
