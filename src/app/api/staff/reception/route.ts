import { NextRequest, NextResponse } from 'next/server';
import { withTenantTransaction } from '@/lib/db/client';
import {
  AuthError,
  assertBranchAccessOrAlert,
  assertNotCeoOperationalWrite,
  assertSameBusinessOrAlert,
  buildSqlBranchFilter,
  requirePermission,
  requireSession,
  requireTenantStaffSession,
  resolveScopedBranchFilter,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { createReservation } from '@/lib/domain/reservations';
import { findTenantCustomers } from '@/lib/domain/customers';
import {
  getBusinessGuestRegistrationConfig,
  saveGuestRegistrationForReservation,
  validateGuestRegistrationInput,
} from '@/lib/domain/guest-registration';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError, MAX_GUEST_ID_JSON_REQUEST_BYTES, parseBoundedJson, safeJsonParse } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    requirePermission(session, PERMISSIONS.ROOMS_VIEW);

    const canViewCustomerDetails = session.permissions.includes(PERMISSIONS.CUSTOMERS_VIEW);
    const canViewGuestId = session.permissions.includes(PERMISSIONS.GUEST_ID_VIEW);

    const { searchParams } = new URL(req.url);
    const branchId = searchParams.get('branchId') || null;
    const customerSearch = (searchParams.get('customerSearch') || '').trim().toLowerCase();

    const {
      guestRegistrationConfig,
      kpis,
      rooms,
      reservationsSanitized,
      customers,
    } = await withTenantTransaction(session.businessId, async (tx) => {
      const scope = await resolveScopedBranchFilter(session, branchId, 'view reception desk and reservations', {
        tx,
      });
      const fRoom = buildSqlBranchFilter('r.branch_id', scope);
      const fPay = buildSqlBranchFilter('branch_id', scope);
      const cfg = await getBusinessGuestRegistrationConfig(tx, session.businessId);

      const roomsRaw = (await tx
        .prepare(
          `SELECT r.*, rc.name AS category_name, rc.max_occupancy AS category_max_occupancy,
                  rc.bed_type AS category_bed_type, rc.amenities_json AS category_amenities_json,
                  rc.image_url AS category_image_url
           FROM rooms r
           JOIN room_categories rc ON rc.id = r.category_id
           WHERE r.business_id = ? ${fRoom.clause} AND r.is_active = 1
           ORDER BY r.room_number ASC`
        )
        .all(session.businessId, ...fRoom.args)) as Array<Record<string, unknown>>;

      const mappedRooms = roomsRaw.map((rm) => {
        const imgs = safeJsonParse<string[]>(rm.images_json, []);
        const fallbackImg = String(rm.primary_image_url || rm.category_image_url || '').trim();
        const orderedImages = imgs.length > 0 ? imgs : fallbackImg ? [fallbackImg] : [];
        const facs = safeJsonParse<string[]>(rm.facilities_json, []);
        const catFacs = safeJsonParse<string[]>(rm.category_amenities_json, []);
        return {
          ...rm,
          status: String(rm.status || ''),
          amenities: facs.length ? facs : catFacs,
          facilities: facs.length ? facs : catFacs,
          max_occupancy: Number(rm.max_occupancy || rm.category_max_occupancy || 2),
          bed_type: String(rm.bed_type || rm.category_bed_type || ''),
          primaryImageUrl: String(rm.primary_image_url || orderedImages[0] || ''),
          images: orderedImages,
        };
      });

      const rawReservations = (await tx
        .prepare(
          `SELECT r.*, rm.room_number, rc.name AS room_category,
                  f.folio_ref, f.total_charges AS folio_total_charges, f.total_paid AS folio_total_paid, f.balance_due AS folio_balance_due,
                  u_cr.full_name AS created_by_name,
                  u_ci.full_name AS checked_in_by_name,
                  u_co.full_name AS checked_out_by_name,
                  gr.id AS registration_id, gr.address AS guest_address, gr.city AS guest_city,
                  gr.state_region AS guest_state_region, gr.country AS guest_country,
                  gr.nationality AS guest_nationality, gr.date_of_birth AS guest_dob, gr.gender AS guest_gender,
                  gr.id_type AS guest_id_type, gr.id_number_masked AS guest_id_masked,
                  gr.id_issuing_country AS guest_id_issuing_country, gr.id_expiry_date AS guest_id_expiry_date,
                  gr.id_expiry_status AS guest_id_expiry_status,
                  gr.id_verified_at AS guest_id_verified_at,
                  CASE WHEN gr.id_document_storage_path != '' AND gr.id_document_deleted_at IS NULL THEN 1 ELSE 0 END AS guest_has_document_image
           FROM reservations r
           JOIN rooms rm ON rm.id = r.room_id
           JOIN room_categories rc ON rc.id = rm.category_id
           LEFT JOIN customer_folios f ON f.id = r.folio_id
           LEFT JOIN guest_registrations gr ON gr.reservation_id = r.id AND gr.business_id = r.business_id
           LEFT JOIN users u_cr ON u_cr.id = r.created_by_user_id
           LEFT JOIN users u_ci ON u_ci.id = r.checked_in_by_user_id
           LEFT JOIN users u_co ON u_co.id = r.checked_out_by_user_id
           WHERE r.business_id = ? ${fRoom.clause}
           ORDER BY r.created_at DESC LIMIT 100`
        )
        .all(session.businessId, ...fRoom.args)) as Array<Record<string, unknown>>;

      const sanitizedReservations = rawReservations.map((r) => {
        const sanitized: Record<string, unknown> = { ...r };
        const hasIdOnFile = Boolean(r.guest_id_masked || Number(r.guest_has_document_image) === 1);
        sanitized.has_id_on_file = hasIdOnFile;

        if (!canViewCustomerDetails) {
          delete sanitized.guest_address;
          delete sanitized.guest_city;
          delete sanitized.guest_state_region;
          delete sanitized.guest_country;
          delete sanitized.guest_nationality;
          delete sanitized.guest_dob;
          delete sanitized.guest_gender;
        }
        if (!canViewGuestId) {
          delete sanitized.guest_id_type;
          delete sanitized.guest_id_masked;
          delete sanitized.guest_id_issuing_country;
          delete sanitized.guest_id_expiry_date;
          delete sanitized.guest_id_expiry_status;
          delete sanitized.guest_has_document_image;
        }
        return sanitized;
      });

      const dailyRevRow = (await tx
        .prepare(
          `SELECT COALESCE(SUM(amount), 0) AS total FROM payments
           WHERE business_id = ? ${fPay.clause} AND reservation_id IS NOT NULL AND status = 'completed' AND date(created_at) = date('now')`
        )
        .get(session.businessId, ...fPay.args)) as { total: number };

      const today = new Date().toISOString().slice(0, 10);
      const computedKpis = {
        totalRooms: mappedRooms.length,
        availableRooms: mappedRooms.filter((r) => r.status === 'available').length,
        occupiedRooms: mappedRooms.filter((r) => r.status === 'occupied').length,
        reservedRooms: mappedRooms.filter((r) => r.status === 'reserved').length,
        maintenanceRooms: mappedRooms.filter((r) => r.status === 'maintenance').length,
        upcomingCheckIns: sanitizedReservations.filter((r) => r.status === 'confirmed' && String(r.check_in_date) >= today).length,
        expectedCheckOuts: sanitizedReservations.filter((r) => r.status === 'checked_in' && String(r.check_out_date) <= today).length,
        currentGuests: sanitizedReservations.filter((r) => r.status === 'checked_in').length,
        dailyAccommodationRevenue: dailyRevRow.total,
      };

      const matchedCustomers =
        customerSearch && canViewCustomerDetails
          ? await findTenantCustomers(tx, session.businessId, customerSearch)
          : [];

      return {
        guestRegistrationConfig: cfg,
        kpis: computedKpis,
        rooms: mappedRooms,
        reservationsSanitized: sanitizedReservations,
        customers: matchedCustomers,
      };
    });

    return NextResponse.json({
      kpis,
      rooms,
      reservations: reservationsSanitized,
      customers,
      guestRegistrationConfig,
      permissions: {
        canViewCustomerDetails,
        canViewGuestId,
        canManageGuestId: session.permissions.includes(PERMISSIONS.GUEST_ID_MANAGE),
        canManageCustomers: session.permissions.includes(PERMISSIONS.CUSTOMERS_MANAGE),
      },
    });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    requirePermission(session, PERMISSIONS.RESERVATIONS_MANAGE);

    const body = await parseBoundedJson<Record<string, any>>(req, MAX_GUEST_ID_JSON_REQUEST_BYTES);
    const immediateCheckIn = Boolean(body.immediateCheckIn);
    const { regConfig, room } = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      assertNotCeoOperationalWrite(session, 'create front-desk walk-in reservations');
      const foundRoom = (await tx.prepare(`SELECT business_id, branch_id FROM rooms WHERE id = ?`).get(String(body.roomId || ''))) as
        | { business_id: string; branch_id: string }
        | undefined;
      if (!foundRoom) {
        throw new AuthError('Room not found', 404, 'NOT_FOUND');
      }
      await assertSameBusinessOrAlert(session, foundRoom.business_id, 'create walk-in reservation');
      await assertBranchAccessOrAlert(session, foundRoom.branch_id, 'create walk-in reservation', { tx });
      return {
        room: foundRoom,
        regConfig: await getBusinessGuestRegistrationConfig(tx, session.businessId),
      };
    });

    const validation = validateGuestRegistrationInput(
      regConfig,
      {
        fullName: String(body.guestName ?? ''),
        phone: String(body.guestPhone ?? ''),
        email: body.guestEmail !== undefined ? String(body.guestEmail) : '',
        address: body.guestAddress !== undefined ? String(body.guestAddress) : '',
        city: body.guestCity !== undefined ? String(body.guestCity) : '',
        stateRegion: body.guestStateRegion !== undefined ? String(body.guestStateRegion) : '',
        country: body.guestCountry !== undefined ? String(body.guestCountry) : '',
        nationality: body.guestNationality !== undefined ? String(body.guestNationality) : '',
        dateOfBirth: body.guestDateOfBirth !== undefined ? String(body.guestDateOfBirth) : '',
        gender: body.guestGender !== undefined ? String(body.guestGender) : '',
        idType: body.idType !== undefined ? String(body.idType) : '',
        idNumber: body.idNumber !== undefined ? String(body.idNumber) : '',
        idIssuingCountry: body.idIssuingCountry !== undefined ? String(body.idIssuingCountry) : '',
        idExpiryDate: body.idExpiryDate !== undefined ? String(body.idExpiryDate) : '',
        idDocumentDataUrl: body.idDocumentDataUrl !== undefined ? String(body.idDocumentDataUrl) : '',
        privacyConsent: body.privacyConsent !== undefined ? Boolean(body.privacyConsent) : true,
      },
      immediateCheckIn ? 'checkin' : 'booking',
      { checkInDate: String(body.checkInDate || '') }
    );

    if (!validation.valid) {
      return NextResponse.json(
        { error: validation.error, fieldErrors: validation.fieldErrors, code: 'INVALID_GUEST_DETAILS' },
        { status: 400 }
      );
    }

    const guestData = validation.data;

    const result = await withTenantTransaction(session.businessId, async (tx) => {
      const requestedCustomerId = body.customerId ? String(body.customerId) : null;

      const created = await createReservation(tx, {
        businessId: session.businessId,
        branchId: room.branch_id,
        roomId: String(body.roomId),
        customerId: requestedCustomerId,
        guestName: guestData.fullName,
        guestPhone: guestData.phoneNormalized,
        guestEmail: guestData.email,
        checkInDate: String(body.checkInDate),
        checkOutDate: String(body.checkOutDate),
        depositAmount: Number(body.depositAmount || 0),
        paymentMethod: body.paymentMethod || 'cash',
        source: body.source || 'walk_in',
        immediateCheckIn,
        createdByUserId: session.userId,
        createdByName: session.fullName,
        clientTxId: body.clientTxId || null,
        notes: String(body.notes || ''),
      });

      const savedReg = await saveGuestRegistrationForReservation(tx, {
        businessId: session.businessId,
        branchId: room.branch_id,
        reservationId: created.reservationId,
        customerId: requestedCustomerId,
        checkOutDate: String(body.checkOutDate),
        retentionDays: regConfig.idRetentionDays,
        guest: guestData,
        verifiedAtCheckIn: immediateCheckIn,
        actorUserId: session.userId,
        actorName: session.fullName,
      });

      return {
        ...created,
        registrationId: savedReg.registrationId,
        customerId: savedReg.customerId,
        idExpiryStatus: guestData.idExpiryStatus,
        expiryWarning: guestData.expiryWarning || undefined,
      };
    });

    return NextResponse.json(result, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
