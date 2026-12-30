import { NextRequest, NextResponse } from 'next/server';
import { withTenantTransaction } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  assertDepartmentAccessOrAlert,
  assertNotCeoOperationalWrite,
  buildSqlBranchFilter,
  hasPermission,
  requirePermission,
  requireSession,
  requireTenantStaffSession,
  resolveScopedBranchFilter,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { registerPropertyCustomer } from '@/lib/domain/customers';
import { createAndRouteOrder } from '@/lib/domain/orders';
import { LocationType } from '@/lib/domain/folios';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { DomainError, handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    const { searchParams } = new URL(req.url);
    const branchId = searchParams.get('branchId') || null;

    const payload = await withTenantTransaction(session.businessId, async (tx) => {
      const scope = await resolveScopedBranchFilter(session, branchId, 'view staff billing tables and folios', { tx });
      const fR = buildSqlBranchFilter('r.branch_id', scope);
      const fPlain = buildSqlBranchFilter('branch_id', scope);
      const fF = buildSqlBranchFilter('f.branch_id', scope);

      const rooms = await tx
        .prepare(
          `SELECT r.id, r.room_number, r.status, rc.name AS category_name,
                  (SELECT res.id FROM reservations res WHERE res.room_id = r.id AND res.status = 'checked_in' ORDER BY res.created_at DESC LIMIT 1) AS active_reservation_id,
                  (SELECT res.customer_id FROM reservations res WHERE res.room_id = r.id AND res.status = 'checked_in' ORDER BY res.created_at DESC LIMIT 1) AS active_customer_id,
                  (SELECT res.guest_name FROM reservations res WHERE res.room_id = r.id AND res.status = 'checked_in' ORDER BY res.created_at DESC LIMIT 1) AS active_guest_name,
                  (SELECT res.guest_phone FROM reservations res WHERE res.room_id = r.id AND res.status = 'checked_in' ORDER BY res.created_at DESC LIMIT 1) AS active_guest_phone
           FROM rooms r
           JOIN room_categories rc ON rc.id = r.category_id
           WHERE r.business_id = ? ${fR.clause} AND r.is_active = 1
           ORDER BY r.room_number ASC`
        )
        .all(session.businessId, ...fR.args);

      const tables = await tx
        .prepare(
          `SELECT id, table_number, zone, capacity, status FROM tables
           WHERE business_id = ? ${fPlain.clause}
           ORDER BY table_number ASC`
        )
        .all(session.businessId, ...fPlain.args);

      const openFolios = await tx
        .prepare(
          `SELECT f.*, br.name AS branch_name
           FROM customer_folios f
           JOIN branches br ON br.id = f.branch_id
           WHERE f.business_id = ? ${fF.clause} AND f.status IN ('open', 'partial')
           ORDER BY f.updated_at DESC LIMIT 50`
        )
        .all(session.businessId, ...fF.args);

      return { rooms, tables, openFolios };
    });

    return NextResponse.json(payload);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    requirePermission(session, PERMISSIONS.BILLING_ADD_CHARGE);

    const body = await parseBoundedJson<Record<string, any>>(req, 64 * 1024);
    const departmentId = String(body.departmentId || session.departmentId || '');
    const branchId = String(body.branchId || session.branchId || '');
    const locationType = (body.locationType || 'walk_in') as LocationType;

    const wantsPaymentNow = Boolean(body.collectPaymentNow) && Array.isArray(body.payments) && body.payments.length > 0;
    if (wantsPaymentNow) {
      requirePermission(session, PERMISSIONS.POS_PAYMENTS_COLLECT);
    }

    const discountAmount = Number(body.discountAmount || 0);
    const isDiscountAuthorized = hasPermission(session, PERMISSIONS.POS_DISCOUNT_APPLY);

    const result = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      assertNotCeoOperationalWrite(session, 'process staff POS billing or folio charges');
      if (departmentId) {
        await assertDepartmentAccessOrAlert(session, departmentId, 'add customer bill');
      }
      await assertBranchAccessOrAlert(session, branchId, 'add customer bill', { tx });
      let customerId: string | null = body.customerId ? String(body.customerId) : null;
      let customerName = String(body.customerName || 'Walk-in Guest').trim();
      let customerPhone = String(body.customerPhone || '').trim();

      if (!customerId && customerPhone && customerName) {
        const reg = await registerPropertyCustomer(tx, {
          businessId: session.businessId,
          branchId,
          fullName: customerName,
          phone: customerPhone,
          email: String(body.customerEmail || ''),
          address: String(body.customerAddress || ''),
          actorUserId: session.userId,
          actorName: session.fullName,
        });
        customerId = String(reg.customer.id);
        customerName = String(reg.customer.full_name);
        customerPhone = String(reg.customer.phone || customerPhone);
      } else if (customerId) {
        const cRow = (await tx.prepare(`SELECT full_name, phone FROM customers WHERE id = ? AND business_id = ?`).get(customerId, session.businessId)) as
          | { full_name: string; phone: string }
          | undefined;
        if (!cRow) throw new DomainError('Customer not found for this business.', 404);
        customerName = cRow.full_name;
        customerPhone = cRow.phone || customerPhone;
      }

      let tableOrRoomLabel = String(body.tableOrRoomLabel || '').trim();
      if (!tableOrRoomLabel && body.roomId) {
        const rm = (await tx
          .prepare(`SELECT room_number FROM rooms WHERE id = ? AND business_id = ?`)
          .get(String(body.roomId), session.businessId)) as { room_number: string } | undefined;
        if (rm) tableOrRoomLabel = `Room ${rm.room_number}`;
      } else if (!tableOrRoomLabel && body.tableId) {
        const tbl = (await tx
          .prepare(`SELECT table_number, zone FROM tables WHERE id = ? AND business_id = ?`)
          .get(String(body.tableId), session.businessId)) as { table_number: string; zone: string } | undefined;
        if (tbl) tableOrRoomLabel = `Table ${tbl.table_number} (${tbl.zone})`;
      }

      const orderType =
        locationType === 'hotel_room'
          ? 'room_service'
          : locationType === 'takeaway'
          ? 'takeaway'
          : 'dine_in';

      return createAndRouteOrder(tx, {
        businessId: session.businessId,
        branchId,
        folioId: body.folioId || null,
        customerId,
        customerName,
        customerPhone,
        orderType,
        locationType,
        tableId: body.tableId || null,
        roomId: body.roomId || null,
        tableOrRoomLabel: tableOrRoomLabel || locationType.replace('_', ' '),
        specialInstructions: String(body.specialInstructions || ''),
        items: body.items || [],
        discountAmount,
        payments: wantsPaymentNow ? body.payments : [],
        createdByUserId: session.userId,
        createdByName: session.fullName,
        clientTxId: body.clientTxId || null,
        isStaffDiscountAuthorized: isDiscountAuthorized,
      });
    });

    return NextResponse.json(result, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
