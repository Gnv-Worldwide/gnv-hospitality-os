import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { evaluateProductionReadiness } from '@/lib/config/production-readiness';

export async function GET(_req: NextRequest) {
  const db = await getDb();
  await db.prepare('SELECT 1 AS ok').get();
  const readiness = evaluateProductionReadiness();

  return NextResponse.json(
    {
      ok: true,
      dialect: db.dialect,
      service: 'HOSPITALITY OS',
      timestamp: new Date().toISOString(),
      autoClosedShifts: 0,
      productionReadiness: {
        verdict: readiness.verdict,
        readyForProductionLaunch: readiness.readyForProductionLaunch,
        readyForRealCustomerPayments: readiness.readyForRealCustomerPayments,
        missingCount: readiness.missingRequired.length,
        checks: readiness.checks,
      },
    },
    {
      headers: {
        'Cache-Control': 'no-store',
      },
    }
  );
}
