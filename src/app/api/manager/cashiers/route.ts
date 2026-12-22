import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { requireManagementSession, requireSession } from '@/lib/auth/session';
import { computeCashierDrawerMetrics } from '@/lib/domain/cashier';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    const { searchParams } = new URL(req.url);
    const branchId = searchParams.get('branchId') || null;

    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);
    const rows = (await db
      .prepare(
        `SELECT cs.*, b.name AS branch_name, d.name AS department_name
         FROM cashier_sessions cs
         JOIN branches b ON b.id = cs.branch_id
         JOIN departments d ON d.id = cs.department_id
         WHERE cs.business_id = ? ${branchId ? 'AND cs.branch_id = ?' : ''}
         ORDER BY cs.opened_at DESC LIMIT 100`
      )
      .all(...(branchId ? [session.businessId, branchId] : [session.businessId]))) as Array<Record<string, unknown>>;

    const sessions = await Promise.all(
      rows.map(async (r) => ({
        ...(await computeCashierDrawerMetrics(db, r)),
        branchName: String(r.branch_name),
        departmentName: String(r.department_name),
      }))
    );

    const stockAudits = await db
      .prepare(
        `SELECT sca.*, p.name AS product_name, p.unit, b.name AS branch_name, d.name AS department_name
         FROM stock_count_audits sca
         JOIN products p ON p.id = sca.product_id
         JOIN branches b ON b.id = sca.branch_id
         JOIN departments d ON d.id = sca.department_id
         WHERE sca.business_id = ? ${branchId ? 'AND sca.branch_id = ?' : ''}
         ORDER BY sca.created_at DESC LIMIT 80`
      )
      .all(...(branchId ? [session.businessId, branchId] : [session.businessId]));

    return NextResponse.json({ sessions, stockAudits });
  } catch (err) {
    return handleApiError(err);
  }
}
