import { NextRequest, NextResponse } from 'next/server';
import { getDb, withTransaction } from '@/lib/db/client';
import {
  assertDepartmentAccessOrAlert,
  requireSession,
  requireTenantStaffSession,
} from '@/lib/auth/session';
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
    await assertDepartmentAccessOrAlert(session, departmentId, 'view cashier drawer');

    const db = await getDb();
    const openRow = (await db
      .prepare(
        `SELECT * FROM cashier_sessions
         WHERE business_id = ? AND department_id = ? AND cashier_user_id = ? AND status = 'open'
         ORDER BY opened_at DESC LIMIT 1`
      )
      .get(session.businessId, departmentId, session.userId)) as Record<string, unknown> | undefined;

    const historyRows = (await db
      .prepare(
        `SELECT * FROM cashier_sessions
         WHERE business_id = ? AND department_id = ? AND cashier_user_id = ?
         ORDER BY opened_at DESC LIMIT 20`
      )
      .all(session.businessId, departmentId, session.userId)) as Array<Record<string, unknown>>;

    return NextResponse.json({
      activeDrawer: openRow ? await computeCashierDrawerMetrics(db, openRow) : null,
      history: await Promise.all(historyRows.map((r) => computeCashierDrawerMetrics(db, r))),
    });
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
    await assertDepartmentAccessOrAlert(session, departmentId, `cashier drawer ${action}`);

    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);
    const dept = (await db
      .prepare(`SELECT id, branch_id FROM departments WHERE id = ? AND business_id = ?`)
      .get(departmentId, session.businessId)) as { id: string; branch_id: string } | undefined;
    if (!dept) {
      return NextResponse.json({ error: 'Department not found' }, { status: 404 });
    }

    if (action === 'open') {
      const result = await withTransaction((tx) =>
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
      const expId = await withTransaction((tx) =>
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
      const closed = await withTransaction((tx) =>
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
