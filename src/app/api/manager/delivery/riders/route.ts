import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { requirePermission, requireSession, requireTenantStaffSession } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import {
  listBusinessRiders,
  registerRider,
  updateRiderAdminStatus,
} from '@/lib/domain/delivery';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    requirePermission(session, PERMISSIONS.DELIVERY_MANAGE);
    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);
    const riders = await listBusinessRiders(db, session.businessId, true);
    return NextResponse.json(riders);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    requirePermission(session, PERMISSIONS.DELIVERY_MANAGE);
    const body = await req.json();
    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);

    // Managers may ONLY register business_owned riders for their own business
    const rider = await registerRider(db, {
      riderType: 'business_owned',
      businessId: session.businessId,
      branchId: body.branchId || session.branchId || null,
      fullName: String(body.fullName || ''),
      phone: String(body.phone || ''),
      email: String(body.email || ''),
      password: String(body.password || ''),
      photoUrl: body.photoUrl ? String(body.photoUrl) : '',
      idReference: body.idReference ? String(body.idReference) : '',
      vehicleType: body.vehicleType || 'motorcycle',
      vehiclePlate: body.vehiclePlate ? String(body.vehiclePlate) : '',
      deliveryZoneIds: Array.isArray(body.deliveryZoneIds) ? body.deliveryZoneIds : [],
      emergencyContact: body.emergencyContact ? String(body.emergencyContact) : '',
      maxActiveDeliveries: body.maxActiveDeliveries ? Number(body.maxActiveDeliveries) : 1,
      isApproved: true,
      actorUserId: session.userId,
      actorName: session.fullName,
    });

    return NextResponse.json({ ok: true, rider }, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    requirePermission(session, PERMISSIONS.DELIVERY_MANAGE);
    const body = await req.json();
    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);

    if (!body.riderId) {
      return NextResponse.json({ error: 'riderId is required' }, { status: 400 });
    }

    const rider = await updateRiderAdminStatus(db, {
      riderId: String(body.riderId),
      businessId: session.businessId,
      isSuperAdmin: false,
      accountStatus: body.accountStatus,
      isApproved: body.isApproved,
      availabilityStatus: body.availabilityStatus,
      deliveryZoneIds: Array.isArray(body.deliveryZoneIds) ? body.deliveryZoneIds : undefined,
      maxActiveDeliveries: body.maxActiveDeliveries !== undefined ? Number(body.maxActiveDeliveries) : undefined,
      vehicleType: body.vehicleType,
      vehiclePlate: body.vehiclePlate,
      actorUserId: session.userId,
      actorName: session.fullName,
    });

    return NextResponse.json({ ok: true, rider });
  } catch (err) {
    return handleApiError(err);
  }
}
