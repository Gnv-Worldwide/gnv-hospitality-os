import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  getAuthorizedBranchIds,
  requirePermission,
  requireSession,
  requireTenantStaffSession,
  resolveScopedBranchFilter,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { assertBranchOperational } from '@/lib/domain/branches';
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
    const { searchParams } = new URL(req.url);
    const branchFilter = await resolveScopedBranchFilter(
      session,
      searchParams.get('branchId'),
      'list business delivery riders',
      { allowCentralAccounting: false }
    );
    const riders = await listBusinessRiders(
      db,
      session.businessId,
      true,
      branchFilter.allBranches ? null : branchFilter.branchIds
    );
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

    const targetBranchId = body.branchId ? String(body.branchId).trim() : session.branchId;
    if (!targetBranchId) {
      return NextResponse.json(
        { error: 'Branch selection is required to register a rider.' },
        { status: 400 }
      );
    }
    await assertBranchAccessOrAlert(session, targetBranchId, 'register business rider', { tx: db });
    await assertBranchOperational(db, session.businessId, targetBranchId, 'rider registration', {
      allowTemporarilyClosed: true,
    });

    // Managers may ONLY register business_owned riders for their own business
    const rider = await registerRider(db, {
      riderType: 'business_owned',
      businessId: session.businessId,
      branchId: targetBranchId || null,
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

    const currentRider = (await db
      .prepare(`SELECT id, branch_id FROM riders WHERE id = ? AND business_id = ?`)
      .get(String(body.riderId), session.businessId)) as { id: string; branch_id: string | null } | undefined;
    if (!currentRider) {
      return NextResponse.json({ error: 'Rider not found for this business' }, { status: 404 });
    }
    if (currentRider.branch_id) {
      await assertBranchAccessOrAlert(session, String(currentRider.branch_id), 'update rider status', { tx: db });
    } else if (getAuthorizedBranchIds(session) !== 'ALL') {
      return NextResponse.json(
        { error: 'Company-wide riders without a branch assignment can only be managed by executive management.' },
        { status: 403 }
      );
    }
    if (body.branchId) {
      const targetBranchId = String(body.branchId).trim();
      await assertBranchAccessOrAlert(session, targetBranchId, 'transfer rider branch', { tx: db });
      await assertBranchOperational(db, session.businessId, targetBranchId, 'rider branch assignment', {
        allowTemporarilyClosed: true,
      });
    }

    const rider = await updateRiderAdminStatus(db, {
      riderId: String(body.riderId),
      businessId: session.businessId,
      isSuperAdmin: false,
      branchId: body.branchId ? String(body.branchId).trim() : undefined,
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
