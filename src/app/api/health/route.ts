import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';

/**
 * Public service availability & liveness endpoint.
 * Intentionally excludes internal database dialects, security flags, and infrastructure diagnostics.
 * Authorized platform diagnostics live at `/api/super-admin/health`.
 */
export async function GET(_req: NextRequest) {
  try {
    const db = await getDb();
    await db.prepare('SELECT 1 AS ok').get();

    return NextResponse.json(
      {
        ok: true,
        status: 'healthy',
        service: 'HOSPITALITY OS',
        timestamp: new Date().toISOString(),
      },
      {
        status: 200,
        headers: {
          'Cache-Control': 'no-store',
        },
      }
    );
  } catch {
    return NextResponse.json(
      {
        ok: false,
        status: 'unhealthy',
        service: 'HOSPITALITY OS',
        timestamp: new Date().toISOString(),
      },
      {
        status: 503,
        headers: {
          'Cache-Control': 'no-store',
        },
      }
    );
  }
}
