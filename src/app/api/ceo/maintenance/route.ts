import { NextRequest, NextResponse } from 'next/server';
import { withTenantTransaction } from '@/lib/db/client';
import { requireCeoSession, requireSession, requireTenantStaffSession } from '@/lib/auth/session';
import {
  ceoReviewMaintenanceRequest,
  listMaintenanceRequestsForBusiness,
} from '@/lib/domain/maintenance';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

/**
 * CEO-exclusive Maintenance Approval & Governance endpoint.
 * Strictly requires verified Business Owner / CEO authority via `requireCeoSession`.
 */
export async function GET(req: NextRequest) {
  try {
    const rawSession = requireTenantStaffSession(await requireSession(req));

    const { searchParams } = new URL(req.url);
    const branchId = searchParams.get('branchId') || null;
    const approvalStatus = searchParams.get('approvalStatus') || null;
    const status = searchParams.get('status') || null;
    const urgency = searchParams.get('urgency') || null;

    const payload = await withTenantTransaction(rawSession.businessId, async (tx) => {
      const session = await requireCeoSession(rawSession, tx);
      const [result, branches] = await Promise.all([
        listMaintenanceRequestsForBusiness(tx, {
          businessId: session.businessId,
          allowedBranchIds: null,
          branchId,
          approvalStatus,
          status,
          urgency,
        }),
        tx
          .prepare(
            `SELECT id, name, code, status, is_active
             FROM branches
             WHERE business_id = ? AND COALESCE(status, 'active') != 'archived'
             ORDER BY is_primary DESC, name ASC`
          )
          .all(session.businessId),
      ]);
      return { ...result, branches };
    });

    return NextResponse.json(payload);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const rawSession = requireTenantStaffSession(await requireSession(req));
    const body = await parseBoundedJson<Record<string, unknown>>(req, 16 * 1024);
    const requestId = String(body.id || body.requestId || '').trim();
    const action = String(body.action || '').trim() as
      | 'approve'
      | 'reject'
      | 'request_info'
      | 'approve_budget_revision'
      | 'reject_budget_revision';

    if (
      !requestId ||
      !['approve', 'reject', 'request_info', 'approve_budget_revision', 'reject_budget_revision'].includes(action)
    ) {
      return NextResponse.json(
        { error: 'Valid maintenance request id and CEO review action are required.' },
        { status: 400 }
      );
    }

    const result = await withTenantTransaction(rawSession.businessId, async (tx) => {
      const session = await requireCeoSession(rawSession, tx);
      await assertSubscriptionAccess(tx, session.businessId);
      return ceoReviewMaintenanceRequest(tx, {
        businessId: session.businessId,
        requestId,
        action,
        approvedBudget: body.approvedBudget !== undefined ? Number(body.approvedBudget) : undefined,
        comments: body.comments ? String(body.comments) : body.ceoComments ? String(body.ceoComments) : undefined,
        infoRequestNote: body.infoRequestNote ? String(body.infoRequestNote) : undefined,
        ceoUserId: session.userId,
        ceoName: session.fullName || 'CEO',
      });
    });

    return NextResponse.json(result);
  } catch (err) {
    return handleApiError(err);
  }
}
