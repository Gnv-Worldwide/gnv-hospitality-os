import { NextRequest, NextResponse } from 'next/server';
import { withTenantTransaction } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  assertNotCeoOperationalWrite,
  requirePermission,
  requireSession,
  requireTenantStaffSession,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { resolveDeliveryIssue } from '@/lib/domain/delivery';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    requirePermission(session, PERMISSIONS.DELIVERY_MANAGE);
    const { id } = await context.params;
    const body = await parseBoundedJson<Record<string, any>>(req, 16 * 1024);

    const result = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      assertNotCeoOperationalWrite(session, 'resolve operational delivery issues');
      const issueRow = (await tx
        .prepare(
          `SELECT di.id, d.branch_id
           FROM delivery_issues di
           JOIN deliveries d ON d.id = di.delivery_id
           WHERE di.id = ? AND di.business_id = ?`
        )
        .get(id, session.businessId)) as { id: string; branch_id: string } | undefined;
      if (issueRow?.branch_id) {
        await assertBranchAccessOrAlert(session, issueRow.branch_id, 'resolve delivery issue', { tx });
      }

      return resolveDeliveryIssue(tx, {
        issueId: id,
        businessId: session.businessId,
        actorUserId: session.userId,
        actorName: session.fullName,
        status: body.status || 'resolved',
        resolutionNotes: String(body.resolutionNotes || ''),
        newRiderId: body.newRiderId ? String(body.newRiderId) : undefined,
      });
    });

    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    return handleApiError(err);
  }
}
