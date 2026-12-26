import { NextRequest, NextResponse } from 'next/server';
import { withTenantTransaction } from '@/lib/db/client';
import {
  buildSqlBranchFilter,
  hasPermission,
  requireManagementSession,
  requireSession,
  resolveScopedBranchFilter,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { computeCashierDrawerMetrics } from '@/lib/domain/cashier';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    if (
      !hasPermission(session, PERMISSIONS.POS_PAYMENTS_COLLECT) &&
      !hasPermission(session, PERMISSIONS.REPORTS_EXECUTIVE) &&
      !hasPermission(session, PERMISSIONS.INVENTORY_APPROVE)
    ) {
      return NextResponse.json({ error: 'Cashier & audit visibility permission is required.' }, { status: 403 });
    }
    const { searchParams } = new URL(req.url);
    const branchId = searchParams.get('branchId') || null;

    const payload = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      const scope = await resolveScopedBranchFilter(session, branchId, 'view cashier drawers and stock audits', { tx });
      const fCs = buildSqlBranchFilter('cs.branch_id', scope);
      const fSca = buildSqlBranchFilter('sca.branch_id', scope);
      const rows = (await tx
        .prepare(
          `SELECT cs.*, b.name AS branch_name, d.name AS department_name
           FROM cashier_sessions cs
           JOIN branches b ON b.id = cs.branch_id
           JOIN departments d ON d.id = cs.department_id
           WHERE cs.business_id = ? ${fCs.clause}
           ORDER BY cs.opened_at DESC LIMIT 100`
        )
        .all(session.businessId, ...fCs.args)) as Array<Record<string, unknown>>;

      const sessions = await Promise.all(
        rows.map(async (r) => ({
          ...(await computeCashierDrawerMetrics(tx, r)),
          branchName: String(r.branch_name),
          departmentName: String(r.department_name),
        }))
      );

      const stockAudits = await tx
        .prepare(
          `SELECT sca.*, p.name AS product_name, p.unit, b.name AS branch_name, d.name AS department_name
           FROM stock_count_audits sca
           JOIN products p ON p.id = sca.product_id
           JOIN branches b ON b.id = sca.branch_id
           JOIN departments d ON d.id = sca.department_id
           WHERE sca.business_id = ? ${fSca.clause}
           ORDER BY sca.created_at DESC LIMIT 80`
        )
        .all(session.businessId, ...fSca.args);

      return { sessions, stockAudits };
    });

    return NextResponse.json(payload);
  } catch (err) {
    return handleApiError(err);
  }
}
