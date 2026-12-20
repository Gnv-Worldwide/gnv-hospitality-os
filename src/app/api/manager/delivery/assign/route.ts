import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { requirePermission, requireSession, requireTenantStaffSession } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { assignRiderToDelivery, DeliveryAssignmentMode } from '@/lib/domain/delivery';
import { handleApiError } from '@/lib/utils/format';

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    requirePermission(session, PERMISSIONS.DELIVERY_MANAGE);
    const body = await req.json();
    const db = await getDb();

    if (!body.deliveryId) {
      return NextResponse.json({ error: 'deliveryId is required' }, { status: 400 });
    }

    const result = await assignRiderToDelivery(db, {
      deliveryId: String(body.deliveryId),
      businessId: session.businessId,
      riderId: body.riderId ? String(body.riderId) : null,
      mode: body.mode as DeliveryAssignmentMode | undefined,
      vehicleTypePreference: body.vehicleTypePreference ? String(body.vehicleTypePreference) : undefined,
      actorUserId: session.userId,
      actorName: session.fullName,
      reason: body.reason ? String(body.reason) : undefined,
    });

    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    return handleApiError(err);
  }
}
