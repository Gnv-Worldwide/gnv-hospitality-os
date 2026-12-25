import { NextRequest, NextResponse } from 'next/server';
import { PLATFORM_PERMISSIONS, requirePlatformPermission } from '@/lib/auth/platform-rbac';
import { requireSession } from '@/lib/auth/session';
import { evaluateProductionReadiness } from '@/lib/config/production-readiness';
import { getDb } from '@/lib/db/client';
import { handleApiError } from '@/lib/utils/format';

/**
 * Platform Super Admin authenticated health & production readiness diagnostics.
 * Never returns raw environment secrets, credentials, or stack traces.
 */
export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const db = await getDb();
    await requirePlatformPermission(session, PLATFORM_PERMISSIONS.PLATFORM_HEALTH_VIEW, { db });
    await db.prepare('SELECT 1 AS ok').get();
    const readiness = evaluateProductionReadiness();

    return NextResponse.json(
      {
        ok: true,
        status: 'healthy',
        dialect: db.dialect,
        service: 'HOSPITALITY OS',
        timestamp: new Date().toISOString(),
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
