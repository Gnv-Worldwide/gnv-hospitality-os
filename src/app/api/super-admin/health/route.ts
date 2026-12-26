import { NextRequest, NextResponse } from 'next/server';
import { PLATFORM_PERMISSIONS, requirePlatformPermission } from '@/lib/auth/platform-rbac';
import { requireSession } from '@/lib/auth/session';
import { evaluateProductionReadiness } from '@/lib/config/production-readiness';
import { getDb, getPgRuntimeRoleDiagnostic, withPlatformAdminTransaction } from '@/lib/db/client';
import { handleApiError } from '@/lib/utils/format';

/**
 * Platform Super Admin authenticated health & production readiness diagnostics.
 * Never returns raw environment secrets, credentials, or stack traces.
 */
export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const db = await getDb();
    const { session: admin } = await requirePlatformPermission(
      session,
      PLATFORM_PERMISSIONS.PLATFORM_HEALTH_VIEW,
      { db }
    );
    if (db.dialect === 'postgres') {
      await withPlatformAdminTransaction(admin.userId, (tx) => tx.prepare('SELECT 1 AS ok').get());
    } else {
      await db.prepare('SELECT 1 AS ok').get();
    }
    const [readiness, databaseRole] = await Promise.all([
      Promise.resolve(evaluateProductionReadiness()),
      getPgRuntimeRoleDiagnostic(),
    ]);

    return NextResponse.json(
      {
        ok: true,
        status: 'healthy',
        dialect: db.dialect,
        service: 'HOSPITALITY OS',
        timestamp: new Date().toISOString(),
        databaseRole: {
          roleName: databaseRole.roleName,
          isSuperuser: databaseRole.isSuperuser,
          hasBypassRls: databaseRole.hasBypassRls,
          inheritEnabled: databaseRole.inheritEnabled,
          memberOfRlsRole: databaseRole.memberOfRlsRole,
          expectedRole: databaseRole.expectedRole,
          restrictedRuntimeCompliant: databaseRole.restrictedRuntimeCompliant,
          enforcementMode: databaseRole.enforcementMode,
          reasons: databaseRole.reasons,
        },
        productionReadiness: {
          verdict: readiness.verdict,
          readyForProductionLaunch: readiness.readyForProductionLaunch,
          readyForRealCustomerPayments: readiness.readyForRealCustomerPayments,
          missingCount: readiness.missingRequired.length,
          missingRequired: readiness.missingRequired,
          warnings: readiness.warnings,
          checks: readiness.checks,
        },
      },
      {
        status: 200,
        headers: {
          'Cache-Control': 'no-store',
        },
      }
    );
  } catch (err) {
    return handleApiError(err);
  }
}
