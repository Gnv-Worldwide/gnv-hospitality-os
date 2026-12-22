import { NextRequest, NextResponse } from 'next/server';
import { getDb, withTransaction } from '@/lib/db/client';
import {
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
          .prepare(`SELECT branch_id FROM departments WHERE id = ?`)
          .get(departmentId)) as { branch_id: string } | undefined)
      : undefined;
    const branchId = String(body.branchId || session.branchId || deptRow?.branch_id || '');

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
