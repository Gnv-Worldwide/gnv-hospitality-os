import { NextRequest, NextResponse } from 'next/server';
import { getDb, withTransaction } from '@/lib/db/client';
import {
  assertSameBusinessOrAlert,
  requirePermission,
  requireSession,
  requireTenantStaffSession,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { createReservation } from '@/lib/domain/reservations';
import { findTenantCustomers, registerPropertyCustomer } from '@/lib/domain/customers';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError, safeJsonParse } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    requirePermission(session, PERMISSIONS.ROOMS_VIEW);

    const { searchParams } = new URL(req.url);
    const branchId = searchParams.get('branchId') || session.branchId;
    const customerSearch = (searchParams.get('customerSearch') || '').trim().toLowerCase();

    const db = await getDb();
    const roomsRaw = (await db
      .prepare(
        `SELECT r.*, rc.name AS category_name, rc.max_occupancy, rc.amenities_json
         FROM rooms r
         JOIN room_categories rc ON rc.id = r.category_id
         WHERE r.business_id = ? ${branchId ? 'AND r.branch_id = ?' : ''} AND r.is_active = 1
         ORDER BY r.room_number ASC`
      )
      .all(...(branchId ? [session.businessId, branchId] : [session.businessId]))) as Array<Record<string, unknown>>;

    const rooms = roomsRaw.map((rm) => ({
      ...rm,
      status: String(rm.status || ''),
      amenities: safeJsonParse<string[]>(rm.amenities_json, []),
      images: safeJsonParse<string[]>(rm.images_json, []),
    }));

    const reservations = (await db
      .prepare(
        `SELECT r.*, rm.room_number, rc.name AS room_category,
                f.folio_ref, f.total_charges AS folio_total_charges, f.total_paid AS folio_total_paid, f.balance_due AS folio_balance_due,
                u_cr.full_name AS created_by_name,
                u_ci.full_name AS checked_in_by_name,
                u_co.full_name AS checked_out_by_name
         FROM reservations r
         JOIN rooms rm ON rm.id = r.room_id
         JOIN room_categories rc ON rc.id = rm.category_id
         LEFT JOIN customer_folios f ON f.id = r.folio_id
         LEFT JOIN users u_cr ON u_cr.id = r.created_by_user_id
         LEFT JOIN users u_ci ON u_ci.id = r.checked_in_by_user_id
         LEFT JOIN users u_co ON u_co.id = r.checked_out_by_user_id
         WHERE r.business_id = ? ${branchId ? 'AND r.branch_id = ?' : ''}
         ORDER BY r.created_at DESC LIMIT 100`
      )
      .all(...(branchId ? [session.businessId, branchId] : [session.businessId]))) as Array<Record<string, unknown>>;

    const dailyRevRow = (await db
      .prepare(
        `SELECT COALESCE(SUM(amount), 0) AS total FROM payments
         WHERE business_id = ? AND reservation_id IS NOT NULL AND status = 'completed' AND date(created_at) = date('now')`
      )
      .get(session.businessId)) as { total: number };

    const today = new Date().toISOString().slice(0, 10);
    const kpis = {
      totalRooms: rooms.length,
      availableRooms: rooms.filter((r) => r.status === 'available').length,
      occupiedRooms: rooms.filter((r) => r.status === 'occupied').length,
      reservedRooms: rooms.filter((r) => r.status === 'reserved').length,
      maintenanceRooms: rooms.filter((r) => r.status === 'maintenance').length,
      upcomingCheckIns: reservations.filter((r) => r.status === 'confirmed' && String(r.check_in_date) >= today).length,
      expectedCheckOuts: reservations.filter((r) => r.status === 'checked_in' && String(r.check_out_date) <= today).length,
      currentGuests: reservations.filter((r) => r.status === 'checked_in').length,
      dailyAccommodationRevenue: dailyRevRow.total,
    };

    const customers = customerSearch ? await findTenantCustomers(db, session.businessId, customerSearch) : [];

    return NextResponse.json({ kpis, rooms, reservations, customers });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    requirePermission(session, PERMISSIONS.RESERVATIONS_MANAGE);

    const body = await req.json();
    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);
    const room = (await db.prepare(`SELECT business_id, branch_id FROM rooms WHERE id = ?`).get(String(body.roomId || ''))) as
      | { business_id: string; branch_id: string }
      | undefined;
    if (!room) {
      return NextResponse.json({ error: 'Room not found' }, { status: 404 });
    }
    await assertSameBusinessOrAlert(session, room.business_id, 'create walk-in reservation');

    const result = await withTransaction(async (tx) => {
      let customerId: string | null = body.customerId ? String(body.customerId) : null;
      let guestName = String(body.guestName || '').trim();
      const guestPhone = String(body.guestPhone || '').trim();
      const guestEmail = String(body.guestEmail || '').trim();

      if (!customerId && guestName && guestPhone) {
        const reg = await registerPropertyCustomer(tx, {
          businessId: session.businessId,
          branchId: room.branch_id,
          fullName: guestName,
          phone: guestPhone,
          email: guestEmail,
          actorUserId: session.userId,
          actorName: session.fullName,
        });
        customerId = String(reg.customer.id);
        guestName = String(reg.customer.full_name);
      }

      return createReservation(tx, {
        businessId: session.businessId,
        branchId: room.branch_id,
        roomId: String(body.roomId),
        customerId,
        guestName,
        guestPhone,
        guestEmail,
        checkInDate: String(body.checkInDate),
        checkOutDate: String(body.checkOutDate),
        depositAmount: Number(body.depositAmount || 0),
        paymentMethod: body.paymentMethod || 'cash',
        source: body.source || 'walk_in',
        immediateCheckIn: Boolean(body.immediateCheckIn),
        createdByUserId: session.userId,
        createdByName: session.fullName,
        clientTxId: body.clientTxId || null,
        notes: String(body.notes || ''),
      });
    });

    return NextResponse.json(result, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
