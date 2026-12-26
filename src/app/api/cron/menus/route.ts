import { NextRequest, NextResponse } from 'next/server';
import { getDb, withPlatformAdminTransaction } from '@/lib/db/client';
import { authorizeCronOrSuperAdmin } from '@/lib/auth/cron';
import { recordAuditLog } from '@/lib/domain/audit';
import { runMenuPublishingSweep } from '@/lib/menu/scheduler';
import { runDepartmentOrderEscalationSweep } from '@/lib/domain/order-workflow';
import { handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const auth = await authorizeCronOrSuperAdmin(req);
    if (!auth.authorized) {
      return NextResponse.json({ error: auth.reason || 'Unauthorized' }, { status: 401 });
    }
    const db = await getDb();
    const summary = await runMenuPublishingSweep(db);
    const escalatedDeptOrdersCount = await runDepartmentOrderEscalationSweep(db);
    const writeMenuAudit = (exec: typeof db) =>
      recordAuditLog(exec, {
        businessId: null,
        actorUserId: null,
        actorName: `Menu Cron (${auth.mode})`,
        action: 'cron_menu_publish_executed',
        entityType: 'scheduler',
        entityId: 'menus',
        newValue: { ...summary, escalatedDeptOrdersCount },
      });
    if (db.dialect === 'postgres') {
      await withPlatformAdminTransaction('gnv_cron_menus', writeMenuAudit);
    } else {
      await writeMenuAudit(db);
    }
    return NextResponse.json({ ok: true, executedBy: auth.mode, ...summary, escalatedDeptOrdersCount });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const auth = await authorizeCronOrSuperAdmin(req);
    if (!auth.authorized) {
      return NextResponse.json({ error: auth.reason || 'Unauthorized' }, { status: 401 });
    }

    const db = await getDb();
    const summary = await runMenuPublishingSweep(db);
    const escalatedDeptOrdersCount = await runDepartmentOrderEscalationSweep(db);
    const writeMenuAudit = (exec: typeof db) =>
      recordAuditLog(exec, {
        businessId: null,
        actorUserId: null,
        actorName: `Menu Cron (${auth.mode})`,
        action: 'cron_menu_publish_executed',
        entityType: 'scheduler',
        entityId: 'menus',
        newValue: { ...summary, escalatedDeptOrdersCount },
      });
    if (db.dialect === 'postgres') {
      await withPlatformAdminTransaction('gnv_cron_menus', writeMenuAudit);
    } else {
      await writeMenuAudit(db);
    }
    return NextResponse.json({ ok: true, executedBy: auth.mode, ...summary, escalatedDeptOrdersCount });
  } catch (err) {
    return handleApiError(err);
  }
}
