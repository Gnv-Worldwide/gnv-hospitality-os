import { NextRequest, NextResponse } from 'next/server';
import { withTenantTransaction } from '@/lib/db/client';
import {
  buildSqlBranchFilter,
  getAuthorizedBranchIds,
  requirePermission,
  requireSession,
  requireTenantStaffSession,
  resolveScopedBranchFilter,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import {
  listBusinessRiders,
  listDeliveryZones,
  updateBusinessDeliverySettings,
} from '@/lib/domain/delivery';
import { runDepartmentOrderEscalationSweep } from '@/lib/domain/order-workflow';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    requirePermission(session, PERMISSIONS.DELIVERY_MANAGE);
    const { searchParams } = new URL(req.url);
    const branchId = searchParams.get('branchId') || null;

    await withTenantTransaction(session.businessId, (tx) =>
      runDepartmentOrderEscalationSweep(tx, session.businessId)
    ).catch(() => 0);

    const payload = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      const scope = await resolveScopedBranchFilter(session, branchId, 'view delivery operations', { tx });
      const fBr = buildSqlBranchFilter('id', scope);
      const fDeliv = buildSqlBranchFilter('d.branch_id', scope);
      const fDq = buildSqlBranchFilter('dq.branch_id', scope);

      const [
        settings,
        zonesAll,
        ridersAll,
        branches,
        deliveries,
        issues,
        escalatedDeptOrders,
        pendingDeptOrders,
        cashLedger,
      ] = await Promise.all([
        tx
          .prepare(
            `SELECT id, name, currency, supports_delivery, delivery_fee, delivery_assignment_mode,
                    allow_grouped_deliveries, delivery_fee_bearer, free_delivery_threshold,
                    min_delivery_order_amount, max_delivery_distance_km, allow_cash_on_delivery, allow_rider_decline
             FROM businesses WHERE id = ?`
          )
          .get(session.businessId),
        listDeliveryZones(tx, session.businessId, branchId, false),
        listBusinessRiders(tx, session.businessId, true),
        tx
          .prepare(`SELECT id, name, code, address FROM branches WHERE business_id = ? AND is_active = 1 ${fBr.clause}`)
          .all(session.businessId, ...fBr.args),
        tx
          .prepare(
            `SELECT d.*, o.order_ref, o.total_amount, o.payment_status, o.payment_choice, o.status AS order_status,
                    o.customer_name, c.phone AS customer_phone, o.estimated_ready_at, o.estimated_delivery_at,
                    r.full_name AS rider_name, r.rider_type, r.phone AS rider_phone, r.vehicle_type, r.vehicle_plate,
                    br.name AS branch_name, dz.name AS zone_name
             FROM deliveries d
             JOIN orders o ON o.id = d.order_id
             LEFT JOIN customers c ON c.id = o.customer_id
             LEFT JOIN riders r ON r.id = d.rider_id
             LEFT JOIN branches br ON br.id = d.branch_id
             LEFT JOIN delivery_zones dz ON dz.id = d.zone_id
             WHERE d.business_id = ? ${fDeliv.clause}
             ORDER BY d.created_at DESC
             LIMIT 100`
          )
          .all(session.businessId, ...fDeliv.args),
        tx
          .prepare(
            `SELECT di.*, d.delivery_ref, o.order_ref
             FROM delivery_issues di
             JOIN deliveries d ON d.id = di.delivery_id
             JOIN orders o ON o.id = di.order_id
             WHERE di.business_id = ? ${fDeliv.clause}
             ORDER BY di.created_at DESC LIMIT 50`
          )
          .all(session.businessId, ...fDeliv.args),
        tx
          .prepare(
            `SELECT dq.id, dq.order_id, dq.department_id, dq.status, dq.escalated_at, dq.escalation_reason, dq.response_deadline_at,
                    dep.name AS department_name, o.order_ref, o.order_type, o.customer_name, o.created_at AS order_created_at
             FROM department_orders dq
             JOIN departments dep ON dep.id = dq.department_id
             JOIN orders o ON o.id = dq.order_id
             WHERE dq.business_id = ? ${fDq.clause} AND dq.status = 'received' AND dq.escalated_at IS NOT NULL
             ORDER BY dq.escalated_at DESC LIMIT 30`
          )
          .all(session.businessId, ...fDq.args),
        tx
          .prepare(
            `SELECT dq.id, dq.order_id, dq.department_id, dq.status, dq.estimated_prep_minutes, dq.estimated_ready_at,
                    dq.response_deadline_at, dq.escalated_at, dep.name AS department_name,
                    o.order_ref, o.order_type, o.customer_name, o.created_at AS order_created_at
             FROM department_orders dq
             JOIN departments dep ON dep.id = dq.department_id
             JOIN orders o ON o.id = dq.order_id
             WHERE dq.business_id = ? ${fDq.clause} AND dq.status IN ('received','accepted','preparing','ready')
             ORDER BY dq.created_at DESC LIMIT 60`
          )
          .all(session.businessId, ...fDq.args),
        tx
          .prepare(
            `SELECT l.*, d.delivery_ref, r.full_name AS rider_name
             FROM rider_cash_ledger l
             JOIN deliveries d ON d.id = l.delivery_id
             JOIN riders r ON r.id = l.rider_id
             WHERE l.business_id = ? ${fDeliv.clause}
             ORDER BY l.created_at DESC LIMIT 60`
          )
          .all(session.businessId, ...fDeliv.args),
      ]);

      const zones = scope.allBranches
        ? zonesAll
        : (zonesAll as Array<Record<string, unknown>>).filter(
            (z) => !z.branch_id || scope.branchIds.includes(String(z.branch_id))
          );
      const riders = scope.allBranches
        ? ridersAll
        : {
            ...ridersAll,
            ownRiders: ridersAll.ownRiders.filter(
              (r) => !r.branch_id || scope.branchIds.includes(String(r.branch_id))
            ),
          };

      const typedDeliveries = deliveries as Array<Record<string, unknown>>;
      const activeDeliveriesCount = typedDeliveries.filter(
        (d) => !['delivered', 'completed', 'cancelled', 'failed'].includes(String(d.status))
      ).length;
      const completedTodayCount = typedDeliveries.filter((d) =>
        ['delivered', 'completed'].includes(String(d.status))
      ).length;
      const awaitingRiderCount = typedDeliveries.filter((d) =>
        ['awaiting_rider', 'awaiting_prep'].includes(String(d.status))
      ).length;
      const pendingCashRemittance = typedDeliveries.reduce(
        (acc, d) => acc + Math.max(0, Number(d.cash_expected || 0) - Number(d.cash_remitted || 0)),
        0
      );

      return {
        settings,
        branches,
        zones,
        riders,
        deliveries,
        issues,
        escalatedDeptOrders,
        pendingDeptOrders,
        cashLedger,
        kpis: {
          activeDeliveriesCount,
          completedCount: completedTodayCount,
          awaitingRiderCount,
          escalatedAlertsCount: escalatedDeptOrders.length,
          openIssuesCount: (issues as Array<Record<string, unknown>>).filter((i) => i.status === 'open').length,
          pendingCashRemittance,
          onlineOwnRidersCount: riders.ownRiders.filter((r) => r.availability_status !== 'offline' && r.account_status === 'active').length,
          onlineExternalPoolCount: riders.externalPoolRiders.filter((r) => r.availability_status !== 'offline').length,
        },
      };
    });

    return NextResponse.json(payload);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    requirePermission(session, PERMISSIONS.DELIVERY_MANAGE);
    if (getAuthorizedBranchIds(session) !== 'ALL') {
      return NextResponse.json(
        { error: 'Company-wide delivery settings require CEO or company-wide management authority.' },
        { status: 403 }
      );
    }
    const body = await parseBoundedJson<Record<string, any>>(req, 16 * 1024);

    const updated = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      return updateBusinessDeliverySettings(tx, session.businessId, {
        supportsDelivery: body.supportsDelivery !== undefined ? Boolean(body.supportsDelivery) : undefined,
        deliveryFee: body.deliveryFee !== undefined ? Number(body.deliveryFee) : undefined,
        deliveryAssignmentMode: body.deliveryAssignmentMode,
        allowGroupedDeliveries: body.allowGroupedDeliveries !== undefined ? Boolean(body.allowGroupedDeliveries) : undefined,
        deliveryFeeBearer: body.deliveryFeeBearer,
        freeDeliveryThreshold: body.freeDeliveryThreshold !== undefined ? Number(body.freeDeliveryThreshold) : undefined,
        minDeliveryOrderAmount: body.minDeliveryOrderAmount !== undefined ? Number(body.minDeliveryOrderAmount) : undefined,
        maxDeliveryDistanceKm: body.maxDeliveryDistanceKm !== undefined ? Number(body.maxDeliveryDistanceKm) : undefined,
        allowCashOnDelivery: body.allowCashOnDelivery !== undefined ? Boolean(body.allowCashOnDelivery) : undefined,
        allowRiderDecline: body.allowRiderDecline !== undefined ? Boolean(body.allowRiderDecline) : undefined,
        actorUserId: session.userId,
        actorName: session.fullName,
      });
    });

    return NextResponse.json({ ok: true, settings: updated });
  } catch (err) {
    return handleApiError(err);
  }
}
