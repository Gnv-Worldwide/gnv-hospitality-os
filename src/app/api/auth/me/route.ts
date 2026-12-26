import { NextRequest, NextResponse } from 'next/server';
import { getDb, withPlatformAdminTransaction, withTenantTransaction, type DbClient } from '@/lib/db/client';
import { resolvePlatformAuthority, type PlatformAuthority } from '@/lib/auth/platform-rbac';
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

    let business = null;
    let branch = null;

    if (!session.mustChangePassword && session.businessId) {
      const scopedMeta = await withTenantTransaction(session.businessId, async (tx) => {
        const bizRow = await tx
          .prepare(
            `SELECT b.id, b.slug, b.name, b.category, b.currency, b.tax_rate, b.service_charge_rate, b.default_closing_time, b.timezone, bp.logo_url
             FROM businesses b
             LEFT JOIN business_profiles bp ON bp.business_id = b.id
             WHERE b.id = ?`
          )
          .get(session.businessId);
        const brRow = session.branchId
          ? await tx
              .prepare(`SELECT id, name, code, city, state, country, closing_time, timezone FROM branches WHERE id = ?`)
              .get(session.branchId)
          : null;
        return { bizRow, brRow };
      });
      business = scopedMeta.bizRow || null;
      branch = scopedMeta.brRow || null;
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
      platformRole: session.platformRole,
      role: session.role,
      riderId: session.riderId,
      mustChangePassword: false,
    });

    let requiresMfaEnrollment = false;
    let platformAuthority: {
      userId: string;
      roleId: string;
      roleSlug: string;
      roleName: string;
      hierarchyLevel: number;
      department: string;
      jobTitle: string;
      managingSuperAdminId: string | null;
      canManageCrossTeam: boolean;
      permissions: string[];
      isRootAdmin: boolean;
      isSuperAdmin: boolean;
    } | null = null;
    if (session.portalType === 'platform_admin') {
      const db = await getDb();
      const readPlatformMeta = async (exec: DbClient) => {
        const [mfaRow, auth] = await Promise.all([
          exec
            .prepare(`SELECT totp_enabled FROM platform_mfa_credentials WHERE user_id = ? LIMIT 1`)
            .get(session.userId) as Promise<{ totp_enabled?: number } | undefined>,
          resolvePlatformAuthority(exec, session.userId, { inPlatformTx: true }).catch(() => null),
        ]);
        return { mfaRow, auth };
      };
      const meta =
        db.dialect === 'postgres'
          ? await withPlatformAdminTransaction(session.userId, readPlatformMeta)
          : await readPlatformMeta(db);
      requiresMfaEnrollment = Number(meta.mfaRow?.totp_enabled ?? 0) !== 1 || !session.mfaVerifiedAt;
      if (meta.auth) {
        const a: PlatformAuthority = meta.auth;
        platformAuthority = {
          userId: a.userId,
          roleId: a.roleId,
          roleSlug: a.roleSlug,
          roleName: a.roleName,
          hierarchyLevel: a.hierarchyLevel,
          department: a.department,
          jobTitle: a.jobTitle,
          managingSuperAdminId: a.managingSuperAdminId,
          canManageCrossTeam: a.canManageCrossTeam,
          permissions: a.permissions,
          isRootAdmin: a.isRootAdmin,
          isSuperAdmin: a.isSuperAdmin,
        };
      }
    }

    return NextResponse.json({
      user: session,
      business,
      branch,
      requiresMfaEnrollment,
      platformAuthority,
      sessionPolicy,
      requiresPasswordChange: session.mustChangePassword,
      authorizedPortal,
    });
  } catch (err) {
    return handleApiError(err);
  }
}
