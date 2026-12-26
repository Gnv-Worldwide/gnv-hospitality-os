import { NextRequest, NextResponse } from 'next/server';
import { getDb, withPlatformAdminTransaction } from '@/lib/db/client';
import { PLATFORM_PERMISSIONS, requirePlatformPermission } from '@/lib/auth/platform-rbac';
import { requireSession } from '@/lib/auth/session';
import {
  listExternalPoolForSuperAdmin,
  registerRider,
  updateRiderAdminStatus,
  upsertExternalProvider,
} from '@/lib/domain/delivery';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const raw = await requireSession(req);
    const db = await getDb();
    const { session: admin } = await requirePlatformPermission(
      raw,
      PLATFORM_PERMISSIONS.PLATFORM_SETTINGS_MANAGE,
      { db }
    );
    const data =
      db.dialect === 'postgres'
        ? await withPlatformAdminTransaction(admin.userId, (tx) => listExternalPoolForSuperAdmin(tx))
        : await listExternalPoolForSuperAdmin(db);
    return NextResponse.json(data);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const raw = await requireSession(req);
    const db = await getDb();
    const { session: admin } = await requirePlatformPermission(
      raw,
      PLATFORM_PERMISSIONS.PLATFORM_SETTINGS_MANAGE,
      { db }
    );
    const body = await parseBoundedJson<Record<string, any>>(req, 16 * 1024);

    if (body.kind === 'provider') {
      const runProvider = (exec: typeof db) =>
        upsertExternalProvider(exec, {
          id: body.id ? String(body.id) : undefined,
          name: String(body.name || ''),
          code: String(body.code || ''),
          serviceAreas: Array.isArray(body.serviceAreas) ? body.serviceAreas : [],
          baseFee: body.baseFee !== undefined ? Number(body.baseFee) : 1000,
          perKmFee: body.perKmFee !== undefined ? Number(body.perKmFee) : 150,
          platformCommissionPct: body.platformCommissionPct !== undefined ? Number(body.platformCommissionPct) : 10,
          isActive: body.isActive !== false,
          approvalStatus: body.approvalStatus || 'approved',
          notes: body.notes ? String(body.notes) : '',
        });
      const provider =
        db.dialect === 'postgres'
          ? await withPlatformAdminTransaction(admin.userId, runProvider)
          : await runProvider(db);
      return NextResponse.json({ ok: true, provider }, { status: 201 });
    }

    const runRider = (exec: typeof db) =>
      registerRider(exec, {
        riderType: 'external_pool',
        businessId: null,
        externalProviderId: body.externalProviderId ? String(body.externalProviderId) : null,
        fullName: String(body.fullName || ''),
        phone: String(body.phone || ''),
        email: String(body.email || ''),
        password: String(body.password || ''),
        photoUrl: body.photoUrl ? String(body.photoUrl) : '',
        idReference: body.idReference ? String(body.idReference) : '',
        vehicleType: body.vehicleType || 'motorcycle',
        vehiclePlate: body.vehiclePlate ? String(body.vehiclePlate) : '',
        serviceCities: Array.isArray(body.serviceCities) ? body.serviceCities : [],
        emergencyContact: body.emergencyContact ? String(body.emergencyContact) : '',
        maxActiveDeliveries: body.maxActiveDeliveries ? Number(body.maxActiveDeliveries) : 2,
        isApproved: body.isApproved !== false,
        actorUserId: admin.userId,
        actorName: admin.fullName,
      });

    const rider =
      db.dialect === 'postgres'
        ? await withPlatformAdminTransaction(admin.userId, runRider)
        : await runRider(db);

    return NextResponse.json({ ok: true, rider }, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const raw = await requireSession(req);
    const db = await getDb();
    const { session: admin } = await requirePlatformPermission(
      raw,
      PLATFORM_PERMISSIONS.PLATFORM_SETTINGS_MANAGE,
      { db }
    );
    const body = await parseBoundedJson<Record<string, any>>(req, 16 * 1024);

    if (body.kind === 'provider') {
      const runUpdateProvider = (exec: typeof db) =>
        upsertExternalProvider(exec, {
          id: String(body.id || ''),
          name: String(body.name || ''),
          code: String(body.code || ''),
          serviceAreas: Array.isArray(body.serviceAreas) ? body.serviceAreas : [],
          baseFee: body.baseFee !== undefined ? Number(body.baseFee) : undefined,
          perKmFee: body.perKmFee !== undefined ? Number(body.perKmFee) : undefined,
          platformCommissionPct: body.platformCommissionPct !== undefined ? Number(body.platformCommissionPct) : undefined,
          isActive: body.isActive,
          approvalStatus: body.approvalStatus,
          notes: body.notes,
        });
      const provider =
        db.dialect === 'postgres'
          ? await withPlatformAdminTransaction(admin.userId, runUpdateProvider)
          : await runUpdateProvider(db);
      return NextResponse.json({ ok: true, provider });
    }

    if (!body.riderId) {
      return NextResponse.json({ error: 'riderId is required' }, { status: 400 });
    }

    const runRiderStatus = (exec: typeof db) =>
      updateRiderAdminStatus(exec, {
        riderId: String(body.riderId),
        isSuperAdmin: true,
        accountStatus: body.accountStatus,
        isApproved: body.isApproved,
        availabilityStatus: body.availabilityStatus,
        serviceCities: Array.isArray(body.serviceCities) ? body.serviceCities : undefined,
        maxActiveDeliveries: body.maxActiveDeliveries !== undefined ? Number(body.maxActiveDeliveries) : undefined,
        vehicleType: body.vehicleType,
        vehiclePlate: body.vehiclePlate,
        actorUserId: admin.userId,
        actorName: admin.fullName,
      });

    const rider =
      db.dialect === 'postgres'
        ? await withPlatformAdminTransaction(admin.userId, runRiderStatus)
        : await runRiderStatus(db);

    return NextResponse.json({ ok: true, rider });
  } catch (err) {
    return handleApiError(err);
  }
}
