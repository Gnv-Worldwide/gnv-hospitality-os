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
import { assignRiderToDelivery, DeliveryAssignmentMode } from '@/lib/domain/delivery';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    requirePermission(session, PERMISSIONS.DELIVERY_MANAGE);
    const body = await parseBoundedJson<Record<string, any>>(req, 16 * 1024);

    if (!body.deliveryId) {
      return NextResponse.json({ error: 'deliveryId is required' }, { status: 400 });
    }

    const result = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      assertNotCeoOperationalWrite(session, 'assign riders to deliveries');
      const deliv = (await tx
        .prepare(`SELECT id, branch_id FROM deliveries WHERE id = ? AND business_id = ?`)
        .get(String(body.deliveryId), session.businessId)) as { id: string; branch_id: string } | undefined;
      if (deliv?.branch_id) {
        await assertBranchAccessOrAlert(session, deliv.branch_id, 'assign rider to delivery', { tx });
      }

      return assignRiderToDelivery(tx, {
        deliveryId: String(body.deliveryId),
        businessId: session.businessId,
        riderId: body.riderId ? String(body.riderId) : null,
        mode: body.mode as DeliveryAssignmentMode | undefined,
        vehicleTypePreference: body.vehicleTypePreference ? String(body.vehicleTypePreference) : undefined,
        actorUserId: session.userId,
        actorName: session.fullName,
        reason: body.reason ? String(body.reason) : undefined,
      });
    });

    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    return handleApiError(err);
  }
}
