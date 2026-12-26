import { NextRequest, NextResponse } from 'next/server';
import { getDb, withPlatformAdminTransaction } from '@/lib/db/client';
import { authorizeCronOrSuperAdmin } from '@/lib/auth/cron';
import { recordAuditLog } from '@/lib/domain/audit';
import { runDepartmentOrderEscalationSweep } from '@/lib/domain/order-workflow';
import { handleApiError } from '@/lib/utils/format';

async function executeSweep(req: NextRequest) {
  const auth = await authorizeCronOrSuperAdmin(req);
  if (!auth.authorized) {
    return NextResponse.json({ error: auth.reason || 'Unauthorized' }, { status: 401 });
  }
  const db = await getDb();
  const escalatedCount = await runDepartmentOrderEscalationSweep(db);
  const writeEscAudit = (exec: typeof db) =>
    recordAuditLog(exec, {
      businessId: null,
      actorUserId: null,
      actorName: `Order Escalation Cron (${auth.mode})`,
      action: 'cron_orders_escalation_executed',
      entityType: 'cron_job',
      entityId: 'orders-escalation',
      newValue: { escalatedCount },
    });
  if (db.dialect === 'postgres') {
    await withPlatformAdminTransaction('gnv_cron_orders_escalation', writeEscAudit);
  } else {
    await writeEscAudit(db);
  }
  return NextResponse.json({
    ok: true,
    executedBy: auth.mode,
    escalatedCount,
    executedAt: new Date().toISOString(),
  });
}

export async function GET(req: NextRequest) {
  try {
    return await executeSweep(req);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    return await executeSweep(req);
  } catch (err) {
    return handleApiError(err);
  }
}
