import { NextRequest, NextResponse } from 'next/server';
import { withTenantTransaction } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  assertNotCeoOperationalWrite,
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
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    requirePermission(session, PERMISSIONS.DELIVERY_MANAGE);
    const { searchParams } = new URL(req.url);
    const riders = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      const branchFilter = await resolveScopedBranchFilter(
        session,
        searchParams.get('branchId'),
        'list business delivery riders',
        { allowCentralAccounting: false, tx }
      );
      return listBusinessRiders(
        tx,
        session.businessId,
        true,
        branchFilter.allBranches ? null : branchFilter.branchIds
      );
    });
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
    const body = await parseBoundedJson<Record<string, any>>(req, 16 * 1024);

    const targetBranchId = body.branchId ? String(body.branchId).trim() : session.branchId;
    if (!targetBranchId) {
      return NextResponse.json(
        { error: 'Branch selection is required to register a rider.' },
        { status: 400 }
      );
    }

    const rider = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      assertNotCeoOperationalWrite(session, 'register delivery riders');
      await assertBranchAccessOrAlert(session, targetBranchId, 'register business rider', { tx });
      await assertBranchOperational(tx, session.businessId, targetBranchId, 'rider registration', {
        allowTemporarilyClosed: true,
      });

      // Managers may ONLY register business_owned riders for their own business
      return registerRider(tx, {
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
    const body = await parseBoundedJson<Record<string, any>>(req, 16 * 1024);

    if (!body.riderId) {
      return NextResponse.json({ error: 'riderId is required' }, { status: 400 });
    }

    const outcome = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      assertNotCeoOperationalWrite(session, 'modify delivery rider assignments or status');
      const currentRider = (await tx
        .prepare(`SELECT id, branch_id FROM riders WHERE id = ? AND business_id = ?`)
        .get(String(body.riderId), session.businessId)) as { id: string; branch_id: string | null } | undefined;
      if (!currentRider) {
        return { status: 404 as const, body: { error: 'Rider not found for this business' } };
      }
      if (currentRider.branch_id) {
        await assertBranchAccessOrAlert(session, String(currentRider.branch_id), 'update rider status', { tx });
      } else if (getAuthorizedBranchIds(session) !== 'ALL') {
        return {
          status: 403 as const,
          body: { error: 'Company-wide riders without a branch assignment can only be managed by executive management.' },
        };
      }
      if (body.branchId) {
        const targetBranchId = String(body.branchId).trim();
        await assertBranchAccessOrAlert(session, targetBranchId, 'transfer rider branch', { tx });
        await assertBranchOperational(tx, session.businessId, targetBranchId, 'rider branch assignment', {
          allowTemporarilyClosed: true,
        });
      }

      const rider = await updateRiderAdminStatus(tx, {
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

      return { status: 200 as const, body: { ok: true, rider } };
    });

    return NextResponse.json(outcome.body, { status: outcome.status });
  } catch (err) {
    return handleApiError(err);
  }
}
