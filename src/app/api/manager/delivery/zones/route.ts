import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  getAuthorizedBranchIds,
  requirePermission,
  requireSession,
  requireTenantStaffSession,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { assertBranchOperational } from '@/lib/domain/branches';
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
    const requestedBranchId = searchParams.get('branchId');
    if (requestedBranchId) {
      await assertBranchAccessOrAlert(session, requestedBranchId, 'list branch delivery zones', { tx: db });
    }
    const zonesAll = await listDeliveryZones(db, session.businessId, requestedBranchId, false);
    const scope = getAuthorizedBranchIds(session);
    const zones =
      scope === 'ALL'
        ? zonesAll
        : (zonesAll as Array<Record<string, unknown>>).filter(
            (z) => !z.branch_id || scope.has(String(z.branch_id))
          );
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

    const targetBranchId = String(body.branchId || session.branchId || '');
    await assertBranchAccessOrAlert(session, targetBranchId, 'create delivery zone', { tx: db });
    await assertBranchOperational(db, session.businessId, targetBranchId, 'delivery zone creation', {
      allowTemporarilyClosed: true,
    });

    const zone = await upsertDeliveryZone(db, {
      businessId: session.businessId,
      branchId: targetBranchId,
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

    const zoneId = String(body.id).trim();
    const existingZone = (await db
      .prepare(`SELECT id, branch_id FROM delivery_zones WHERE id = ? AND business_id = ? LIMIT 1`)
      .get(zoneId, session.businessId)) as { id: string; branch_id: string } | undefined;
    if (!existingZone) {
      return NextResponse.json({ error: 'Delivery zone not found' }, { status: 404 });
    }

    // Authorize against the zone's authoritative DB branch first (never trust client-supplied branchId).
    await assertBranchAccessOrAlert(session, existingZone.branch_id, 'update delivery zone', { tx: db });

    const requestedBranchId = body.branchId ? String(body.branchId).trim() : '';
    if (requestedBranchId && requestedBranchId !== existingZone.branch_id) {
      await assertBranchAccessOrAlert(session, requestedBranchId, 'reassign delivery zone branch', { tx: db });
      await assertBranchOperational(db, session.businessId, requestedBranchId, 'delivery zone assignment', {
        allowTemporarilyClosed: true,
      });
    }

    const effectiveBranchId = requestedBranchId || existingZone.branch_id;
    await assertBranchOperational(db, session.businessId, effectiveBranchId, 'delivery zone updates', {
      allowTemporarilyClosed: true,
    });

    const zone = await upsertDeliveryZone(db, {
      id: zoneId,
      businessId: session.businessId,
      branchId: effectiveBranchId,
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
