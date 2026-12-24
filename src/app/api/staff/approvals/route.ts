import { NextRequest, NextResponse } from 'next/server';
import { getDb, withTransaction } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  assertDepartmentAccessOrAlert,
  requireSession,
  requireTenantStaffSession,
} from '@/lib/auth/session';
import { ApprovalRequestType, submitApprovalRequest } from '@/lib/domain/approvals';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);

    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);
    const requests = await db
      .prepare(
        `SELECT ar.*, d.name AS department_name
         FROM approval_requests ar
         LEFT JOIN departments d ON d.id = ar.department_id
         WHERE ar.business_id = ? AND ar.requested_by_user_id = ?
         ORDER BY ar.created_at DESC LIMIT 50`
      )
      .all(session.businessId, session.userId);

    return NextResponse.json({ requests });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    const body = await req.json();

    const departmentId = String(body.departmentId || session.departmentId || '');
    if (departmentId) {
      await assertDepartmentAccessOrAlert(session, departmentId, 'submit approval request');
    }

    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);
    const deptRow = departmentId
      ? ((await db
          .prepare(`SELECT id, branch_id FROM departments WHERE id = ? AND business_id = ? LIMIT 1`)
          .get(departmentId, session.businessId)) as { id: string; branch_id: string } | undefined)
      : undefined;
    if (departmentId && !deptRow) {
      return NextResponse.json({ error: 'Department not found for this business' }, { status: 404 });
    }
    const requestedBranchId = body.branchId ? String(body.branchId).trim() : '';
    const branchId = requestedBranchId || String(deptRow?.branch_id || session.branchId || '').trim();
    if (!branchId) {
      return NextResponse.json({ error: 'Branch ID is required to submit an approval request' }, { status: 400 });
    }
    if (deptRow && String(deptRow.branch_id) !== branchId) {
      return NextResponse.json(
        { error: 'Selected department does not belong to the requested branch' },
        { status: 400 }
      );
    }
    await assertBranchAccessOrAlert(session, branchId, 'submit approval request', { tx: db });

    const res = await withTransaction((tx) =>
      submitApprovalRequest(tx, {
        businessId: session.businessId,
        branchId,
        departmentId: departmentId || null,
        requestedByUserId: session.userId,
        requestedByName: session.fullName,
        requestType: String(body.requestType) as ApprovalRequestType,
        entityType: String(body.entityType || 'product'),
        entityId: String(body.entityId || ''),
        payload: (body.payload as Record<string, unknown>) || {},
        reason: String(body.reason || ''),
      })
    );

    return NextResponse.json(res, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
