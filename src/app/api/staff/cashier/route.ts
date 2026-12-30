import { NextRequest, NextResponse } from 'next/server';
import { withTenantTransaction } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  assertDepartmentAccessOrAlert,
  assertNotCeoOperationalWrite,
  assertSameBusinessOrAlert,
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
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    const { searchParams } = new URL(req.url);
    const departmentId = searchParams.get('departmentId') || session.departmentId;

    if (!departmentId) {
      return NextResponse.json({ error: 'Department ID required' }, { status: 400 });
    }

    const result = await withTenantTransaction(session.businessId, async (tx) => {
      const dept = (await tx
        .prepare(`SELECT id, business_id, branch_id FROM departments WHERE id = ?`)
        .get(departmentId)) as { id: string; business_id: string; branch_id: string } | undefined;
      if (!dept) {
        return { status: 404 as const, body: { error: 'Department not found' } };
      }
      await assertSameBusinessOrAlert(session, String(dept.business_id), 'view cashier drawer');
      await assertBranchAccessOrAlert(session, String(dept.branch_id), 'view cashier drawer', {
        allowCentralAccounting: true,
        tx,
      });
      await assertDepartmentAccessOrAlert(session, departmentId, 'view cashier drawer');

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
        status: 200 as const,
        body: {
          activeDrawer: openRow ? await computeCashierDrawerMetrics(tx, openRow) : null,
          history: await Promise.all(historyRows.map((r) => computeCashierDrawerMetrics(tx, r))),
        },
      };
    });

    return NextResponse.json(result.body, { status: result.status });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    const body = await parseBoundedJson<Record<string, any>>(req, 16 * 1024);
    const action = String(body.action || 'open');
    const departmentId = String(body.departmentId || session.departmentId || '');

    if (!departmentId) {
      return NextResponse.json({ error: 'Department ID required' }, { status: 400 });
    }

    const result = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      assertNotCeoOperationalWrite(session, 'open/close cashier drawers or process drawer payouts');
      const dept = (await tx
        .prepare(`SELECT id, business_id, branch_id FROM departments WHERE id = ?`)
        .get(departmentId)) as { id: string; business_id: string; branch_id: string } | undefined;
      if (!dept) {
        return { status: 404 as const, body: { error: 'Department not found' } };
      }
      await assertSameBusinessOrAlert(session, String(dept.business_id), `cashier drawer ${action}`);
      await assertBranchAccessOrAlert(session, String(dept.branch_id), `cashier drawer ${action}`, {
        allowCentralAccounting: true,
        tx,
      });
      await assertDepartmentAccessOrAlert(session, departmentId, `cashier drawer ${action}`);

      if (action === 'open') {
        const opened = await openCashierSession(tx, {
          businessId: session.businessId,
          branchId: dept.branch_id,
          departmentId: dept.id,
          cashierUserId: session.userId,
          cashierName: session.fullName,
          openingCash: Number(body.openingCash || 0),
        });
        return { status: 201 as const, body: { drawer: opened } };
      }

      if (action === 'expense') {
        const expId = await recordCashierDrawerExpense(tx, {
          businessId: session.businessId,
          branchId: dept.branch_id,
          departmentId: dept.id,
          cashierSessionId: String(body.cashierSessionId || ''),
          cashierUserId: session.userId,
          cashierName: session.fullName,
          category: String(body.category || 'Drawer Payout'),
          description: String(body.description || ''),
          amount: Number(body.amount || 0),
        });
        return { status: 201 as const, body: { expenseId: expId } };
      }

      if (action === 'close') {
        const closed = await closeCashierSession(tx, {
          businessId: session.businessId,
          cashierSessionId: String(body.cashierSessionId || ''),
          branchId: dept.branch_id,
          departmentId: dept.id,
          closedByUserId: session.userId,
          closedByName: session.fullName,
          actualCash: Number(body.actualCash ?? 0),
          notes: String(body.notes || ''),
        });
        return { status: 200 as const, body: { drawer: closed } };
      }

      return { status: 400 as const, body: { error: 'Invalid cashier action' } };
    });

    return NextResponse.json(result.body, { status: result.status });
  } catch (err) {
    return handleApiError(err);
  }
}
