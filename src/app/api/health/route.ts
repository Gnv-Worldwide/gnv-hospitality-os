import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { evaluateProductionReadiness } from '@/lib/config/production-readiness';
import { runAutoShiftClosingSweep } from '@/lib/domain/shifts';

export async function GET(req: NextRequest) {
  const db = await getDb();
  await db.prepare('SELECT 1 AS ok').get();
  const runSweep = req.nextUrl.searchParams.get('sweep') === '1';
  const autoClosed = runSweep ? await runAutoShiftClosingSweep(db) : 0;
  const readiness = evaluateProductionReadiness();

  return NextResponse.json(
    {
      ok: true,
      dialect: db.dialect,
      service: 'HOSPITALITY OS',
      timestamp: new Date().toISOString(),
      autoClosedShifts: autoClosed,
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
