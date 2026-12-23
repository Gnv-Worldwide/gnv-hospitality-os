import { NextRequest, NextResponse } from 'next/server';
import { getDb, withTenantTransaction } from '@/lib/db/client';
import {
  assertDepartmentAccessOrAlert,
  assertSameBusinessOrAlert,
  requireSession,
  requireTenantStaffSession,
} from '@/lib/auth/session';
import {
  isCentralAccountingAuthority,
  isCompanyWideManagementRole,
} from '@/lib/auth/permissions';
import {
  closeCashierSession,
  computeCashierDrawerMetrics,
  openCashierSession,
  recordCashierDrawerExpense,
} from '@/lib/domain/cashier';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    const { searchParams } = new URL(req.url);
    const departmentId = searchParams.get('departmentId') || session.departmentId;

    if (!departmentId) {
      return NextResponse.json({ error: 'Department ID required' }, { status: 400 });
    }

    const db = await getDb();
    const dept = (await db
      .prepare(`SELECT id, business_id, branch_id FROM departments WHERE id = ?`)
      .get(departmentId)) as { id: string; business_id: string; branch_id: string } | undefined;
    if (!dept) {
      return NextResponse.json({ error: 'Department not found' }, { status: 404 });
    }
    await assertSameBusinessOrAlert(session, String(dept.business_id), 'view cashier drawer');
    const isCompanyWide = isCompanyWideManagementRole(session) || isCentralAccountingAuthority(session);
    if (!isCompanyWide && (!session.branchId || String(dept.branch_id) !== session.branchId)) {
      return NextResponse.json({ error: 'Cross-branch cashier access is prohibited.' }, { status: 403 });
    }
    await assertDepartmentAccessOrAlert(session, departmentId, 'view cashier drawer');

    const result = await withTenantTransaction(session.businessId, async (tx) => {
      const openRow = (await tx
        .prepare(
          `SELECT * FROM cashier_sessions
           WHERE business_id = ? AND department_id = ? AND cashier_user_id = ? AND status = 'open'
           ORDER BY opened_at DESC LIMIT 1`
        )
        .get(session.businessId, departmentId, session.userId)) as Record<string, unknown> | undefined;

      const historyRows = (await tx
        .prepare(
          `SELECT * FROM cashier_sessions
           WHERE business_id = ? AND department_id = ? AND cashier_user_id = ?
           ORDER BY opened_at DESC LIMIT 20`
        )
        .all(session.businessId, departmentId, session.userId)) as Array<Record<string, unknown>>;

      return {
        activeDrawer: openRow ? await computeCashierDrawerMetrics(tx, openRow) : null,
        history: await Promise.all(historyRows.map((r) => computeCashierDrawerMetrics(tx, r))),
      };
    });

    return NextResponse.json(result);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    const body = await req.json();
    const action = String(body.action || 'open');
    const departmentId = String(body.departmentId || session.departmentId || '');

    if (!departmentId) {
      return NextResponse.json({ error: 'Department ID required' }, { status: 400 });
    }

    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);
    const dept = (await db
      .prepare(`SELECT id, business_id, branch_id FROM departments WHERE id = ?`)
      .get(departmentId)) as { id: string; business_id: string; branch_id: string } | undefined;
    if (!dept) {
      return NextResponse.json({ error: 'Department not found' }, { status: 404 });
    }
    await assertSameBusinessOrAlert(session, String(dept.business_id), `cashier drawer ${action}`);
    const isCompanyWide = isCompanyWideManagementRole(session) || isCentralAccountingAuthority(session);
    if (!isCompanyWide && (!session.branchId || String(dept.branch_id) !== session.branchId)) {
      return NextResponse.json({ error: 'Cross-branch cashier operation is prohibited.' }, { status: 403 });
    }
    await assertDepartmentAccessOrAlert(session, departmentId, `cashier drawer ${action}`);

    if (action === 'open') {
      const result = await withTenantTransaction(session.businessId, (tx) =>
        openCashierSession(tx, {
          businessId: session.businessId,
          branchId: dept.branch_id,
          departmentId: dept.id,
          cashierUserId: session.userId,
          cashierName: session.fullName,
          openingCash: Number(body.openingCash || 0),
        })
      );
      return NextResponse.json({ drawer: result }, { status: 201 });
    }

    if (action === 'expense') {
      const expId = await withTenantTransaction(session.businessId, (tx) =>
        recordCashierDrawerExpense(tx, {
          businessId: session.businessId,
          branchId: dept.branch_id,
          departmentId: dept.id,
          cashierSessionId: String(body.cashierSessionId || ''),
          cashierUserId: session.userId,
          cashierName: session.fullName,
          category: String(body.category || 'Drawer Payout'),
          description: String(body.description || ''),
          amount: Number(body.amount || 0),
        })
      );
      return NextResponse.json({ expenseId: expId }, { status: 201 });
    }

    if (action === 'close') {
      const closed = await withTenantTransaction(session.businessId, (tx) =>
        closeCashierSession(tx, {
          businessId: session.businessId,
          cashierSessionId: String(body.cashierSessionId || ''),
          closedByUserId: session.userId,
          closedByName: session.fullName,
          actualCash: Number(body.actualCash ?? 0),
          notes: String(body.notes || ''),
        })
      );
      return NextResponse.json({ drawer: closed });
    }

    return NextResponse.json({ error: 'Invalid cashier action' }, { status: 400 });
  } catch (err) {
    return handleApiError(err);
  }
}
