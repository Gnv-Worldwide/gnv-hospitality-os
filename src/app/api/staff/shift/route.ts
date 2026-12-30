import { NextRequest, NextResponse } from 'next/server';
import { withTenantTransaction } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  assertDepartmentAccessOrAlert,
  assertNotCeoOperationalWrite,
  assertSameBusinessOrAlert,
  requirePermission,
  requireSession,
  requireTenantStaffSession,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { buildShiftSummary, closeShift, getOrCreateOpenShift } from '@/lib/domain/shifts';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    requirePermission(session, PERMISSIONS.SHIFT_OPEN_CLOSE);

    const { searchParams } = new URL(req.url);
    const departmentId = searchParams.get('departmentId') || session.departmentId;
    if (!departmentId) {
      return NextResponse.json({ error: 'Department ID required' }, { status: 400 });
    }
    await assertDepartmentAccessOrAlert(session, departmentId, 'view shift summary');

    const payload = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      const dept = (await tx
        .prepare(`SELECT id, branch_id FROM departments WHERE id = ? AND business_id = ?`)
        .get(departmentId, session.businessId)) as { id: string; branch_id: string } | undefined;
      if (!dept) {
        return { errorStatus: 404, error: 'Department not found' };
      }
      await assertBranchAccessOrAlert(session, dept.branch_id, 'view shift summary', { tx });

      const shift = await getOrCreateOpenShift(tx, {
        businessId: session.businessId,
        branchId: dept.branch_id,
        departmentId: dept.id,
        openedByUserId: session.userId,
      });

      const summary = await buildShiftSummary(tx, shift.id);
      const reports = await tx
        .prepare(
          `SELECT * FROM daily_closing_reports WHERE business_id = ? AND department_id = ? ORDER BY created_at DESC LIMIT 30`
        )
        .all(session.businessId, departmentId);

      return { shift, summary, reports };
    });

    if ('errorStatus' in payload) {
      return NextResponse.json({ error: payload.error }, { status: Number(payload.errorStatus) });
    }
    return NextResponse.json(payload);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    requirePermission(session, PERMISSIONS.SHIFT_OPEN_CLOSE);

    const body = await parseBoundedJson<Record<string, unknown>>(req, 32 * 1024);
    const shiftId = String(body.shiftId || '');
    const result = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      assertNotCeoOperationalWrite(session, 'close or reconcile department shifts');
      const shift = (await tx
        .prepare(`SELECT business_id, branch_id, department_id FROM shifts WHERE id = ? AND business_id = ?`)
        .get(shiftId, session.businessId)) as { business_id: string; branch_id: string; department_id: string } | undefined;

      if (!shift) {
        return { errorStatus: 404, error: 'Shift not found' };
      }

      await assertSameBusinessOrAlert(session, shift.business_id, 'close shift');
      await assertBranchAccessOrAlert(session, shift.branch_id, 'close shift', { tx });
      await assertDepartmentAccessOrAlert(session, shift.department_id, 'close shift');

      return closeShift(tx, {
        shiftId,
        closeType: 'staff_closed',
        closedByUserId: session.userId,
        closedByName: session.fullName,
        declaredCash: body.declaredCash !== undefined ? Number(body.declaredCash) : undefined,
        physicalCounts: (body.physicalCounts as Record<string, number> | undefined) || undefined,
      });
    });

    if (result && typeof result === 'object' && 'errorStatus' in result) {
      return NextResponse.json({ error: (result as { error: string }).error }, { status: Number((result as { errorStatus: number }).errorStatus) });
    }
    return NextResponse.json(result, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
