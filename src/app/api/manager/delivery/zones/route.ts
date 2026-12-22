import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { requirePermission, requireSession, requireTenantStaffSession } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { listDeliveryZones, upsertDeliveryZone } from '@/lib/domain/delivery';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    requirePermission(session, PERMISSIONS.DELIVERY_MANAGE);
    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);
    const { searchParams } = new URL(req.url);
    const zones = await listDeliveryZones(db, session.businessId, searchParams.get('branchId'), false);
    return NextResponse.json({ zones });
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

    const zone = await upsertDeliveryZone(db, {
      businessId: session.businessId,
      branchId: String(body.branchId || session.branchId || ''),
      name: String(body.name || ''),
      description: body.description ? String(body.description) : '',
      deliveryFee: Number(body.deliveryFee || 0),
      perKmFee: body.perKmFee !== undefined ? Number(body.perKmFee) : 0,
      minOrderAmount: body.minOrderAmount !== undefined ? Number(body.minOrderAmount) : 0,
      freeDeliveryThreshold: body.freeDeliveryThreshold !== undefined ? Number(body.freeDeliveryThreshold) : 0,
      busySurcharge: body.busySurcharge !== undefined ? Number(body.busySurcharge) : 0,
      maxDistanceKm: body.maxDistanceKm !== undefined ? Number(body.maxDistanceKm) : 25,
      estimatedDeliveryMinutes: body.estimatedDeliveryMinutes !== undefined ? Number(body.estimatedDeliveryMinutes) : 40,
      activeDays: Array.isArray(body.activeDays) ? body.activeDays : undefined,
      activeStartTime: body.activeStartTime ? String(body.activeStartTime) : undefined,
      activeEndTime: body.activeEndTime ? String(body.activeEndTime) : undefined,
      isActive: body.isActive !== false,
      actorUserId: session.userId,
      actorName: session.fullName,
    });

    return NextResponse.json({ ok: true, zone }, { status: 201 });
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
    if (!body.id) {
      return NextResponse.json({ error: 'Zone id is required' }, { status: 400 });
    }

    const zone = await upsertDeliveryZone(db, {
      id: String(body.id),
      businessId: session.businessId,
      branchId: String(body.branchId || session.branchId || ''),
      name: String(body.name || ''),
      description: body.description ? String(body.description) : '',
      deliveryFee: Number(body.deliveryFee || 0),
      perKmFee: body.perKmFee !== undefined ? Number(body.perKmFee) : 0,
      minOrderAmount: body.minOrderAmount !== undefined ? Number(body.minOrderAmount) : 0,
      freeDeliveryThreshold: body.freeDeliveryThreshold !== undefined ? Number(body.freeDeliveryThreshold) : 0,
      busySurcharge: body.busySurcharge !== undefined ? Number(body.busySurcharge) : 0,
      maxDistanceKm: body.maxDistanceKm !== undefined ? Number(body.maxDistanceKm) : 25,
      estimatedDeliveryMinutes: body.estimatedDeliveryMinutes !== undefined ? Number(body.estimatedDeliveryMinutes) : 40,
      activeDays: Array.isArray(body.activeDays) ? body.activeDays : undefined,
      activeStartTime: body.activeStartTime ? String(body.activeStartTime) : undefined,
      activeEndTime: body.activeEndTime ? String(body.activeEndTime) : undefined,
      isActive: body.isActive !== false,
      actorUserId: session.userId,
      actorName: session.fullName,
    });

    return NextResponse.json({ ok: true, zone });
  } catch (err) {
    return handleApiError(err);
  }
}
