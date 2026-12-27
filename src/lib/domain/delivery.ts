import type { DbClient } from '@/lib/db/client';
import { newId, nowIso, withPlatformAdminTransaction, withTenantTransaction, withTransaction } from '@/lib/db/client';
import { hashPasswordAsync, validateNewPasswordPolicy } from '@/lib/auth/crypto';
import { ROLE_DEFAULT_PERMISSIONS } from '@/lib/auth/permissions';
import { revokeAllSessionsForUser } from '@/lib/auth/session';
import { emitBusinessEvent } from '@/lib/events/bus';
import { assertTransactionalQuota } from '@/lib/saas/subscriptions';
import { DomainError, generateRef, roundMoney, safeJsonParse } from '@/lib/utils/format';
import { createNotification, notifyManagement, recordAuditLog } from './audit';
import { assertBranchOperational } from './branches';
import { getOrCreateOpenShift } from './shifts';

export type DeliveryAssignmentMode = 'manual' | 'auto_inhouse' | 'external_pool' | 'hybrid';
export type DeliveryStatus =
  | 'awaiting_prep'
  | 'awaiting_rider'
  | 'rider_assigned'
  | 'accepted_by_rider'
  | 'arrived_at_pickup'
  | 'picked_up'
  | 'on_the_way'
  | 'arrived_at_destination'
  | 'delivered'
  | 'completed'
  | 'cancelled'
  | 'failed';

export const ACTIVE_GPS_DELIVERY_STATUSES: DeliveryStatus[] = [
  'accepted_by_rider',
  'arrived_at_pickup',
  'picked_up',
  'on_the_way',
  'arrived_at_destination',
];

export const TERMINAL_DELIVERY_STATUSES: DeliveryStatus[] = ['delivered', 'completed', 'cancelled', 'failed'];

export function haversineDistanceKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c * 100) / 100;
}

export function maskPhoneNumber(phone: string): string {
  const trimmed = (phone || '').trim();
  if (!trimmed) return '';
  if (trimmed.length <= 4) return '****';
  return `${trimmed.slice(0, 3)}****${trimmed.slice(-2)}`;
}

export function maskAddressSummary(address: string): string {
  const trimmed = (address || '').trim();
  if (!trimmed) return '';
  const parts = trimmed.split(',').map((p) => p.trim()).filter(Boolean);
  if (parts.length >= 2) {
    return `[Protected] ${parts.slice(-2).join(', ')}`;
  }
  return '[Protected after delivery completion]';
}

function isZoneActiveAtTime(
  activeDaysJson: string,
  startTime: string,
  endTime: string,
  now = new Date()
): boolean {
  const days = safeJsonParse<number[]>(activeDaysJson, [0, 1, 2, 3, 4, 5, 6]);
  const day = now.getDay();
  if (Array.isArray(days) && days.length > 0 && !days.includes(day)) {
    return false;
  }
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const currentHHMM = `${hh}:${mm}`;
  const start = (startTime || '00:00').slice(0, 5);
  const end = (endTime || '23:59').slice(0, 5);
  if (start <= end) {
    return currentHHMM >= start && currentHHMM <= end;
  }
  return currentHHMM >= start || currentHHMM <= end;
}

export async function listDeliveryZones(
  db: DbClient,
  businessId: string,
  branchId?: string | null,
  activeOnly = false
) {
  const params: unknown[] = [businessId];
  let sql = `SELECT dz.*, br.name AS branch_name
             FROM delivery_zones dz
             LEFT JOIN branches br ON br.id = dz.branch_id
             WHERE dz.business_id = ?`;
  if (branchId) {
    sql += ` AND dz.branch_id = ?`;
    params.push(branchId);
  }
  if (activeOnly) {
    sql += ` AND dz.is_active = 1`;
  }
  sql += ` ORDER BY dz.delivery_fee ASC, dz.name ASC`;
  return (await db.prepare(sql).all(...params)) as Array<Record<string, unknown>>;
}

export async function upsertDeliveryZone(
  db: DbClient,
  params: {
    id?: string;
    businessId: string;
    branchId: string;
    name: string;
    description?: string;
    deliveryFee: number;
    perKmFee?: number;
    minOrderAmount?: number;
    freeDeliveryThreshold?: number;
    busySurcharge?: number;
    maxDistanceKm?: number;
    estimatedDeliveryMinutes?: number;
    activeDays?: number[];
    activeStartTime?: string;
    activeEndTime?: string;
    isActive?: boolean;
    actorUserId?: string;
    actorName?: string;
  }
) {
  if (!params.name.trim()) throw new DomainError('Zone name is required.', 400);
  if (params.deliveryFee < 0) throw new DomainError('Delivery fee cannot be negative.', 400);

  const branch = (await db
    .prepare(`SELECT id FROM branches WHERE id = ? AND business_id = ?`)
    .get(params.branchId, params.businessId)) as { id: string } | undefined;
  if (!branch) throw new DomainError('Branch not found for this business.', 404);

  const activeDaysJson = JSON.stringify(
    Array.isArray(params.activeDays) && params.activeDays.length > 0 ? params.activeDays : [0, 1, 2, 3, 4, 5, 6]
  );
  const now = nowIso();

  if (params.id) {
    const existing = (await db
      .prepare(`SELECT id FROM delivery_zones WHERE id = ? AND business_id = ?`)
      .get(params.id, params.businessId)) as { id: string } | undefined;
    if (!existing) throw new DomainError('Delivery zone not found.', 404);

    await db
      .prepare(
        `UPDATE delivery_zones
         SET branch_id = ?, name = ?, description = ?, delivery_fee = ?, per_km_fee = ?,
             min_order_amount = ?, free_delivery_threshold = ?, busy_surcharge = ?,
             max_distance_km = ?, estimated_delivery_minutes = ?, active_days_json = ?,
             active_start_time = ?, active_end_time = ?, is_active = ?, updated_at = ?
         WHERE id = ? AND business_id = ?`
      )
      .run(
        params.branchId,
        params.name.trim(),
        (params.description || '').trim(),
        roundMoney(params.deliveryFee),
        roundMoney(params.perKmFee ?? 0),
        roundMoney(params.minOrderAmount ?? 0),
        roundMoney(params.freeDeliveryThreshold ?? 0),
        roundMoney(params.busySurcharge ?? 0),
        Number(params.maxDistanceKm ?? 25),
        Math.max(5, Math.round(Number(params.estimatedDeliveryMinutes ?? 40))),
        activeDaysJson,
        params.activeStartTime || '00:00',
        params.activeEndTime || '23:59',
        params.isActive === false ? 0 : 1,
        now,
        params.id,
        params.businessId
      );
    if (params.actorUserId) {
      await recordAuditLog(db, {
        businessId: params.businessId,
        branchId: params.branchId,
        actorUserId: params.actorUserId,
        actorName: params.actorName || 'Manager',
        action: 'delivery_zone_updated',
        entityType: 'delivery_zone',
        entityId: params.id,
        newValue: { name: params.name, deliveryFee: params.deliveryFee, isActive: params.isActive !== false },
      });
    }
    return db.prepare(`SELECT * FROM delivery_zones WHERE id = ?`).get(params.id);
  }

  const id = newId('dzone');
  await db
    .prepare(
      `INSERT INTO delivery_zones (
         id, business_id, branch_id, name, description, delivery_fee, per_km_fee,
         min_order_amount, free_delivery_threshold, busy_surcharge, max_distance_km,
         estimated_delivery_minutes, active_days_json, active_start_time, active_end_time,
         is_active, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      params.businessId,
      params.branchId,
      params.name.trim(),
      (params.description || '').trim(),
      roundMoney(params.deliveryFee),
      roundMoney(params.perKmFee ?? 0),
      roundMoney(params.minOrderAmount ?? 0),
      roundMoney(params.freeDeliveryThreshold ?? 0),
      roundMoney(params.busySurcharge ?? 0),
      Number(params.maxDistanceKm ?? 25),
      Math.max(5, Math.round(Number(params.estimatedDeliveryMinutes ?? 40))),
      activeDaysJson,
      params.activeStartTime || '00:00',
      params.activeEndTime || '23:59',
      params.isActive === false ? 0 : 1,
      now,
      now
    );
  if (params.actorUserId) {
    await recordAuditLog(db, {
      businessId: params.businessId,
      branchId: params.branchId,
      actorUserId: params.actorUserId,
      actorName: params.actorName || 'Manager',
      action: 'delivery_zone_created',
      entityType: 'delivery_zone',
      entityId: id,
      newValue: { name: params.name, deliveryFee: params.deliveryFee },
    });
  }
  return db.prepare(`SELECT * FROM delivery_zones WHERE id = ?`).get(id);
}

export async function calculateDeliveryQuote(
  db: DbClient,
  params: {
    businessId: string;
    branchId?: string | null;
    zoneId?: string | null;
    orderSubtotal: number;
    customerLat?: number | null;
    customerLng?: number | null;
    branchLat?: number | null;
    branchLng?: number | null;
  }
) {
  const biz = (await db
    .prepare(
      `SELECT supports_delivery, delivery_fee, currency,
              delivery_assignment_mode, delivery_fee_bearer, free_delivery_threshold,
              min_delivery_order_amount, max_delivery_distance_km, allow_cash_on_delivery
       FROM businesses WHERE id = ?`
    )
    .get(params.businessId)) as
    | {
        supports_delivery: number;
        delivery_fee: number;
        currency: string;
        delivery_assignment_mode: string;
        delivery_fee_bearer: string;
        free_delivery_threshold: number;
        min_delivery_order_amount: number;
        max_delivery_distance_km: number;
        allow_cash_on_delivery: number;
      }
    | undefined;
  if (!biz) throw new DomainError('Business not found.', 404);
  if (!biz.supports_delivery) {
    return {
      deliverable: false,
      reason: 'This business currently has delivery disabled (pickup or dine-in only).',
      zoneId: null,
      zoneName: null,
      baseFee: 0,
      distanceKm: null as number | null,
      distanceFee: 0,
      busySurcharge: 0,
      calculatedFee: 0,
      customerFee: 0,
      businessAbsorbedFee: 0,
      freeDeliveryApplied: false,
      estimatedDeliveryMinutes: 0,
      minOrderAmount: 0,
      allowCashOnDelivery: Boolean(biz.allow_cash_on_delivery),
      feeBearer: biz.delivery_fee_bearer || 'customer',
      currency: biz.currency || 'NGN',
      notice: 'Delivery disabled by merchant.',
    };
  }

  type ZoneRow = {
    id: string;
    branch_id: string | null;
    name: string;
    delivery_fee: number;
    per_km_fee: number;
    min_order_amount: number;
    free_delivery_threshold: number;
    busy_surcharge: number;
    max_distance_km: number;
    estimated_delivery_minutes: number;
    active_days_json: string;
    active_start_time: string;
    active_end_time: string;
    is_active: number;
  };

  let zone: ZoneRow | undefined;
  if (params.zoneId) {
    zone = (await db
      .prepare(`SELECT * FROM delivery_zones WHERE id = ? AND business_id = ?`)
      .get(params.zoneId, params.businessId)) as ZoneRow | undefined;
    if (zone && params.branchId && zone.branch_id && String(zone.branch_id) !== String(params.branchId)) {
      return {
        deliverable: false,
        reason: 'Selected delivery zone does not belong to this branch.',
        zoneId: params.zoneId,
        zoneName: zone.name || null,
        baseFee: 0,
        distanceKm: null as number | null,
        distanceFee: 0,
        busySurcharge: 0,
        calculatedFee: 0,
        customerFee: 0,
        businessAbsorbedFee: 0,
        freeDeliveryApplied: false,
        estimatedDeliveryMinutes: 0,
        minOrderAmount: 0,
        allowCashOnDelivery: Boolean(biz.allow_cash_on_delivery),
        feeBearer: biz.delivery_fee_bearer || 'customer',
        currency: biz.currency || 'NGN',
        notice: 'Delivery zone belongs to another branch.',
      };
    }
    if (!zone || !zone.is_active) {
      return {
        deliverable: false,
        reason: 'Selected delivery zone is unavailable or outside operating hours.',
        zoneId: params.zoneId,
        zoneName: zone?.name || null,
        baseFee: 0,
        distanceKm: null as number | null,
        distanceFee: 0,
        busySurcharge: 0,
        calculatedFee: 0,
        customerFee: 0,
        businessAbsorbedFee: 0,
        freeDeliveryApplied: false,
        estimatedDeliveryMinutes: 0,
        minOrderAmount: 0,
        allowCashOnDelivery: Boolean(biz.allow_cash_on_delivery),
        feeBearer: biz.delivery_fee_bearer || 'customer',
        currency: biz.currency || 'NGN',
        notice: 'Selected zone is currently inactive.',
      };
    }
  } else {
    const zoneParams = params.branchId ? [params.businessId, params.branchId] : [params.businessId];
    const zones = (await db
      .prepare(
        `SELECT * FROM delivery_zones WHERE business_id = ? AND is_active = 1 ${
          params.branchId ? 'AND branch_id = ?' : ''
        } ORDER BY delivery_fee ASC LIMIT 1`
      )
      .all(...zoneParams)) as ZoneRow[];
    zone = zones[0];
  }

  if (zone && !isZoneActiveAtTime(zone.active_days_json, zone.active_start_time, zone.active_end_time)) {
    return {
      deliverable: false,
      reason: `Delivery for ${zone.name} is outside its configured active hours (${zone.active_start_time}-${zone.active_end_time}).`,
      zoneId: zone.id,
      zoneName: zone.name,
      baseFee: 0,
      distanceKm: null as number | null,
      distanceFee: 0,
      busySurcharge: 0,
      calculatedFee: 0,
      customerFee: 0,
      businessAbsorbedFee: 0,
      freeDeliveryApplied: false,
      estimatedDeliveryMinutes: Number(zone.estimated_delivery_minutes || 35),
      minOrderAmount: Number(zone.min_order_amount || 0),
      allowCashOnDelivery: Boolean(biz.allow_cash_on_delivery),
      feeBearer: biz.delivery_fee_bearer || 'customer',
      currency: biz.currency || 'NGN',
      notice: 'Outside active delivery window.',
    };
  }

  const minOrderAmount = Math.max(
    Number(biz.min_delivery_order_amount || 0),
    Number(zone?.min_order_amount || 0)
  );
  if (minOrderAmount > 0 && params.orderSubtotal < minOrderAmount) {
    const estFee = roundMoney(Number(zone?.delivery_fee ?? biz.delivery_fee ?? 0));
    return {
      deliverable: false,
      reason: `Minimum order for delivery is ${biz.currency || 'NGN'} ${minOrderAmount.toLocaleString()}.`,
      zoneId: zone?.id || null,
      zoneName: zone?.name || 'Standard Delivery',
      baseFee: estFee,
      distanceKm: null as number | null,
      distanceFee: 0,
      busySurcharge: roundMoney(Number(zone?.busy_surcharge ?? 0)),
      calculatedFee: estFee,
      customerFee: estFee,
      businessAbsorbedFee: 0,
      freeDeliveryApplied: false,
      estimatedDeliveryMinutes: Number(zone?.estimated_delivery_minutes ?? 35),
      minOrderAmount,
      allowCashOnDelivery: Boolean(biz.allow_cash_on_delivery),
      feeBearer: biz.delivery_fee_bearer || 'customer',
      currency: biz.currency || 'NGN',
      notice: 'Subtotal below minimum delivery threshold.',
    };
  }

  let distanceKm: number | null = null;
  let notice = zone ? `Zone pricing: ${zone.name}` : 'Flat business delivery rate applied';
  if (
    typeof params.customerLat === 'number' &&
    typeof params.customerLng === 'number' &&
    typeof params.branchLat === 'number' &&
    typeof params.branchLng === 'number'
  ) {
    distanceKm = haversineDistanceKm(params.branchLat, params.branchLng, params.customerLat, params.customerLng);
    const maxKm = Number(zone?.max_distance_km || biz.max_delivery_distance_km || 25);
    if (distanceKm > maxKm) {
      return {
        deliverable: false,
        reason: `Customer location (${distanceKm} km) exceeds maximum delivery range of ${maxKm} km.`,
        zoneId: zone?.id || null,
        zoneName: zone?.name || null,
        baseFee: 0,
        distanceKm,
        distanceFee: 0,
        busySurcharge: 0,
        calculatedFee: 0,
        customerFee: 0,
        businessAbsorbedFee: 0,
        freeDeliveryApplied: false,
        estimatedDeliveryMinutes: 0,
        minOrderAmount,
        allowCashOnDelivery: Boolean(biz.allow_cash_on_delivery),
        feeBearer: biz.delivery_fee_bearer || 'customer',
        currency: biz.currency || 'NGN',
        notice: 'Address is beyond configured delivery distance limit.',
      };
    }
    notice = `${zone ? zone.name : 'Distance estimate'} (${distanceKm} km)`;
  } else {
    notice = zone
      ? `Zone rate (${zone.name}); exact GPS distance not provided`
      : 'Standard flat rate; GPS coordinates not provided by customer';
  }

  const baseFee = roundMoney(Number(zone ? zone.delivery_fee : biz.delivery_fee || 0));
  const perKmFee = Number(zone?.per_km_fee || 0);
  const distanceFee = distanceKm !== null && perKmFee > 0 ? roundMoney(distanceKm * perKmFee) : 0;
  const busySurcharge = roundMoney(Number(zone?.busy_surcharge || 0));
  const calculatedFee = roundMoney(baseFee + distanceFee + busySurcharge);

  const freeThreshold = Math.max(
    Number(zone?.free_delivery_threshold || 0),
    Number(biz.free_delivery_threshold || 0)
  );
  const freeDeliveryApplied = freeThreshold > 0 && params.orderSubtotal >= freeThreshold;
  const feeBearer = biz.delivery_fee_bearer || 'customer';

  let customerFee = calculatedFee;
  let businessAbsorbedFee = 0;
  if (freeDeliveryApplied || feeBearer === 'business' || feeBearer === 'promotional') {
    customerFee = 0;
    businessAbsorbedFee = calculatedFee;
  }

  return {
    deliverable: true,
    reason: null,
    zoneId: zone?.id || null,
    zoneName: zone?.name || 'Standard Delivery',
    baseFee,
    distanceKm,
    distanceFee,
    busySurcharge,
    calculatedFee,
    customerFee,
    businessAbsorbedFee,
    freeDeliveryApplied,
    estimatedDeliveryMinutes: Number(zone?.estimated_delivery_minutes ?? 35),
    minOrderAmount,
    allowCashOnDelivery: Boolean(biz.allow_cash_on_delivery),
    feeBearer,
    currency: biz.currency || 'NGN',
    notice,
  };
}

export async function createDeliveryRecordForOrder(
  db: DbClient,
  params: {
    businessId: string;
    branchId: string;
    orderId: string;
    customerId?: string | null;
    zoneId?: string | null;
    deliveryAddress: string;
    deliveryLat?: number | null;
    deliveryLng?: number | null;
    deliveryInstructions?: string;
    deliveryFee: number;
    deliveryFeeBearer?: string;
    cashExpected?: number;
    estimatedDeliveryMinutes?: number;
    assignmentMode?: DeliveryAssignmentMode;
  }
) {
  const existing = (await db
    .prepare(`SELECT id FROM deliveries WHERE order_id = ?`)
    .get(params.orderId)) as { id: string } | undefined;
  if (existing) return existing.id;

  const branch = (await db
    .prepare(`SELECT name, address FROM branches WHERE id = ?`)
    .get(params.branchId)) as { name: string; address: string } | undefined;
  const biz = (await db
    .prepare(`SELECT delivery_assignment_mode, delivery_fee_bearer FROM businesses WHERE id = ?`)
    .get(params.businessId)) as { delivery_assignment_mode: string; delivery_fee_bearer: string } | undefined;

  const mode = (params.assignmentMode || biz?.delivery_assignment_mode || 'hybrid') as DeliveryAssignmentMode;
  const bearer = params.deliveryFeeBearer || biz?.delivery_fee_bearer || 'customer';
  const id = newId('deliv');
  const deliveryRef = generateRef('DLV');
  const now = new Date();
  const estArrival = new Date(
    now.getTime() + Math.max(15, params.estimatedDeliveryMinutes ?? 40) * 60_000
  ).toISOString();
  const cashExpected = roundMoney(Math.max(0, Number(params.cashExpected || 0)));

  await db
    .prepare(
      `INSERT INTO deliveries (
         id, delivery_ref, business_id, branch_id, order_id, customer_id,
         assignment_mode, zone_id, pickup_address, delivery_address,
         delivery_lat, delivery_lng, delivery_instructions,
         delivery_fee, delivery_fee_bearer, status, estimated_arrival_at,
         tracking_enabled, cash_expected, cash_reconciliation_status,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'awaiting_prep', ?, 0, ?, ?, ?, ?)`
    )
    .run(
      id,
      deliveryRef,
      params.businessId,
      params.branchId,
      params.orderId,
      params.customerId || null,
      mode,
      params.zoneId || null,
      branch ? `${branch.name}${branch.address ? ` - ${branch.address}` : ''}` : 'Main Branch',
      params.deliveryAddress || '',
      params.deliveryLat ?? null,
      params.deliveryLng ?? null,
      params.deliveryInstructions || '',
      roundMoney(params.deliveryFee),
      bearer,
      estArrival,
      cashExpected,
      cashExpected > 0 ? 'pending' : 'not_applicable',
      now.toISOString(),
      now.toISOString()
    );

  return id;
}

export async function registerRider(
  db: DbClient,
  params: {
    riderType: 'business_owned' | 'external_pool';
    businessId?: string | null;
    branchId?: string | null;
    externalProviderId?: string | null;
    fullName: string;
    phone: string;
    email: string;
    password: string;
    photoUrl?: string;
    idReference?: string;
    vehicleType?: 'motorcycle' | 'bicycle' | 'car' | 'van' | 'other';
    vehiclePlate?: string;
    deliveryZoneIds?: string[];
    serviceCities?: string[];
    emergencyContact?: string;
    maxActiveDeliveries?: number;
    isApproved?: boolean;
    actorUserId?: string;
    actorName?: string;
  }
) {
  const email = params.email.trim().toLowerCase();
  const phone = params.phone.trim();
  if (!params.fullName.trim() || !phone || !email) {
    throw new DomainError('Full name, phone number, and email are required to register a rider.', 400);
  }
  const riderPasswordCheck = validateNewPasswordPolicy(params.password, 8);
  if (!riderPasswordCheck.valid) {
    throw new DomainError(riderPasswordCheck.error, 400);
  }
  if (params.riderType === 'business_owned' && !params.businessId) {
    throw new DomainError('Business-owned riders require a businessId.', 400);
  }

  const existingUser = (await db
    .prepare(`SELECT id FROM users WHERE LOWER(email) = LOWER(?)`)
    .get(email)) as { id: string } | undefined;
  if (existingUser) {
    throw new DomainError('A user account with this email already exists.', 409);
  }

  let resolvedBranchId = params.branchId || null;
  if (params.riderType === 'business_owned') {
    if (!params.businessId) {
      throw new DomainError('Business context is required to register an in-house rider.', 400);
    }
    if (!resolvedBranchId) {
      const br = (await db
        .prepare(`SELECT id FROM branches WHERE business_id = ? ORDER BY is_primary DESC, created_at ASC LIMIT 1`)
        .get(params.businessId)) as { id: string } | undefined;
      resolvedBranchId = br?.id || null;
    }
    if (!resolvedBranchId) {
      throw new DomainError('An active primary branch is required before adding an in-house rider.', 400);
    }
  }

  const passwordHash = await hashPasswordAsync(riderPasswordCheck.password);
  const userId = newId('usr');
  const riderId = newId('rider');
  const riderRef = generateRef('RDR');
  const now = nowIso();

  const runInsert = async (tx: DbClient) => {
    if (params.riderType === 'business_owned' && params.businessId && resolvedBranchId) {
      await assertBranchOperational(tx, params.businessId, resolvedBranchId, 'rider assignment', {
        allowTemporarilyClosed: true,
      });
      await assertTransactionalQuota(tx, params.businessId, { checkStaffLimit: true });
    }

    const mustChangePw = params.riderType === 'business_owned' ? 1 : 0;
    await tx
      .prepare(
        `INSERT INTO users (
           id, portal_type, full_name, email, phone, password_hash, is_active, email_verified,
           email_verified_at, must_change_password, created_at, updated_at
         ) VALUES (?, 'staff', ?, ?, ?, ?, 1, 1, ?, ?, ?, ?)`
      )
      .run(userId, params.fullName.trim(), email, phone, passwordHash, now, mustChangePw, now, now);

    if (params.riderType === 'business_owned' && params.businessId && resolvedBranchId) {
      await tx
        .prepare(
          `INSERT INTO employees (
             id, business_id, branch_id, user_id, employee_code, role, permissions_json, status, created_by_user_id, activated_at
           ) VALUES (?, ?, ?, ?, ?, 'rider', ?, 'active', ?, NULL)`
        )
        .run(
          newId('emp'),
          params.businessId,
          resolvedBranchId,
          userId,
          riderRef,
          JSON.stringify(ROLE_DEFAULT_PERMISSIONS.rider),
          params.actorUserId || null
        );
    }

    await tx
      .prepare(
        `INSERT INTO riders (
           id, rider_ref, rider_type, business_id, branch_id, user_id, external_provider_id,
           full_name, phone, email, photo_url, id_reference, vehicle_type, vehicle_plate,
           delivery_zones_json, service_cities_json, emergency_contact, account_status,
           availability_status, max_active_deliveries, is_approved, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 'offline', ?, ?, ?, ?)`
      )
      .run(
        riderId,
        riderRef,
        params.riderType,
        params.riderType === 'business_owned' ? params.businessId || null : null,
        resolvedBranchId,
        userId,
        params.externalProviderId || null,
        params.fullName.trim(),
        phone,
        email,
        (params.photoUrl || '').trim(),
        (params.idReference || '').trim(),
        params.vehicleType || 'motorcycle',
        (params.vehiclePlate || '').trim(),
        JSON.stringify(params.deliveryZoneIds || []),
        JSON.stringify(params.serviceCities || []),
        (params.emergencyContact || '').trim(),
        Math.max(1, Math.min(5, Math.round(Number(params.maxActiveDeliveries || 1)))),
        params.isApproved === false ? 0 : 1,
        now,
        now
      );

    if (params.actorUserId) {
      await recordAuditLog(tx, {
        businessId: params.riderType === 'business_owned' ? params.businessId || null : null,
        branchId: resolvedBranchId,
        actorUserId: params.actorUserId,
        actorName: params.actorName || 'Admin',
        action: 'rider_registered',
        entityType: 'rider',
        entityId: riderId,
        newValue: { riderType: params.riderType, riderRef, fullName: params.fullName, vehicleType: params.vehicleType || 'motorcycle' },
      });
    }
    return tx.prepare(`SELECT * FROM riders WHERE id = ?`).get(riderId);
  };

  if (db.rlsContext) {
    return runInsert(db);
  }
  if (params.riderType === 'business_owned' && params.businessId) {
    return withTenantTransaction(params.businessId, runInsert);
  }
  if (db.dialect === 'postgres') {
    return withPlatformAdminTransaction(params.actorUserId || 'gnv_rider_ops', runInsert);
  }
  return withTransaction(runInsert);
}

export async function listBusinessRiders(
  db: DbClient,
  businessId: string,
  includeExternalPool = true,
  branchIds?: string[] | null
) {
  const hasFilter = Array.isArray(branchIds) && branchIds.length > 0;
  const branchClause = hasFilter ? `AND r.branch_id IN (${branchIds.map(() => '?').join(', ')})` : '';
  const args = hasFilter ? [businessId, ...branchIds] : [businessId];
  const ownRiders = (await db
    .prepare(
      `SELECT r.*, br.name AS branch_name,
              (SELECT COUNT(*) FROM deliveries d WHERE d.rider_id = r.id AND d.status IN ('rider_assigned','accepted_by_rider','arrived_at_pickup','picked_up','on_the_way','arrived_at_destination')) AS active_deliveries_count
       FROM riders r
       LEFT JOIN branches br ON br.id = r.branch_id
       WHERE r.rider_type = 'business_owned' AND r.business_id = ? ${branchClause}
       ORDER BY r.account_status ASC, r.availability_status DESC, r.full_name ASC`
    )
    .all(...args)) as Array<Record<string, unknown>>;

  const externalPoolRiders = includeExternalPool
    ? ((await db
        .prepare(
          `SELECT r.id, r.rider_ref, r.rider_type, r.external_provider_id, r.full_name,
                  r.photo_url, r.vehicle_type, r.vehicle_plate, r.service_cities_json,
                  r.availability_status, r.account_status, r.is_approved, r.max_active_deliveries,
                  r.rating_avg, r.completed_deliveries, r.last_latitude, r.last_longitude, r.last_location_at,
                  ep.name AS provider_name, ep.base_fee AS provider_base_fee, ep.per_km_fee AS provider_per_km_fee,
                  (SELECT COUNT(*) FROM deliveries d WHERE d.rider_id = r.id AND d.status IN ('rider_assigned','accepted_by_rider','arrived_at_pickup','picked_up','on_the_way','arrived_at_destination')) AS active_deliveries_count
           FROM riders r
           LEFT JOIN external_delivery_providers ep ON ep.id = r.external_provider_id
           WHERE r.rider_type = 'external_pool' AND r.account_status = 'active' AND r.is_approved = 1
           ORDER BY r.availability_status ASC, r.rating_avg DESC, r.full_name ASC`
        )
        .all()) as Array<Record<string, unknown>>)
    : [];

  return { ownRiders, externalPoolRiders };
}

export async function updateRiderAdminStatus(
  db: DbClient,
  params: {
    riderId: string;
    businessId?: string | null;
    isSuperAdmin?: boolean;
    branchId?: string;
    accountStatus?: 'pending' | 'active' | 'suspended';
    isApproved?: boolean;
    availabilityStatus?: 'offline' | 'available' | 'busy';
    deliveryZoneIds?: string[];
    serviceCities?: string[];
    maxActiveDeliveries?: number;
    vehicleType?: string;
    vehiclePlate?: string;
    actorUserId?: string;
    actorName?: string;
  }
) {
  const rider = (await db
    .prepare(`SELECT id, rider_type, business_id, branch_id, user_id, account_status, is_approved, availability_status, max_active_deliveries, vehicle_type, vehicle_plate, delivery_zones_json, service_cities_json FROM riders WHERE id = ?`)
    .get(params.riderId)) as Record<string, unknown> | undefined;
  if (!rider) throw new DomainError('Rider not found.', 404);

  if (!params.isSuperAdmin) {
    if (rider.rider_type !== 'business_owned' || rider.business_id !== params.businessId) {
      throw new DomainError('Only Super Admin can manage shared external pool riders.', 403);
    }
  }

  const runUpdate = async (tx: DbClient) => {
    const freshRider = (await tx
      .prepare(
        `SELECT id, rider_type, business_id, branch_id, user_id, account_status, is_approved, availability_status,
                max_active_deliveries, vehicle_type, vehicle_plate, delivery_zones_json, service_cities_json
         FROM riders WHERE id = ?`
      )
      .get(params.riderId)) as Record<string, unknown> | undefined;
    if (!freshRider) throw new DomainError('Rider not found.', 404);

    const prevStatus = String(freshRider.account_status);
    const nextStatus = params.accountStatus || prevStatus;
    const isReactivation = freshRider.rider_type === 'business_owned' && freshRider.business_id && nextStatus === 'active' && prevStatus !== 'active';
    const nextBranchId =
      params.branchId !== undefined && freshRider.rider_type === 'business_owned'
        ? params.branchId.trim() || (freshRider.branch_id ? String(freshRider.branch_id) : null)
        : freshRider.branch_id
          ? String(freshRider.branch_id)
          : null;
    const branchChanged = Boolean(nextBranchId && nextBranchId !== (freshRider.branch_id ? String(freshRider.branch_id) : null));

    if (freshRider.rider_type === 'business_owned' && freshRider.business_id) {
      if (branchChanged && nextBranchId) {
        await assertBranchOperational(tx, String(freshRider.business_id), nextBranchId, 'rider branch transfer', {
          allowTemporarilyClosed: true,
        });
      }
      await assertTransactionalQuota(tx, String(freshRider.business_id), { checkStaffLimit: Boolean(isReactivation) });
    }

    const now = nowIso();
    const nextApproved = params.isApproved !== undefined ? (params.isApproved ? 1 : 0) : Number(freshRider.is_approved ?? 1);
    const nextAvail = nextStatus !== 'active' ? 'offline' : params.availabilityStatus || String(freshRider.availability_status);

    await tx
      .prepare(
        `UPDATE riders
         SET branch_id = ?,
             account_status = ?,
             is_approved = ?,
             availability_status = ?,
             max_active_deliveries = ?,
             vehicle_type = ?,
             vehicle_plate = ?,
             delivery_zones_json = ?,
             service_cities_json = ?,
             updated_at = ?
         WHERE id = ?`
      )
      .run(
        nextBranchId,
        nextStatus,
        nextApproved,
        nextAvail,
        params.maxActiveDeliveries !== undefined ? Math.max(1, Math.min(5, params.maxActiveDeliveries)) : Number(freshRider.max_active_deliveries || 1),
        params.vehicleType || String(freshRider.vehicle_type || 'motorcycle'),
        params.vehiclePlate !== undefined ? params.vehiclePlate.trim() : String(freshRider.vehicle_plate || ''),
        params.deliveryZoneIds ? JSON.stringify(params.deliveryZoneIds) : String(freshRider.delivery_zones_json || '[]'),
        params.serviceCities ? JSON.stringify(params.serviceCities) : String(freshRider.service_cities_json || '[]'),
        now,
        params.riderId
      );

    if (freshRider.user_id && (params.accountStatus || branchChanged)) {
      const empStatus = nextStatus === 'active' ? 'active' : 'suspended';
      if (params.accountStatus) {
        await tx
          .prepare(`UPDATE users SET is_active = ?, updated_at = ? WHERE id = ?`)
          .run(nextStatus === 'active' ? 1 : 0, now, String(freshRider.user_id));
      }

      if (freshRider.business_id) {
        await tx
          .prepare(
            `UPDATE employees
             SET branch_id = COALESCE(?, branch_id),
                 status = ?,
                 updated_at = ?
             WHERE business_id = ? AND user_id = ?`
          )
          .run(nextBranchId, empStatus, now, String(freshRider.business_id), String(freshRider.user_id));
      }

      if ((params.accountStatus && nextStatus !== 'active') || branchChanged) {
        await revokeAllSessionsForUser(tx, String(freshRider.user_id));
      }
    }

    if (params.actorUserId) {
      await recordAuditLog(tx, {
        businessId: freshRider.business_id ? String(freshRider.business_id) : null,
        branchId: nextBranchId,
        actorUserId: params.actorUserId,
        actorName: params.actorName || 'Admin',
        action: branchChanged ? 'rider_branch_transferred' : 'rider_updated',
        entityType: 'rider',
        entityId: params.riderId,
        previousValue: { branchId: freshRider.branch_id, accountStatus: prevStatus },
        newValue: { branchId: nextBranchId, accountStatus: nextStatus, isApproved: nextApproved, availabilityStatus: nextAvail },
      });
    }
    return tx.prepare(`SELECT * FROM riders WHERE id = ?`).get(params.riderId);
  };

  if (db.rlsContext) {
    return runUpdate(db);
  }
  if (rider.rider_type === 'business_owned' && rider.business_id) {
    return withTenantTransaction(String(rider.business_id), runUpdate);
  }
  if (db.dialect === 'postgres') {
    return withPlatformAdminTransaction(params.actorUserId || 'gnv_rider_ops', runUpdate);
  }
  return withTransaction(runUpdate);
}

export async function listExternalPoolForSuperAdmin(db: DbClient) {
  const providers = (await db
    .prepare(`SELECT * FROM external_delivery_providers ORDER BY created_at DESC`)
    .all()) as Array<Record<string, unknown>>;

  const sharedRiders = (await db
    .prepare(
      `SELECT r.*, ep.name AS provider_name,
              (SELECT COUNT(*) FROM deliveries d WHERE d.rider_id = r.id AND d.status IN ('rider_assigned','accepted_by_rider','arrived_at_pickup','picked_up','on_the_way','arrived_at_destination')) AS active_deliveries_count
       FROM riders r
       LEFT JOIN external_delivery_providers ep ON ep.id = r.external_provider_id
       WHERE r.rider_type = 'external_pool'
       ORDER BY r.created_at DESC`
    )
    .all()) as Array<Record<string, unknown>>;

  const stats = (await db
    .prepare(
      `SELECT
         COUNT(*) AS total_platform_deliveries,
         SUM(CASE WHEN status IN ('awaiting_rider','rider_assigned','accepted_by_rider','arrived_at_pickup','picked_up','on_the_way','arrived_at_destination') THEN 1 ELSE 0 END) AS active_deliveries,
         SUM(CASE WHEN status IN ('delivered','completed') THEN 1 ELSE 0 END) AS completed_deliveries,
         COALESCE(SUM(delivery_fee), 0) AS aggregate_business_delivery_fees
       FROM deliveries`
    )
    .get()) as Record<string, unknown> | undefined;

  return { providers, sharedRiders, stats: stats || {} };
}

export async function upsertExternalProvider(
  db: DbClient,
  params: {
    id?: string;
    name: string;
    code: string;
    serviceAreas?: string[];
    baseFee?: number;
    perKmFee?: number;
    platformCommissionPct?: number;
    isActive?: boolean;
    approvalStatus?: 'pending' | 'approved' | 'suspended';
    notes?: string;
  }
) {
  if (!params.name.trim() || !params.code.trim()) {
    throw new DomainError('Provider name and code are required.', 400);
  }
  const now = nowIso();
  if (params.id) {
    await db
      .prepare(
        `UPDATE external_delivery_providers
         SET name = ?, code = ?, service_areas_json = ?, base_fee = ?, per_km_fee = ?,
             platform_commission_pct = ?, is_active = ?, approval_status = ?, notes = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        params.name.trim(),
        params.code.trim().toUpperCase(),
        JSON.stringify(params.serviceAreas || []),
        roundMoney(params.baseFee ?? 1000),
        roundMoney(params.perKmFee ?? 150),
        Number(params.platformCommissionPct ?? 10),
        params.isActive === false ? 0 : 1,
        params.approvalStatus || 'approved',
        params.notes || '',
        now,
        params.id
      );
    return db.prepare(`SELECT * FROM external_delivery_providers WHERE id = ?`).get(params.id);
  }

  const id = newId('eprov');
  await db
    .prepare(
      `INSERT INTO external_delivery_providers (
         id, name, code, service_areas_json, base_fee, per_km_fee, platform_commission_pct,
         is_active, approval_status, notes, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      params.name.trim(),
      params.code.trim().toUpperCase(),
      JSON.stringify(params.serviceAreas || []),
      roundMoney(params.baseFee ?? 1000),
      roundMoney(params.perKmFee ?? 150),
      Number(params.platformCommissionPct ?? 10),
      params.isActive === false ? 0 : 1,
      params.approvalStatus || 'approved',
      params.notes || '',
      now,
      now
    );
  return db.prepare(`SELECT * FROM external_delivery_providers WHERE id = ?`).get(id);
}

export async function updateBusinessDeliverySettings(
  db: DbClient,
  businessId: string,
  settings: {
    supportsDelivery?: boolean;
    deliveryFee?: number;
    deliveryAssignmentMode?: DeliveryAssignmentMode;
    allowGroupedDeliveries?: boolean;
    deliveryFeeBearer?: 'customer' | 'business' | 'promotional';
    freeDeliveryThreshold?: number;
    minDeliveryOrderAmount?: number;
    maxDeliveryDistanceKm?: number;
    allowCashOnDelivery?: boolean;
    allowRiderDecline?: boolean;
    actorUserId?: string;
    actorName?: string;
  }
) {
  const existing = (await db.prepare(`SELECT * FROM businesses WHERE id = ?`).get(businessId)) as
    | Record<string, unknown>
    | undefined;
  if (!existing) throw new DomainError('Business not found.', 404);

  const now = nowIso();
  await db
    .prepare(
      `UPDATE businesses
       SET supports_delivery = ?,
           delivery_fee = ?,
           delivery_assignment_mode = ?,
           allow_grouped_deliveries = ?,
           delivery_fee_bearer = ?,
           free_delivery_threshold = ?,
           min_delivery_order_amount = ?,
           max_delivery_distance_km = ?,
           allow_cash_on_delivery = ?,
           allow_rider_decline = ?,
           updated_at = ?
       WHERE id = ?`
    )
    .run(
      settings.supportsDelivery !== undefined ? (settings.supportsDelivery ? 1 : 0) : Number(existing.supports_delivery ?? 1),
      settings.deliveryFee !== undefined ? roundMoney(Math.max(0, settings.deliveryFee)) : Number(existing.delivery_fee ?? 0),
      settings.deliveryAssignmentMode || String(existing.delivery_assignment_mode || 'hybrid'),
      settings.allowGroupedDeliveries !== undefined ? (settings.allowGroupedDeliveries ? 1 : 0) : Number(existing.allow_grouped_deliveries ?? 0),
      settings.deliveryFeeBearer || String(existing.delivery_fee_bearer || 'customer'),
      settings.freeDeliveryThreshold !== undefined ? roundMoney(Math.max(0, settings.freeDeliveryThreshold)) : Number(existing.free_delivery_threshold ?? 0),
      settings.minDeliveryOrderAmount !== undefined ? roundMoney(Math.max(0, settings.minDeliveryOrderAmount)) : Number(existing.min_delivery_order_amount ?? 0),
      settings.maxDeliveryDistanceKm !== undefined ? Math.max(1, Number(settings.maxDeliveryDistanceKm)) : Number(existing.max_delivery_distance_km ?? 25),
      settings.allowCashOnDelivery !== undefined ? (settings.allowCashOnDelivery ? 1 : 0) : Number(existing.allow_cash_on_delivery ?? 1),
      settings.allowRiderDecline !== undefined ? (settings.allowRiderDecline ? 1 : 0) : Number(existing.allow_rider_decline ?? 1),
      now,
      businessId
    );

  if (settings.actorUserId) {
    await recordAuditLog(db, {
      businessId,
      actorUserId: settings.actorUserId,
      actorName: settings.actorName || 'Manager',
      action: 'delivery_settings_updated',
      entityType: 'business',
      entityId: businessId,
      newValue: settings,
    });
  }

  return db
    .prepare(
      `SELECT id, supports_delivery, delivery_fee, delivery_assignment_mode, allow_grouped_deliveries,
              delivery_fee_bearer, free_delivery_threshold, min_delivery_order_amount,
              max_delivery_distance_km, allow_cash_on_delivery, allow_rider_decline
       FROM businesses WHERE id = ?`
    )
    .get(businessId);
}

interface CandidateRiderRow {
  id: string;
  rider_type: 'business_owned' | 'external_pool';
  business_id: string | null;
  branch_id: string | null;
  user_id: string | null;
  external_provider_id: string | null;
  full_name: string;
  vehicle_type: string;
  delivery_zones_json: string;
  availability_status: string;
  max_active_deliveries: number;
  last_latitude: number | null;
  last_longitude: number | null;
  rating_avg: number;
  active_count: number;
}

export async function assignRiderToDelivery(
  db: DbClient,
  params: {
    deliveryId: string;
    businessId: string;
    riderId?: string | null;
    mode?: DeliveryAssignmentMode;
    vehicleTypePreference?: string;
    actorUserId?: string | null;
    actorName?: string;
    reason?: string;
  }
) {
  const delivery = (await db
    .prepare(`SELECT * FROM deliveries WHERE id = ? AND business_id = ?`)
    .get(params.deliveryId, params.businessId)) as
    | {
        id: string;
        delivery_ref: string;
        business_id: string;
        branch_id: string;
        order_id: string;
        customer_id: string | null;
        rider_id: string | null;
        zone_id: string | null;
        pickup_lat: number | null;
        pickup_lng: number | null;
        delivery_address: string;
        status: DeliveryStatus;
        assignment_mode: DeliveryAssignmentMode;
      }
    | undefined;

  if (!delivery) throw new DomainError('Delivery record not found for this business.', 404);
  if (TERMINAL_DELIVERY_STATUSES.includes(delivery.status)) {
    throw new DomainError(`Cannot assign a rider to a delivery that is already ${delivery.status}.`, 400);
  }

  const biz = (await db
    .prepare(`SELECT delivery_assignment_mode, allow_grouped_deliveries FROM businesses WHERE id = ?`)
    .get(params.businessId)) as { delivery_assignment_mode: string; allow_grouped_deliveries: number } | undefined;
  const mode = params.mode || (biz?.delivery_assignment_mode as DeliveryAssignmentMode) || 'hybrid';

  let selectedRider: CandidateRiderRow | undefined;

  if (params.riderId) {
    selectedRider = (await db
      .prepare(
        `SELECT r.*,
                (SELECT COUNT(*) FROM deliveries d WHERE d.rider_id = r.id AND d.status IN ('rider_assigned','accepted_by_rider','arrived_at_pickup','picked_up','on_the_way','arrived_at_destination')) AS active_count
         FROM riders r
         WHERE r.id = ?
           AND r.account_status = 'active'
           AND r.is_approved = 1
           AND (r.rider_type = 'external_pool' OR r.business_id = ?)`
      )
      .get(params.riderId, params.businessId)) as CandidateRiderRow | undefined;
    if (!selectedRider) {
      throw new DomainError('Rider not found, inactive, or not authorized for this business.', 404);
    }
    if (
      selectedRider.rider_type === 'business_owned' &&
      selectedRider.branch_id &&
      delivery.branch_id &&
      String(selectedRider.branch_id) !== String(delivery.branch_id)
    ) {
      throw new DomainError(
        `${selectedRider.full_name} belongs to another branch and cannot be assigned to this delivery.`,
        403,
        'FORBIDDEN_BRANCH'
      );
    }
    const maxCap = Math.max(1, biz?.allow_grouped_deliveries ? Number(selectedRider.max_active_deliveries || 1) : 1);
    if (Number(selectedRider.active_count || 0) >= maxCap && delivery.rider_id !== selectedRider.id) {
      throw new DomainError(`${selectedRider.full_name} has reached active delivery capacity (${maxCap}).`, 409);
    }
  } else {
    const candidates = (await db
      .prepare(
        `SELECT r.*,
                (SELECT COUNT(*) FROM deliveries d WHERE d.rider_id = r.id AND d.status IN ('rider_assigned','accepted_by_rider','arrived_at_pickup','picked_up','on_the_way','arrived_at_destination')) AS active_count
         FROM riders r
         WHERE r.account_status = 'active'
           AND r.is_approved = 1
           AND r.availability_status IN ('available', 'busy')
           AND (
             (r.rider_type = 'business_owned' AND r.business_id = ?)
             OR (r.rider_type = 'external_pool')
           )`
      )
      .all(params.businessId)) as CandidateRiderRow[];

    const eligible = candidates
      .filter((r) => {
        if (mode === 'auto_inhouse' && r.rider_type !== 'business_owned') return false;
        if (mode === 'external_pool' && r.rider_type !== 'external_pool') return false;
        if (
          r.rider_type === 'business_owned' &&
          r.branch_id &&
          delivery.branch_id &&
          String(r.branch_id) !== String(delivery.branch_id)
        ) {
          return false;
        }
        if (params.vehicleTypePreference && r.vehicle_type !== params.vehicleTypePreference) return false;
        const maxCap = Math.max(1, biz?.allow_grouped_deliveries ? Number(r.max_active_deliveries || 1) : 1);
        if (Number(r.active_count || 0) >= maxCap) return false;
        if (r.availability_status === 'offline') return false;
        if (r.availability_status === 'busy' && !biz?.allow_grouped_deliveries) return false;
        return true;
      })
      .sort((a, b) => {
        if (mode === 'hybrid' && a.rider_type !== b.rider_type) {
          return a.rider_type === 'business_owned' ? -1 : 1;
        }
        const aZones = safeJsonParse<string[]>(a.delivery_zones_json, []);
        const bZones = safeJsonParse<string[]>(b.delivery_zones_json, []);
        const aZoneHit = delivery.zone_id && aZones.includes(delivery.zone_id) ? 1 : 0;
        const bZoneHit = delivery.zone_id && bZones.includes(delivery.zone_id) ? 1 : 0;
        if (aZoneHit !== bZoneHit) return bZoneHit - aZoneHit;

        const aBranchHit = a.branch_id === delivery.branch_id ? 1 : 0;
        const bBranchHit = b.branch_id === delivery.branch_id ? 1 : 0;
        if (aBranchHit !== bBranchHit) return bBranchHit - aBranchHit;

        if (Number(a.active_count) !== Number(b.active_count)) {
          return Number(a.active_count) - Number(b.active_count);
        }

        if (
          typeof delivery.pickup_lat === 'number' &&
          typeof delivery.pickup_lng === 'number' &&
          typeof a.last_latitude === 'number' &&
          typeof a.last_longitude === 'number' &&
          typeof b.last_latitude === 'number' &&
          typeof b.last_longitude === 'number'
        ) {
          const da = haversineDistanceKm(delivery.pickup_lat, delivery.pickup_lng, a.last_latitude, a.last_longitude);
          const dbDist = haversineDistanceKm(delivery.pickup_lat, delivery.pickup_lng, b.last_latitude, b.last_longitude);
          if (da !== dbDist) return da - dbDist;
        }

        return Number(b.rating_avg || 5) - Number(a.rating_avg || 5);
      });

    selectedRider = eligible[0];
    if (!selectedRider) {
      return {
        assigned: false,
        reason: 'No eligible online rider available right now under current assignment rules.',
        deliveryId: delivery.id,
      };
    }
  }

  const now = nowIso();
  const assignmentId = newId('rass');

  await withTenantTransaction(params.businessId, async (tx) => {
    await tx
      .prepare(`UPDATE rider_assignments SET status = 'reassigned', responded_at = ? WHERE delivery_id = ? AND status = 'pending'`)
      .run(now, delivery.id);

    await tx
      .prepare(
        `INSERT INTO rider_assignments (
           id, delivery_id, business_id, rider_id, assignment_type, status, assigned_by_user_id, created_at
         ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`
      )
      .run(
        assignmentId,
        delivery.id,
        params.businessId,
        selectedRider!.id,
        params.riderId ? 'manual' : mode,
        params.actorUserId || null,
        now
      );

    await tx
      .prepare(
        `UPDATE deliveries
         SET rider_id = ?,
             external_provider_id = ?,
             assignment_mode = ?,
             status = 'rider_assigned',
             assigned_at = ?,
             updated_at = ?
         WHERE id = ? AND business_id = ?`
      )
      .run(
        selectedRider!.id,
        selectedRider!.external_provider_id || null,
        params.riderId ? 'manual' : mode,
        now,
        now,
        delivery.id,
        params.businessId
      );
  });

  if (selectedRider.user_id) {
    await createNotification(db, {
      businessId: params.businessId,
      recipientUserId: selectedRider.user_id,
      recipientRole: 'rider',
      category: 'delivery',
      title: `New Delivery Assignment: ${delivery.delivery_ref}`,
      message: `Pickup for order delivery to ${delivery.delivery_address}. Please accept or respond.`,
      linkUrl: '/rider',
    });
  }

  if (params.actorUserId) {
    await recordAuditLog(db, {
      businessId: params.businessId,
      branchId: delivery.branch_id,
      actorUserId: params.actorUserId,
      actorName: params.actorName || 'Dispatcher',
      action: 'delivery_rider_assigned',
      entityType: 'delivery',
      entityId: delivery.id,
      newValue: { riderId: selectedRider.id, riderName: selectedRider.full_name, mode, reason: params.reason || '' },
    });
  }

  emitBusinessEvent({
    type: 'delivery_update',
    businessId: params.businessId,
    branchId: delivery.branch_id,
    customerId: delivery.customer_id || undefined,
    riderId: selectedRider.id,
    reference: delivery.delivery_ref,
    summary: `Rider ${selectedRider.full_name} assigned to ${delivery.delivery_ref}`,
    timestamp: now,
  });

  return {
    assigned: true,
    assignmentId,
    deliveryId: delivery.id,
    riderId: selectedRider.id,
    riderName: selectedRider.full_name,
    riderType: selectedRider.rider_type,
  };
}

export async function getRiderWorkspace(db: DbClient, riderId: string) {
  const rider = (await db
    .prepare(
      `SELECT r.id, r.rider_ref, r.rider_type, r.business_id, r.branch_id, r.full_name, r.phone, r.email,
              r.photo_url, r.vehicle_type, r.vehicle_plate, r.account_status, r.availability_status,
              r.max_active_deliveries, r.is_approved, r.last_latitude, r.last_longitude, r.last_location_at,
              r.rating_avg, r.completed_deliveries, r.failed_deliveries,
              b.name AS business_name, b.allow_rider_decline, br.name AS branch_name
       FROM riders r
       LEFT JOIN businesses b ON b.id = r.business_id
       LEFT JOIN branches br ON br.id = r.branch_id
       WHERE r.id = ?`
    )
    .get(riderId)) as Record<string, unknown> | undefined;
  if (!rider) throw new DomainError('Rider profile not found.', 404);

  const activeDeliveries = (await db
    .prepare(
      `SELECT d.*, o.order_ref, o.total_amount, o.payment_status, o.status AS order_status,
              o.customer_name, c.phone AS customer_phone, b.name AS business_name, b.currency,
              b.allow_rider_decline,
              ra.id AS assignment_id, ra.status AS assignment_status
       FROM deliveries d
       JOIN orders o ON o.id = d.order_id
       JOIN businesses b ON b.id = d.business_id
       LEFT JOIN customers c ON c.id = o.customer_id
       LEFT JOIN rider_assignments ra ON ra.delivery_id = d.id AND ra.rider_id = d.rider_id AND ra.status IN ('pending','accepted')
       WHERE d.rider_id = ?
         AND d.status NOT IN ('delivered','completed','cancelled','failed')
       ORDER BY d.created_at DESC`
    )
    .all(riderId)) as Array<Record<string, unknown>>;

  const completedRows = (await db
    .prepare(
      `SELECT d.id, d.delivery_ref, d.business_id, d.status, d.delivery_fee, d.rider_payout_amount,
              d.cash_expected, d.cash_collected, d.cash_remitted, d.cash_reconciliation_status,
              d.delivery_address, d.delivered_at, d.completed_at, d.cancelled_at, d.created_at,
              o.order_ref, o.total_amount, o.customer_name, c.phone AS customer_phone, b.name AS business_name, b.currency
       FROM deliveries d
       JOIN orders o ON o.id = d.order_id
       JOIN businesses b ON b.id = d.business_id
       LEFT JOIN customers c ON c.id = o.customer_id
       WHERE d.rider_id = ?
         AND d.status IN ('delivered','completed','cancelled','failed')
       ORDER BY d.updated_at DESC
       LIMIT 40`
    )
    .all(riderId)) as Array<Record<string, unknown>>;

  const completedDeliveries = completedRows.map((row) => ({
    ...row,
    customer_phone: maskPhoneNumber(String(row.customer_phone || '')),
    delivery_address: maskAddressSummary(String(row.delivery_address || '')),
    privacyRedacted: true,
  }));

  const cashSummary = (await db
    .prepare(
      `SELECT
         COALESCE(SUM(d.cash_expected), 0) AS total_expected,
         COALESCE(SUM(d.cash_collected), 0) AS total_collected,
         COALESCE(SUM(d.cash_remitted), 0) AS total_remitted,
         COALESCE((SELECT SUM(l.amount) FROM rider_cash_ledger l WHERE l.rider_id = ? AND l.entry_type = 'rider_payout'), 0) AS total_payouts
       FROM deliveries d
       WHERE d.rider_id = ?`
    )
    .get(riderId, riderId)) as Record<string, unknown> | undefined;

  return {
    rider,
    activeDeliveries,
    completedDeliveries,
    cashSummary: cashSummary || { total_expected: 0, total_collected: 0, total_remitted: 0, total_payouts: 0 },
  };
}

export async function setRiderAvailability(
  db: DbClient,
  riderId: string,
  availabilityStatus: 'offline' | 'available' | 'busy'
) {
  const rider = (await db
    .prepare(`SELECT id, account_status, business_id, branch_id FROM riders WHERE id = ?`)
    .get(riderId)) as { id: string; account_status: string; business_id: string | null; branch_id: string | null } | undefined;
  if (!rider) throw new DomainError('Rider not found.', 404);
  if (rider.account_status !== 'active') throw new DomainError('Suspended or pending riders cannot go online.', 403);
  if (rider.business_id && rider.branch_id && availabilityStatus !== 'offline') {
    await assertBranchOperational(db, rider.business_id, rider.branch_id, 'rider availability updates');
  }

  const now = nowIso();
  await db
    .prepare(`UPDATE riders SET availability_status = ?, updated_at = ? WHERE id = ?`)
    .run(availabilityStatus, now, riderId);

  if (rider.business_id) {
    emitBusinessEvent({
      type: 'delivery_update',
      businessId: rider.business_id,
      branchId: rider.branch_id || undefined,
      riderId,
      summary: `Rider status updated to ${availabilityStatus}`,
      timestamp: now,
    });
  }
  return { riderId, availabilityStatus };
}

export async function respondToRiderAssignment(
  db: DbClient,
  params: {
    deliveryId: string;
    riderId: string;
    userId: string;
    decision: 'accept' | 'decline';
    reason?: string;
  }
) {
  const delivery = (await db
    .prepare(`SELECT * FROM deliveries WHERE id = ? AND rider_id = ?`)
    .get(params.deliveryId, params.riderId)) as
    | {
        id: string;
        delivery_ref: string;
        business_id: string;
        branch_id: string;
        order_id: string;
        customer_id: string | null;
        rider_id: string | null;
        status: DeliveryStatus;
      }
    | undefined;

  if (!delivery) throw new DomainError('Delivery assignment not found for this rider.', 404);
  if (delivery.status !== 'rider_assigned' && delivery.status !== 'awaiting_rider') {
    throw new DomainError(`Cannot ${params.decision} delivery in state ${delivery.status}.`, 400);
  }

  const biz = (await db
    .prepare(`SELECT allow_rider_decline FROM businesses WHERE id = ?`)
    .get(delivery.business_id)) as { allow_rider_decline: number } | undefined;
  if (params.decision === 'decline' && biz && Number(biz.allow_rider_decline) === 0) {
    throw new DomainError('This business policy requires contacting dispatch instead of declining assignments directly.', 403);
  }
  if (params.decision === 'decline' && !(params.reason || '').trim()) {
    throw new DomainError('Please provide a reason when declining a delivery assignment.', 400);
  }

  const now = nowIso();
  await withTenantTransaction(delivery.business_id, async (tx) => {
    if (params.decision === 'accept') {
      await tx
        .prepare(
          `UPDATE rider_assignments SET status = 'accepted', responded_at = ?
           WHERE delivery_id = ? AND rider_id = ? AND status = 'pending'`
        )
        .run(now, delivery.id, params.riderId);
      await tx
        .prepare(
          `UPDATE deliveries
           SET status = 'accepted_by_rider', accepted_at = ?, tracking_enabled = 1, updated_at = ?
           WHERE id = ?`
        )
        .run(now, now, delivery.id);
    } else {
      await tx
        .prepare(
          `UPDATE rider_assignments SET status = 'declined', decline_reason = ?, responded_at = ?
           WHERE delivery_id = ? AND rider_id = ? AND status = 'pending'`
        )
        .run((params.reason || '').trim(), now, delivery.id, params.riderId);
      await tx
        .prepare(
          `UPDATE deliveries SET rider_id = NULL, external_provider_id = NULL, status = 'awaiting_rider', updated_at = ?
           WHERE id = ?`
        )
        .run(now, delivery.id);
      await notifyManagement(tx, delivery.business_id, {
        category: 'delivery',
        title: `Rider Declined ${delivery.delivery_ref}`,
        message: `Reason: ${(params.reason || '').trim()}. Delivery returned to dispatch queue.`,
        linkUrl: '/manager',
      });
    }
  });

  // Update rider availability outside tenant-locked transaction so external_pool riders (business_id IS NULL) pass strict RLS
  if (params.decision === 'accept') {
    await db
      .prepare(`UPDATE riders SET availability_status = 'busy', updated_at = ? WHERE id = ?`)
      .run(now, params.riderId);
  }

  if (params.decision !== 'decline') {
    emitBusinessEvent({
      type: 'delivery_update',
      businessId: delivery.business_id,
      branchId: delivery.branch_id,
      customerId: delivery.customer_id || undefined,
      riderId: params.riderId,
      reference: delivery.delivery_ref,
      summary: `Rider accepted ${delivery.delivery_ref}`,
      timestamp: now,
    });
  }

  return { deliveryId: delivery.id, decision: params.decision, status: params.decision === 'accept' ? 'accepted_by_rider' : 'awaiting_rider' };
}

export async function updateDeliveryMilestone(
  db: DbClient,
  params: {
    deliveryId: string;
    businessId?: string;
    riderId?: string;
    actorUserId: string;
    actorName: string;
    newStatus:
      | 'arrived_at_pickup'
      | 'picked_up'
      | 'on_the_way'
      | 'arrived_at_destination'
      | 'delivered'
      | 'completed'
      | 'cancelled';
    reason?: string;
    cashCollected?: number;
  }
) {
  const delivery = (await db.prepare(`SELECT * FROM deliveries WHERE id = ?`).get(params.deliveryId)) as
    | {
        id: string;
        delivery_ref: string;
        business_id: string;
        branch_id: string;
        order_id: string;
        customer_id: string | null;
        rider_id: string | null;
        status: DeliveryStatus;
        cash_expected: number;
        cash_collected: number;
      }
    | undefined;

  if (!delivery) throw new DomainError('Delivery not found.', 404);
  if (params.businessId && delivery.business_id !== params.businessId) {
    throw new DomainError('Cross-tenant delivery access forbidden.', 403);
  }
  if (params.riderId && delivery.rider_id !== params.riderId) {
    throw new DomainError('This delivery is not assigned to your rider account.', 403);
  }
  if (delivery.status === 'cancelled' || delivery.status === 'completed') {
    throw new DomainError(`Delivery is already ${delivery.status}.`, 400);
  }

  const now = nowIso();
  const isTerminal = TERMINAL_DELIVERY_STATUSES.includes(params.newStatus);
  const trackingEnabled = isTerminal ? 0 : 1;

  await withTenantTransaction(delivery.business_id, async (tx) => {
    const tsColMap: Record<string, string | null> = {
      arrived_at_pickup: 'arrived_pickup_at',
      picked_up: 'picked_up_at',
      on_the_way: 'on_the_way_at',
      arrived_at_destination: 'arrived_dest_at',
      delivered: 'delivered_at',
      completed: 'completed_at',
      cancelled: 'cancelled_at',
    };
    const tsCol = tsColMap[params.newStatus];
    const cashVal =
      typeof params.cashCollected === 'number' && params.cashCollected > 0
        ? roundMoney(params.cashCollected)
        : Number(delivery.cash_collected || 0);
    const cashStatus =
      Number(delivery.cash_expected || 0) <= 0
        ? 'not_applicable'
        : cashVal >= Number(delivery.cash_expected || 0)
        ? 'collected'
        : cashVal > 0
        ? 'partial'
        : 'pending';

    await tx
      .prepare(
        `UPDATE deliveries
         SET status = ?,
             tracking_enabled = ?,
             ${tsCol ? `${tsCol} = ?,` : ''}
             ${params.newStatus === 'cancelled' ? 'cancellation_reason = ?,' : ''}
             cash_collected = ?,
             cash_reconciliation_status = ?,
             updated_at = ?
         WHERE id = ?`
      )
      .run(
        params.newStatus,
        trackingEnabled,
        ...(tsCol ? [now] : []),
        ...(params.newStatus === 'cancelled' ? [(params.reason || 'Cancelled').trim()] : []),
        cashVal,
        cashStatus,
        now,
        delivery.id
      );

    if (
      params.newStatus === 'picked_up' ||
      params.newStatus === 'on_the_way' ||
      params.newStatus === 'arrived_at_destination'
    ) {
      await tx
        .prepare(
          `UPDATE orders SET status = 'out_for_delivery', fulfillment_stage = 'out_for_delivery', updated_at = ?
           WHERE id = ? AND status NOT IN ('completed','cancelled','rejected')`
        )
        .run(now, delivery.order_id);
      await tx
        .prepare(
          `UPDATE department_orders SET status = 'out_for_delivery', updated_at = ?
           WHERE order_id = ? AND status IN ('ready','accepted','preparing')`
        )
        .run(now, delivery.order_id);
    } else if (params.newStatus === 'delivered' || params.newStatus === 'completed') {
      await tx
        .prepare(
          `UPDATE orders SET status = 'completed', fulfillment_stage = '', updated_at = ?
           WHERE id = ? AND status != 'cancelled'`
        )
        .run(now, delivery.order_id);
      await tx
        .prepare(
          `UPDATE department_orders SET status = 'completed', updated_at = ?
           WHERE order_id = ? AND status NOT IN ('cancelled','rejected')`
        )
        .run(now, delivery.order_id);
      if (delivery.rider_id) {
        await tx
          .prepare(
            `UPDATE rider_assignments SET status = 'completed', responded_at = COALESCE(responded_at, ?)
             WHERE delivery_id = ? AND rider_id = ? AND status IN ('pending','accepted')`
          )
          .run(now, delivery.id, delivery.rider_id);
      }
    } else if (params.newStatus === 'cancelled' && delivery.rider_id) {
      await tx
        .prepare(
          `UPDATE rider_assignments SET status = 'cancelled', responded_at = COALESCE(responded_at, ?)
           WHERE delivery_id = ? AND rider_id = ? AND status IN ('pending','accepted')`
        )
        .run(now, delivery.id, delivery.rider_id);
    }

    if (typeof params.cashCollected === 'number' && params.cashCollected > 0 && delivery.rider_id) {
      const dedupeKey = `cash_collected:${delivery.id}:${delivery.rider_id}`;
      await tx
        .prepare(
          `INSERT INTO rider_cash_ledger (
             id, business_id, branch_id, delivery_id, rider_id, entry_type, amount, payment_method,
             notes, recorded_by_user_id, recorded_by_name, dedupe_key, created_at
           ) VALUES (?, ?, ?, ?, ?, 'cash_collected', ?, 'cash', ?, ?, ?, ?, ?)
           ON CONFLICT (dedupe_key) DO UPDATE SET amount = EXCLUDED.amount, notes = EXCLUDED.notes`
        )
        .run(
          newId('rcash'),
          delivery.business_id,
          delivery.branch_id,
          delivery.id,
          delivery.rider_id,
          roundMoney(params.cashCollected),
          `Cash collected on delivery ${delivery.delivery_ref}`,
          params.actorUserId,
          params.actorName,
          dedupeKey,
          now
        );
    }

    await recordAuditLog(tx, {
      businessId: delivery.business_id,
      branchId: delivery.branch_id,
      actorUserId: params.actorUserId,
      actorName: params.actorName,
      action: `delivery_${params.newStatus}`,
      entityType: 'delivery',
      entityId: delivery.id,
      previousValue: { status: delivery.status },
      newValue: { status: params.newStatus, trackingEnabled, cashCollected: params.cashCollected },
    });
  });

  // Update rider trip stats & availability outside tenant-locked transaction so external_pool riders succeed under Supabase RLS
  if (delivery.rider_id && (params.newStatus === 'delivered' || params.newStatus === 'completed')) {
    await db
      .prepare(`UPDATE riders SET completed_deliveries = completed_deliveries + 1, updated_at = ? WHERE id = ?`)
      .run(now, delivery.rider_id);
  }
  if (isTerminal && delivery.rider_id) {
    const remaining = (await db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM deliveries
         WHERE rider_id = ? AND id != ?
           AND status IN ('rider_assigned','accepted_by_rider','arrived_at_pickup','picked_up','on_the_way','arrived_at_destination')`
      )
      .get(delivery.rider_id, delivery.id)) as { cnt: number } | undefined;
    if (Number(remaining?.cnt || 0) === 0) {
      await db
        .prepare(
          `UPDATE riders SET availability_status = CASE WHEN availability_status = 'offline' THEN 'offline' ELSE 'available' END, updated_at = ? WHERE id = ?`
        )
        .run(now, delivery.rider_id);
    }
  }

  emitBusinessEvent({
    type: 'delivery_update',
    businessId: delivery.business_id,
    branchId: delivery.branch_id,
    customerId: delivery.customer_id || undefined,
    riderId: delivery.rider_id || undefined,
    reference: delivery.delivery_ref,
    summary: `Delivery ${delivery.delivery_ref} updated to ${params.newStatus}`,
    timestamp: now,
  });

  return { deliveryId: delivery.id, status: params.newStatus, trackingEnabled: Boolean(trackingEnabled) };
}

export async function recordRiderGpsLocation(
  db: DbClient,
  params: {
    deliveryId: string;
    riderId: string;
    latitude: number;
    longitude: number;
    accuracyM?: number;
    heading?: number;
    speedMps?: number;
  }
) {
  if (
    !Number.isFinite(params.latitude) ||
    !Number.isFinite(params.longitude) ||
    params.latitude < -90 ||
    params.latitude > 90 ||
    params.longitude < -180 ||
    params.longitude > 180
  ) {
    throw new DomainError('Invalid GPS latitude or longitude.', 400);
  }

  const delivery = (await db
    .prepare(
      `SELECT id, business_id, branch_id, customer_id, rider_id, status, tracking_enabled
       FROM deliveries WHERE id = ?`
    )
    .get(params.deliveryId)) as
    | {
        id: string;
        business_id: string;
        branch_id: string;
        customer_id: string | null;
        rider_id: string | null;
        status: DeliveryStatus;
        tracking_enabled: number;
      }
    | undefined;

  if (!delivery) throw new DomainError('Delivery not found.', 404);
  if (delivery.rider_id !== params.riderId) {
    throw new DomainError('You are not the active rider for this delivery.', 403);
  }
  if (!ACTIVE_GPS_DELIVERY_STATUSES.includes(delivery.status) || Number(delivery.tracking_enabled) !== 1) {
    throw new DomainError(
      `Live GPS tracking is disabled because delivery status is '${delivery.status}'.`,
      400
    );
  }

  const now = nowIso();
  await withTenantTransaction(delivery.business_id, async (tx) => {
    await tx
      .prepare(
        `INSERT INTO delivery_location_updates (
           id, delivery_id, business_id, rider_id, latitude, longitude, accuracy_m, heading, speed_mps, recorded_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        newId('dloc'),
        delivery.id,
        delivery.business_id,
        params.riderId,
        params.latitude,
        params.longitude,
        Number(params.accuracyM || 0),
        Number(params.heading || 0),
        Number(params.speedMps || 0),
        now
      );
    await tx
      .prepare(`UPDATE deliveries SET last_latitude = ?, last_longitude = ?, last_location_at = ?, updated_at = ? WHERE id = ?`)
      .run(params.latitude, params.longitude, now, now, delivery.id);
  });

  // Update rider latest coordinates outside tenant-locked transaction for external_pool RLS compatibility
  await db
    .prepare(`UPDATE riders SET last_latitude = ?, last_longitude = ?, last_location_at = ?, updated_at = ? WHERE id = ?`)
    .run(params.latitude, params.longitude, now, now, params.riderId);

  emitBusinessEvent({
    type: 'rider_location',
    businessId: delivery.business_id,
    branchId: delivery.branch_id,
    customerId: delivery.customer_id || undefined,
    riderId: params.riderId,
    reference: delivery.id,
    summary: `Location updated for active delivery`,
    timestamp: now,
  });

  return { deliveryId: delivery.id, latitude: params.latitude, longitude: params.longitude, recordedAt: now };
}

export async function reconcileRiderCashRemittance(
  db: DbClient,
  params: {
    deliveryId: string;
    businessId: string;
    amountRemitted: number;
    riderPayoutAmount?: number;
    notes?: string;
    idempotencyKey?: string;
    actorUserId: string;
    actorName: string;
  }
) {
  if (params.amountRemitted < 0) throw new DomainError('Remitted amount cannot be negative.', 400);

  if (params.idempotencyKey) {
    const existingEntry = (await db
      .prepare(`SELECT id FROM rider_cash_ledger WHERE dedupe_key = ? AND business_id = ?`)
      .get(params.idempotencyKey, params.businessId)) as { id: string } | undefined;
    if (existingEntry) {
      const curDel = (await db
        .prepare(`SELECT cash_remitted, cash_reconciliation_status FROM deliveries WHERE id = ? AND business_id = ?`)
        .get(params.deliveryId, params.businessId)) as
        | { cash_remitted: number; cash_reconciliation_status: string }
        | undefined;
      return {
        deliveryId: params.deliveryId,
        totalRemitted: Number(curDel?.cash_remitted || 0),
        cashReconciliationStatus: String(curDel?.cash_reconciliation_status || 'reconciled'),
        deduplicated: true,
      };
    }
  }

  const delivery = (await db
    .prepare(`SELECT * FROM deliveries WHERE id = ? AND business_id = ?`)
    .get(params.deliveryId, params.businessId)) as
    | {
        id: string;
        delivery_ref: string;
        business_id: string;
        branch_id: string;
        order_id: string;
        rider_id: string | null;
        cash_expected: number;
        cash_collected: number;
        cash_remitted: number;
        cash_reconciliation_status: string;
      }
    | undefined;
  if (!delivery) throw new DomainError('Delivery not found for this business.', 404);
  if (!delivery.rider_id) throw new DomainError('No rider associated with this delivery.', 400);

  const order = (await db
    .prepare(`SELECT folio_id, order_ref, total_amount FROM orders WHERE id = ?`)
    .get(delivery.order_id)) as { folio_id: string | null; order_ref: string; total_amount: number } | undefined;

  const now = nowIso();
  const addRemitted = roundMoney(params.amountRemitted);
  const currentRemitted = roundMoney(Number(delivery.cash_remitted || 0));
  const targetCash = roundMoney(Math.max(Number(delivery.cash_expected || 0), Number(delivery.cash_collected || 0)));

  if (addRemitted > 0 && targetCash > 0 && currentRemitted >= targetCash) {
    throw new DomainError('Cash for this delivery has already been fully reconciled.', 409, 'ALREADY_RECONCILED');
  }
  const newTotalRemitted = roundMoney(currentRemitted + addRemitted);
  if (addRemitted > 0 && targetCash > 0 && newTotalRemitted > targetCash + 0.01) {
    throw new DomainError(
      `Remitted amount exceeds outstanding cash balance (${roundMoney(targetCash - currentRemitted)} remaining).`,
      400,
      'OVER_REMITTANCE_BLOCKED'
    );
  }
  const reconStatus =
    newTotalRemitted >= targetCash && targetCash > 0 ? 'reconciled' : newTotalRemitted > 0 ? 'partial' : 'pending';
  const openShift = (await db
    .prepare(
      `SELECT id FROM shifts WHERE business_id = ? AND branch_id = ? AND status = 'open' ORDER BY opened_at DESC LIMIT 1`
    )
    .get(delivery.business_id, delivery.branch_id)) as { id: string } | undefined;
  const shift = openShift || { id: null as unknown as string };

  await withTenantTransaction(delivery.business_id, async (tx) => {
    await tx
      .prepare(
        `UPDATE deliveries
         SET cash_remitted = ?,
             rider_payout_amount = COALESCE(NULLIF(?, 0), rider_payout_amount),
             cash_reconciliation_status = ?,
             updated_at = ?
         WHERE id = ?`
      )
      .run(newTotalRemitted, roundMoney(params.riderPayoutAmount || 0), reconStatus, now, delivery.id);

    if (addRemitted > 0) {
      const dedupeKey = params.idempotencyKey || `remit:${delivery.id}:${newTotalRemitted}:${params.actorUserId}`;
      await tx
        .prepare(
          `INSERT INTO rider_cash_ledger (
             id, business_id, branch_id, delivery_id, rider_id, entry_type, amount, payment_method,
             notes, recorded_by_user_id, recorded_by_name, shift_id, dedupe_key, created_at
           ) VALUES (?, ?, ?, ?, ?, 'cash_remitted', ?, 'cash', ?, ?, ?, ?, ?, ?)
           ON CONFLICT (dedupe_key) DO NOTHING`
        )
        .run(
          newId('rcash'),
          delivery.business_id,
          delivery.branch_id,
          delivery.id,
          delivery.rider_id,
          addRemitted,
          params.notes || `Cash remitted by rider for ${delivery.delivery_ref}`,
          params.actorUserId,
          params.actorName,
          shift.id,
          dedupeKey,
          now
        );

      const payRef = `COD-${delivery.delivery_ref}-${Math.round(newTotalRemitted * 100)}`;
      const existingPay = (await tx
        .prepare(`SELECT id FROM payments WHERE business_id = ? AND payment_ref = ?`)
        .get(delivery.business_id, payRef)) as { id: string } | undefined;
      if (!existingPay) {
        await tx
          .prepare(
            `INSERT INTO payments (
               id, payment_ref, business_id, branch_id, shift_id, order_id, folio_id,
               receipt_number, payment_method, payment_type, amount, platform_fee_amount, net_business_amount,
               status, reconciliation_status, gateway_used, provider_ref, notes,
               recorded_by_user_id, recorded_by_name, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'cash', 'payment', ?, 0, ?, 'completed', 'successful', 'rider_cod', ?, ?, ?, ?, ?)`
          )
          .run(
            newId('pay'),
            payRef,
            delivery.business_id,
            delivery.branch_id,
            shift.id,
            delivery.order_id,
            order?.folio_id || null,
            payRef,
            addRemitted,
            addRemitted,
            `cod:${delivery.id}`,
            `Rider COD cash remittance for ${delivery.delivery_ref}`,
            params.actorUserId,
            params.actorName,
            now
          );
      }
      if (reconStatus === 'reconciled') {
        await tx
          .prepare(`UPDATE orders SET payment_status = 'paid', amount_paid = total_amount, updated_at = ? WHERE id = ? AND payment_status != 'paid'`)
          .run(now, delivery.order_id);
      }
    }

    if (params.riderPayoutAmount && params.riderPayoutAmount > 0) {
      const payoutKey = `payout:${delivery.id}:${delivery.rider_id}`;
      await tx
        .prepare(
          `INSERT INTO rider_cash_ledger (
             id, business_id, branch_id, delivery_id, rider_id, entry_type, amount, payment_method,
             notes, recorded_by_user_id, recorded_by_name, shift_id, dedupe_key, created_at
           ) VALUES (?, ?, ?, ?, ?, 'rider_payout', ?, 'cash', ?, ?, ?, ?, ?, ?)
           ON CONFLICT (dedupe_key) DO NOTHING`
        )
        .run(
          newId('rcash'),
          delivery.business_id,
          delivery.branch_id,
          delivery.id,
          delivery.rider_id,
          roundMoney(params.riderPayoutAmount),
          `Rider payout for ${delivery.delivery_ref}`,
          params.actorUserId,
          params.actorName,
          shift.id,
          payoutKey,
          now
        );
    }
  });

  await recordAuditLog(db, {
    businessId: delivery.business_id,
    branchId: delivery.branch_id,
    actorUserId: params.actorUserId,
    actorName: params.actorName,
    action: 'rider_cash_reconciled',
    entityType: 'delivery',
    entityId: delivery.id,
    newValue: { amountRemitted: addRemitted, totalRemitted: newTotalRemitted, reconStatus },
  });

  return { deliveryId: delivery.id, totalRemitted: newTotalRemitted, cashReconciliationStatus: reconStatus };
}

export async function reportDeliveryIssue(
  db: DbClient,
  params: {
    deliveryId: string;
    reportedByUserId: string;
    reportedByRole: string;
    issueType: string;
    severity?: 'low' | 'medium' | 'high' | 'critical';
    description: string;
  }
) {
  if (!params.description.trim()) throw new DomainError('Please describe the delivery issue.', 400);

  const delivery = (await db
    .prepare(`SELECT id, delivery_ref, business_id, branch_id, order_id, customer_id FROM deliveries WHERE id = ?`)
    .get(params.deliveryId)) as
    | {
        id: string;
        delivery_ref: string;
        business_id: string;
        branch_id: string;
        order_id: string;
        customer_id: string | null;
      }
    | undefined;
  if (!delivery) throw new DomainError('Delivery not found.', 404);

  const issueId = newId('diss');
  const now = nowIso();
  const writeIssueInTenantTx = async (tx: DbClient) => {
    await tx
      .prepare(
        `INSERT INTO delivery_issues (
           id, delivery_id, order_id, business_id, reported_by_user_id, reported_by_role,
           issue_type, severity, description, status, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`
      )
      .run(
        issueId,
        delivery.id,
        delivery.order_id,
        delivery.business_id,
        params.reportedByUserId,
        params.reportedByRole,
        params.issueType,
        params.severity || 'medium',
        params.description.trim(),
        now
      );

    await notifyManagement(tx, delivery.business_id, {
      category: 'delivery',
      title: `Delivery Issue Reported (${delivery.delivery_ref})`,
      message: `${params.issueType.replace(/_/g, ' ')}: ${params.description.trim()}`,
      linkUrl: '/manager',
    });
  };
  if (db.dialect === 'postgres' && db.rlsContext !== 'tenant') {
    await withTenantTransaction(delivery.business_id, writeIssueInTenantTx);
  } else {
    await writeIssueInTenantTx(db);
  }

  emitBusinessEvent({
    type: 'delivery_update',
    businessId: delivery.business_id,
    branchId: delivery.branch_id,
    customerId: delivery.customer_id || undefined,
    reference: delivery.delivery_ref,
    summary: `Issue reported on ${delivery.delivery_ref}: ${params.issueType}`,
    timestamp: now,
  });

  return { issueId, status: 'open' };
}

export async function resolveDeliveryIssue(
  db: DbClient,
  params: {
    issueId: string;
    businessId: string;
    actorUserId: string;
    actorName: string;
    status: 'under_review' | 'resolved' | 'escalated';
    resolutionNotes: string;
    newRiderId?: string;
  }
) {
  if (!params.resolutionNotes.trim()) {
    throw new DomainError('Resolution notes are required.', 400);
  }
  const issue = (await db
    .prepare(`SELECT id, delivery_id, business_id FROM delivery_issues WHERE id = ? AND business_id = ?`)
    .get(params.issueId, params.businessId)) as { id: string; delivery_id: string; business_id: string } | undefined;
  if (!issue) throw new DomainError('Delivery issue not found for this business.', 404);

  const now = nowIso();
  await db
    .prepare(
      `UPDATE delivery_issues
       SET status = ?, resolution_notes = ?, resolved_by_user_id = ?, resolved_at = ?
       WHERE id = ? AND business_id = ?`
    )
    .run(
      params.status,
      params.resolutionNotes.trim(),
      params.actorUserId,
      params.status === 'resolved' ? now : null,
      issue.id,
      params.businessId
    );

  if (params.newRiderId) {
    await assignRiderToDelivery(db, {
      deliveryId: issue.delivery_id,
      businessId: params.businessId,
      riderId: params.newRiderId,
      actorUserId: params.actorUserId,
      actorName: params.actorName,
      reason: `Reassigned via issue resolution: ${params.resolutionNotes}`,
    });
  }

  await recordAuditLog(db, {
    businessId: params.businessId,
    actorUserId: params.actorUserId,
    actorName: params.actorName,
    action: 'delivery_issue_resolved',
    entityType: 'delivery_issue',
    entityId: issue.id,
    newValue: { status: params.status, resolutionNotes: params.resolutionNotes, newRiderId: params.newRiderId },
  });

  return { issueId: issue.id, status: params.status };
}
