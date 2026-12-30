import { NextRequest, NextResponse } from 'next/server';
import { withTenantTransaction } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  assertDepartmentAccessOrAlert,
  assertNotCeoOperationalWrite,
  requireSession,
  requireTenantStaffSession,
} from '@/lib/auth/session';
import { ApprovalRequestType, submitApprovalRequest } from '@/lib/domain/approvals';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);

    const requests = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      return tx
        .prepare(
          `SELECT ar.*, d.name AS department_name
           FROM approval_requests ar
           LEFT JOIN departments d ON d.id = ar.department_id
           WHERE ar.business_id = ? AND ar.requested_by_user_id = ?
           ORDER BY ar.created_at DESC LIMIT 50`
        )
        .all(session.businessId, session.userId);
    });

    return NextResponse.json({ requests });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    const body = await parseBoundedJson<Record<string, unknown>>(req, 16 * 1024);

    const departmentId = String(body.departmentId || session.departmentId || '');
    if (departmentId) {
      await assertDepartmentAccessOrAlert(session, departmentId, 'submit approval request');
    }

    const res = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      assertNotCeoOperationalWrite(session, 'submit staff approval requests (use Approval Centre to review requests)');
      const deptRow = departmentId
        ? ((await tx
            .prepare(`SELECT id, branch_id FROM departments WHERE id = ? AND business_id = ? LIMIT 1`)
            .get(departmentId, session.businessId)) as { id: string; branch_id: string } | undefined)
        : undefined;
      if (departmentId && !deptRow) {
        return { errorStatus: 404, error: 'Department not found for this business' };
      }
      const requestedBranchId = body.branchId ? String(body.branchId).trim() : '';
      const branchId = requestedBranchId || String(deptRow?.branch_id || session.branchId || '').trim();
      if (!branchId) {
        return { errorStatus: 400, error: 'Branch ID is required to submit an approval request' };
      }
      if (deptRow && String(deptRow.branch_id) !== branchId) {
        return { errorStatus: 400, error: 'Selected department does not belong to the requested branch' };
      }
      await assertBranchAccessOrAlert(session, branchId, 'submit approval request', { tx });

      return submitApprovalRequest(tx, {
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
      });
    });

    if (res && typeof res === 'object' && 'errorStatus' in res) {
      return NextResponse.json({ error: (res as { error: string }).error }, { status: Number((res as { errorStatus: number }).errorStatus) });
    }
    return NextResponse.json(res, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
