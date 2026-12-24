import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { getCurrentSession } from '@/lib/auth/session';
import {
  getSessionInactivityTimeoutMs,
  getSessionWarningBeforeLogoutMs,
  isBusinessInactivityManagedPortal,
  resolveAuthorizedPortalPath,
  SESSION_REFRESH_THROTTLE_MS,
} from '@/lib/auth/session-config';
import { handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const session = await getCurrentSession(req);
    if (!session) {
      return NextResponse.json({ user: null }, { status: 200 });
    }

    const db = await getDb();
    let business = null;
    let branch = null;

    if (!session.mustChangePassword && session.businessId) {
      business = await db
        .prepare(
          `SELECT b.id, b.slug, b.name, b.category, b.currency, b.tax_rate, b.service_charge_rate, b.default_closing_time, b.timezone, bp.logo_url
           FROM businesses b
           LEFT JOIN business_profiles bp ON bp.business_id = b.id
           WHERE b.id = ?`
        )
        .get(session.businessId);
    }

    if (!session.mustChangePassword && session.branchId) {
      branch = await db
        .prepare(`SELECT id, name, code, city, state, country, closing_time, timezone FROM branches WHERE id = ?`)
        .get(session.branchId);
    }

    const inactivityTimeoutMs = getSessionInactivityTimeoutMs();
    const sessionPolicy = {
      enforceInactivity: isBusinessInactivityManagedPortal(session.portalType),
      inactivityTimeoutMs,
      warningBeforeLogoutMs: getSessionWarningBeforeLogoutMs(inactivityTimeoutMs),
      refreshThrottleMs: SESSION_REFRESH_THROTTLE_MS,
      expiresAt: session.expiresAt || new Date(Date.now() + inactivityTimeoutMs).toISOString(),
    };

    const authorizedPortal = resolveAuthorizedPortalPath({
      portalType: session.portalType,
      role: session.role,
      riderId: session.riderId,
      mustChangePassword: false,
    });

    return NextResponse.json({
      user: session,
      business,
      branch,
      sessionPolicy,
      requiresPasswordChange: session.mustChangePassword,
      authorizedPortal,
    });
  } catch (err) {
    return handleApiError(err);
  }
}
