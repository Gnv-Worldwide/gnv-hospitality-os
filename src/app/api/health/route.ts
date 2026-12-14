import { NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { runAutoShiftClosingSweep } from '@/lib/domain/shifts';

export async function GET() {
  const db = await getDb();
  const autoClosed = await runAutoShiftClosingSweep(db);
  return NextResponse.json({
    ok: true,
    dialect: db.dialect,
    service: 'HOSPITALITY OS',
    timestamp: new Date().toISOString(),
    autoClosedShifts: autoClosed,
  });
}
