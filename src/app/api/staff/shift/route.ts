import { NextRequest, NextResponse } from 'next/server';
import { getDb, withTransaction } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  assertDepartmentAccessOrAlert,
  assertSameBusinessOrAlert,
  requirePermission,
  requireSession,
  requireTenantStaffSession,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { buildShiftSummary, closeShift, getOrCreateOpenShift } from '@/lib/domain/shifts';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError } from '@/lib/utils/format';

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

    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);
    const dept = (await db
      .prepare(`SELECT id, branch_id FROM departments WHERE id = ? AND business_id = ?`)
      .get(departmentId, session.businessId)) as { id: string; branch_id: string } | undefined;
    if (!dept) {
      return NextResponse.json({ error: 'Department not found' }, { status: 404 });
    }
    await assertBranchAccessOrAlert(session, dept.branch_id, 'view shift summary', { tx: db });

    const shift = await getOrCreateOpenShift(db, {
      businessId: session.businessId,
      branchId: dept.branch_id,
      departmentId: dept.id,
      openedByUserId: session.userId,
    });

    const summary = await buildShiftSummary(db, shift.id);
    const reports = await db
      .prepare(
        `SELECT * FROM daily_closing_reports WHERE business_id = ? AND department_id = ? ORDER BY created_at DESC LIMIT 30`
      )
      .all(session.businessId, departmentId);

    return NextResponse.json({ shift, summary, reports });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    requirePermission(session, PERMISSIONS.SHIFT_OPEN_CLOSE);

    const body = await req.json();
    const shiftId = String(body.shiftId || '');
    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);
    const shift = (await db
      .prepare(`SELECT business_id, branch_id, department_id FROM shifts WHERE id = ? AND business_id = ?`)
      .get(shiftId, session.businessId)) as { business_id: string; branch_id: string; department_id: string } | undefined;

    if (!shift) {
      return NextResponse.json({ error: 'Shift not found' }, { status: 404 });
    }

    await assertSameBusinessOrAlert(session, shift.business_id, 'close shift');
    await assertBranchAccessOrAlert(session, shift.branch_id, 'close shift', { tx: db });
    await assertDepartmentAccessOrAlert(session, shift.department_id, 'close shift');

    const result = await withTransaction((tx) =>
      closeShift(tx, {
        shiftId,
        closeType: 'staff_closed',
        closedByUserId: session.userId,
        closedByName: session.fullName,
        declaredCash: body.declaredCash !== undefined ? Number(body.declaredCash) : undefined,
        physicalCounts: body.physicalCounts || undefined,
      })
    );

    return NextResponse.json(result, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
