import type { DbClient } from '@/lib/db/client';
import { newId, nowIso } from '@/lib/db/client';
import { DomainError, generateRef, roundMoney } from '@/lib/utils/format';
import { createNotification, notifyDepartmentStaff, notifyManagement, recordAuditLog } from './audit';
import { getOrCreateOpenShift } from './shifts';
import { findOpenCashierSessionId } from './cashier';
import { addChargeToFolio, getOrCreateCustomerFolio, recalculateFolioTotals } from './folios';
import {
  getBusinessGuestRegistrationConfig,
  maskIdNumber,
  saveGuestIdDocumentToPrivateStorage,
} from './guest-registration';
import {
  evaluateDocumentExpiry,
  validateNinFormat,
} from './guest-registration-types';
import { encryptSecret } from '@/lib/auth/crypto';
import { emitBusinessEvent } from '@/lib/events/bus';
import { assertBranchOperational } from './branches';

export function computeNights(checkInDate: string, checkOutDate: string): number {
  const start = new Date(`${checkInDate.slice(0, 10)}T00:00:00Z`).getTime();
  const end = new Date(`${checkOutDate.slice(0, 10)}T00:00:00Z`).getTime();
  if (Number.isNaN(start) || Number.isNaN(end) || end <= start) {
    throw new DomainError('Check-out date must be after check-in date', 400, 'INVALID_DATES');
  }
  return Math.max(1, Math.round((end - start) / 86_400_000));
}

export async function isRoomAvailableForDates(
  db: DbClient,
  roomId: string,
  checkInDate: string,
  checkOutDate: string,
  excludeReservationId?: string
): Promise<boolean> {
  const room = (await db
    .prepare(`SELECT status, is_active FROM rooms WHERE id = ?`)
    .get(roomId)) as { status: string; is_active: number } | undefined;

  if (!room || !room.is_active || room.status === 'maintenance') {
    return false;
  }

  const conflict = await db
    .prepare(
      `SELECT id FROM reservations
       WHERE room_id = ?
         AND status IN ('pending', 'confirmed', 'checked_in')
         AND (CAST(? AS TEXT) IS NULL OR id != ?)
         AND check_in_date < ?
         AND check_out_date > ?
       LIMIT 1`
    )
    .get(roomId, excludeReservationId ?? null, excludeReservationId ?? null, checkOutDate, checkInDate);

  return !conflict;
}

export async function createReservation(
  db: DbClient,
  params: {
    businessId: string;
    branchId: string;
    roomId: string;
    customerId?: string | null;
    customerUserId?: string | null;
    guestName: string;
    guestPhone?: string;
    guestEmail?: string;
    checkInDate: string;
    checkOutDate: string;
    depositAmount?: number;
    paymentMethod?: 'cash' | 'pos_card' | 'bank_transfer' | 'paystack' | 'flutterwave' | 'online';
    source?: 'online' | 'walk_in' | 'offline_sync';
    immediateCheckIn?: boolean;
    createdByUserId?: string | null;
    createdByName?: string;
    clientTxId?: string | null;
    notes?: string;
  }
): Promise<{
  reservationId: string;
  bookingRef: string;
  folioId: string;
  folioRef: string;
  nights: number;
  totalAmount: number;
  amountPaid: number;
  balanceDue: number;
  deduplicated?: boolean;
}> {
  if (params.clientTxId) {
    const existingSync = (await db
      .prepare(`SELECT response_json FROM sync_receipts WHERE business_id = ? AND client_tx_id = ?`)
      .get(params.businessId, params.clientTxId)) as { response_json: string } | undefined;
    if (existingSync) {
      return { ...JSON.parse(existingSync.response_json), deduplicated: true };
    }
  }

  const lockClause = db.dialect === 'postgres' ? ' FOR UPDATE' : '';
  const room = (await db
    .prepare(`SELECT * FROM rooms WHERE id = ? AND business_id = ? AND is_active = 1${lockClause}`)
    .get(params.roomId, params.businessId)) as
    | { id: string; branch_id: string; room_number: string; price_per_night: number; status: string }
    | undefined;

  if (!room) {
    throw new DomainError('Room not found', 404);
  }
  if (params.branchId && String(room.branch_id) !== String(params.branchId).trim()) {
    throw new DomainError('Selected room does not belong to the requested branch.', 403, 'FORBIDDEN_BRANCH');
  }

  const branchOp = await assertBranchOperational(db, params.businessId, room.branch_id, 'reservations');
  if (params.source === 'online' && !branchOp.settings.allowReservations) {
    throw new DomainError('Online reservations are currently paused for this branch.', 403, 'RESERVATIONS_DISABLED');
  }
  if (room.status === 'maintenance') {
    throw new DomainError(`Room ${room.room_number} is currently under maintenance`, 409, 'ROOM_MAINTENANCE');
  }

  const nights = computeNights(params.checkInDate, params.checkOutDate);

  if (!(await isRoomAvailableForDates(db, room.id, params.checkInDate, params.checkOutDate))) {
    throw new DomainError(
      `Room ${room.room_number} is already booked for the selected dates`,
      409,
      'ROOM_ALREADY_BOOKED'
    );
  }

  const business = (await db
    .prepare(`SELECT tax_rate, service_charge_rate FROM businesses WHERE id = ? AND status = 'active'`)
    .get(params.businessId)) as { tax_rate: number; service_charge_rate: number } | undefined;

  if (!business) {
    throw new DomainError('Business not found or inactive', 404);
  }

  const subtotal = roundMoney(nights * room.price_per_night);
  const taxAmount = roundMoney(subtotal * ((business?.tax_rate ?? 0) / 100));
  const serviceCharge = roundMoney(subtotal * ((business?.service_charge_rate ?? 0) / 100));
  const totalAmount = roundMoney(subtotal + taxAmount + serviceCharge);
  const amountPaid = roundMoney(Math.max(0, params.depositAmount ?? 0));
  const balanceDue = roundMoney(Math.max(0, totalAmount - amountPaid));

  const reservationId = newId('res');
  const bookingRef = generateRef('BKG');
  const initialStatus = params.immediateCheckIn ? 'checked_in' : 'confirmed';

  await db
    .prepare(
      `INSERT INTO reservations
       (id, booking_ref, business_id, branch_id, room_id, customer_id, guest_name, guest_phone, guest_email,
        check_in_date, check_out_date, actual_check_in_at, nights, nightly_rate, subtotal, tax_amount, service_charge,
        total_amount, amount_paid, balance_due, status, source, created_by_user_id, checked_in_by_user_id, client_tx_id, notes, folio_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`
    )
    .run(
      reservationId,
      bookingRef,
      params.businessId,
      room.branch_id,
      room.id,
      params.customerId ?? null,
      params.guestName,
      params.guestPhone ?? '',
      params.guestEmail ?? '',
      params.checkInDate.slice(0, 10),
      params.checkOutDate.slice(0, 10),
      params.immediateCheckIn ? nowIso() : null,
      nights,
      room.price_per_night,
      subtotal,
      taxAmount,
      serviceCharge,
      totalAmount,
      amountPaid,
      balanceDue,
      initialStatus,
      params.source ?? 'online',
      params.createdByUserId ?? null,
      params.immediateCheckIn ? params.createdByUserId ?? null : null,
      params.clientTxId ?? null,
      params.notes ?? ''
    );

  const folio = await getOrCreateCustomerFolio(db, {
    businessId: params.businessId,
    branchId: room.branch_id,
    customerId: params.customerId,
    customerName: params.guestName,
    customerPhone: params.guestPhone || '',
    folioType: 'room_folio',
    locationType: 'hotel_room',
    reservationId,
    roomId: room.id,
    locationLabel: `Room ${room.room_number}`,
    createdByUserId: params.createdByUserId,
  });

  await db.prepare(`UPDATE reservations SET folio_id = ? WHERE id = ?`).run(folio.id, reservationId);

  const newRoomStatus = params.immediateCheckIn ? 'occupied' : 'reserved';
  await db.prepare(`UPDATE rooms SET status = ? WHERE id = ?`).run(newRoomStatus, room.id);

  const receptionDept = (await db
    .prepare(
      `SELECT id, name FROM departments WHERE business_id = ? AND branch_id = ? AND type = 'reception' AND is_active = 1 LIMIT 1`
    )
    .get(params.businessId, room.branch_id)) as { id: string; name: string } | undefined;

  if (receptionDept) {
    const { chargeId } = await addChargeToFolio(db, {
      businessId: params.businessId,
      branchId: room.branch_id,
      folioId: folio.id,
      departmentId: receptionDept.id,
      departmentName: receptionDept.name,
      sourceType: 'reservation',
      sourceId: reservationId,
      description: `Room ${room.room_number} Accommodation (${nights} night${nights > 1 ? 's' : ''}: ${params.checkInDate.slice(0, 10)} → ${params.checkOutDate.slice(0, 10)})`,
      quantity: nights,
      unitPrice: room.price_per_night,
      taxAmount,
      serviceCharge,
      totalAmount,
      amountPaid,
      locationLabel: `Room ${room.room_number}`,
      notes: params.notes ?? '',
      employeeUserId: params.createdByUserId,
      employeeName: params.createdByName || params.guestName,
      clientTxId: params.clientTxId,
    });

    if (amountPaid > 0) {
      const shift = await getOrCreateOpenShift(db, {
        businessId: params.businessId,
        branchId: room.branch_id,
        departmentId: receptionDept.id,
        openedByUserId: params.createdByUserId,
      });

      const cashierSessionId = await findOpenCashierSessionId(db, params.businessId, params.createdByUserId, receptionDept.id);
      const receiptNum = generateRef('RCP');
      await db
        .prepare(
          `INSERT INTO payments
           (id, payment_ref, business_id, branch_id, department_id, shift_id, reservation_id, folio_id, folio_charge_id, receipt_number,
            payment_method, payment_type, amount, status, recorded_by_user_id, recorded_by_name, cashier_session_id, client_tx_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'completed', ?, ?, ?, ?)`
        )
        .run(
          newId('pay'),
          generateRef('PAY'),
          params.businessId,
          room.branch_id,
          receptionDept.id,
          shift.id,
          reservationId,
          folio.id,
          chargeId,
          receiptNum,
          params.paymentMethod || 'online',
          amountPaid >= totalAmount ? 'payment' : 'deposit',
          amountPaid,
          params.createdByUserId ?? null,
          params.createdByName || params.guestName,
          cashierSessionId,
          params.clientTxId ?? null
        );
      await recalculateFolioTotals(db, folio.id);
      emitBusinessEvent({
        type: 'payment',
        businessId: params.businessId,
        branchId: room.branch_id,
        departmentId: receptionDept.id,
        departmentName: receptionDept.name,
        customerId: params.customerId ?? undefined,
        reference: receiptNum,
        amount: amountPaid,
        summary: `Room ${room.room_number} payment (${amountPaid}) recorded by ${params.createdByName || params.guestName}`,
        timestamp: new Date().toISOString(),
      });
    }
  }

  emitBusinessEvent({
    type: 'reservation',
    businessId: params.businessId,
    branchId: room.branch_id,
    departmentId: receptionDept?.id,
    departmentName: receptionDept?.name || 'Front Desk & Reception',
    customerId: params.customerId ?? undefined,
    reference: bookingRef,
    amount: totalAmount,
    summary: `Reservation ${bookingRef} for Room ${room.room_number} (${initialStatus})`,
    timestamp: new Date().toISOString(),
  });

  if (receptionDept) {
    await notifyDepartmentStaff(db, params.businessId, receptionDept.id, {
      category: 'new_booking',
      title: `New Room Booking: ${bookingRef}`,
      message: `Room ${room.room_number} booked for ${params.guestName} (${params.checkInDate.slice(0, 10)} → ${params.checkOutDate.slice(0, 10)}).`,
      linkUrl: '/staff',
    });
  }

  await notifyManagement(db, params.businessId, {
    category: 'new_reservation',
    title: `Reservation ${bookingRef}`,
    message: `${params.guestName} reserved Room ${room.room_number} for ${nights} night(s). Total: ${totalAmount}.`,
    linkUrl: '/manager?tab=bookings',
  });

  if (params.customerUserId) {
    await createNotification(db, {
      businessId: params.businessId,
      recipientUserId: params.customerUserId,
      recipientRole: 'customer',
      category: 'booking_confirmed',
      title: `Booking Confirmed: ${bookingRef}`,
      message: `Room ${room.room_number} reserved from ${params.checkInDate.slice(0, 10)} to ${params.checkOutDate.slice(0, 10)}.`,
      linkUrl: '/customer?tab=bookings',
    });
  }

  await recordAuditLog(db, {
    businessId: params.businessId,
    branchId: room.branch_id,
    departmentId: receptionDept?.id ?? null,
    actorUserId: params.createdByUserId,
    actorName: params.createdByName || params.guestName,
    action: 'reservation_created',
    entityType: 'reservation',
    entityId: reservationId,
    newValue: { bookingRef, roomNumber: room.room_number, totalAmount, amountPaid },
  });

  const result = {
    reservationId,
    bookingRef,
    folioId: folio.id,
    folioRef: folio.folio_ref,
    nights,
    totalAmount,
    amountPaid,
    balanceDue,
  };

  if (params.clientTxId) {
    await db
      .prepare(
        `INSERT INTO sync_receipts (id, business_id, client_tx_id, entity_type, server_entity_id, response_json)
         VALUES (?, ?, ?, 'reservation', ?, ?)`
      )
      .run(newId('syn'), params.businessId, params.clientTxId, reservationId, JSON.stringify(result));
  }

  return result;
}

export async function performReservationAction(
  db: DbClient,
  params: {
    businessId: string;
    reservationId: string;
    action: 'check_in' | 'check_out' | 'cancel' | 'extend' | 'record_payment';
    actorUserId: string;
    actorName: string;
    newCheckOutDate?: string;
    paymentAmount?: number;
    paymentMethod?: 'cash' | 'pos_card' | 'bank_transfer' | 'paystack' | 'online';
    idDetails?: {
      idType?: string;
      idNumber?: string;
      idIssuingCountry?: string;
      idExpiryDate?: string;
      idDocumentDataUrl?: string;
      privacyConsent?: boolean;
    };
  }
): Promise<{ status: string; balanceDue: number; totalAmount: number }> {
  const res = (await db
    .prepare(`SELECT * FROM reservations WHERE id = ? AND business_id = ?`)
    .get(params.reservationId, params.businessId)) as Record<string, unknown> | undefined;

  if (!res) {
    throw new DomainError('Reservation not found', 404);
  }

  const receptionDept = (await db
    .prepare(
      `SELECT id FROM departments WHERE business_id = ? AND branch_id = ? AND type = 'reception' AND is_active = 1 LIMIT 1`
    )
    .get(params.businessId, String(res.branch_id))) as { id: string } | undefined;

  let status = String(res.status);
  let totalAmount = Number(res.total_amount);
  let amountPaid = Number(res.amount_paid);
  let balanceDue = Number(res.balance_due);

  if (params.action === 'check_in') {
    if (status !== 'confirmed' && status !== 'pending') {
      throw new DomainError(`Cannot check in reservation in "${status}" status`, 409);
    }

    const regConfig = await getBusinessGuestRegistrationConfig(db, params.businessId);
    const existingReg = (await db
      .prepare(
        `SELECT id, id_type, id_number_masked, id_expiry_date, id_expiry_status, id_document_storage_path
         FROM guest_registrations
         WHERE reservation_id = ? AND business_id = ?`
      )
      .get(params.reservationId, params.businessId)) as
      | {
          id: string;
          id_type: string;
          id_number_masked: string;
          id_expiry_date: string;
          id_expiry_status: string;
          id_document_storage_path: string;
        }
      | undefined;

    if (params.idDetails?.idType && params.idDetails?.idNumber) {
      const idType = String(params.idDetails.idType).trim();
      let idNumber = String(params.idDetails.idNumber).trim();
      if (idType === 'nin') {
        const ninCheck = validateNinFormat(idNumber);
        if (!ninCheck.valid) {
          throw new DomainError(ninCheck.error || 'Invalid Nigerian NIN format.', 400, 'INVALID_NIN');
        }
        idNumber = ninCheck.normalized;
      }

      const idExpiryDateRaw = String(params.idDetails.idExpiryDate || '').trim();
      const expiryEval =
        idType === 'nin'
          ? { status: 'not_provided' as const, label: 'Not applicable', warning: undefined }
          : evaluateDocumentExpiry(
              idExpiryDateRaw,
              String(res.check_in_date || '').slice(0, 10)
            );
      if (expiryEval.status === 'invalid_date') {
        throw new DomainError(expiryEval.warning || 'Invalid document expiry date', 400, 'INVALID_ID_EXPIRY');
      }
      if (
        (expiryEval.status === 'expired' || expiryEval.status === 'expiring_before_checkin') &&
        (regConfig.expiredDocumentPolicy === 'block_checkin' ||
          regConfig.expiredDocumentPolicy === 'block_booking')
      ) {
        throw new DomainError(
          expiryEval.warning || 'Guest identification document is expired.',
          400,
          'EXPIRED_GUEST_ID'
        );
      }

      const enc = encryptSecret(idNumber);
      const msk = maskIdNumber(idNumber);
      let docPath = '';
      let docMime = '';
      let docProvider = '';
      if (params.idDetails.idDocumentDataUrl) {
        if (!params.idDetails.privacyConsent) {
          throw new DomainError('Guest privacy consent is required to store an ID document image.', 400);
        }
        const saved = await saveGuestIdDocumentToPrivateStorage(
          params.businessId,
          params.idDetails.idDocumentDataUrl
        );
        docPath = saved.storagePath;
        docMime = saved.mimeType;
        docProvider = saved.provider;
      }
      const nowStr = nowIso();
      if (existingReg) {
        await db
          .prepare(
            `UPDATE guest_registrations
             SET id_type = ?, id_number_encrypted = ?, id_number_masked = ?,
                 id_issuing_country = COALESCE(NULLIF(?, ''), id_issuing_country),
                 id_expiry_date = COALESCE(NULLIF(?, ''), id_expiry_date),
                 id_expiry_status = ?,
                 id_document_storage_path = CASE WHEN ? != '' THEN ? ELSE id_document_storage_path END,
                 id_document_storage_provider = CASE WHEN ? != '' THEN ? ELSE id_document_storage_provider END,
                 id_document_mime = CASE WHEN ? != '' THEN ? ELSE id_document_mime END,
                 id_verified_at = ?, id_verified_by_user_id = ?,
                 privacy_consent_given = 1, privacy_consent_at = COALESCE(privacy_consent_at, ?),
                 updated_at = datetime('now')
             WHERE id = ?`
          )
          .run(
            idType,
            enc,
            msk,
            String(params.idDetails.idIssuingCountry || ''),
            idExpiryDateRaw,
            expiryEval.status,
            docPath,
            docPath,
            docProvider,
            docProvider,
            docMime,
            docMime,
            nowStr,
            params.actorUserId,
            nowStr,
            existingReg.id
          );
      }
    } else {
      if (
        regConfig.idRequirementMode === 'required_at_checkin' &&
        !existingReg?.id_number_masked
      ) {
        throw new DomainError(
          'This hotel requires guest identification details before check-in. Enter or upload the guest ID first.',
          400,
          'GUEST_ID_REQUIRED_AT_CHECKIN'
        );
      }
      if (
        existingReg &&
        existingReg.id_type &&
        existingReg.id_type !== 'nin' &&
        (regConfig.expiredDocumentPolicy === 'block_checkin' ||
          regConfig.expiredDocumentPolicy === 'block_booking')
      ) {
        const existingExpiry = evaluateDocumentExpiry(
          existingReg.id_expiry_date || '',
          String(res.check_in_date || '').slice(0, 10)
        );
        if (
          existingExpiry.status === 'expired' ||
          existingExpiry.status === 'expiring_before_checkin'
        ) {
          throw new DomainError(
            `Check-in blocked by hotel policy: ${existingExpiry.warning || existingExpiry.label} Please update the guest's identification details.`,
            400,
            'EXPIRED_GUEST_ID'
          );
        }
      }
    }

    status = 'checked_in';
    await db
      .prepare(
        `UPDATE reservations SET status = 'checked_in', actual_check_in_at = ?, checked_in_by_user_id = ?, updated_at = datetime('now') WHERE id = ?`
      )
      .run(nowIso(), params.actorUserId, params.reservationId);
    await db.prepare(`UPDATE rooms SET status = 'occupied' WHERE id = ?`).run(String(res.room_id));
  } else if (params.action === 'check_out') {
    if (status !== 'checked_in') {
      throw new DomainError('Guest must be checked in before check-out', 409);
    }
    if (params.paymentAmount && params.paymentAmount > 0 && receptionDept) {
      if (balanceDue <= 0.01) {
        throw new DomainError('Accommodation balance is already fully PAID. Duplicate collection blocked.', 409);
      }
      const shift = await getOrCreateOpenShift(db, {
        businessId: params.businessId,
        branchId: String(res.branch_id),
        departmentId: receptionDept.id,
        openedByUserId: params.actorUserId,
      });
      const cashierSessionId = await findOpenCashierSessionId(db, params.businessId, params.actorUserId, receptionDept.id);
      const receiptNum = generateRef('RCP');
      const resFolioId = res.folio_id ? String(res.folio_id) : null;
      await db
        .prepare(
          `INSERT INTO payments
           (id, payment_ref, business_id, branch_id, department_id, shift_id, reservation_id, folio_id, receipt_number, payment_method, payment_type, amount, status, recorded_by_user_id, recorded_by_name, cashier_session_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'payment', ?, 'completed', ?, ?, ?)`
        )
        .run(
          newId('pay'),
          generateRef('PAY'),
          params.businessId,
          String(res.branch_id),
          receptionDept.id,
          shift.id,
          params.reservationId,
          resFolioId,
          receiptNum,
          params.paymentMethod || 'cash',
          roundMoney(params.paymentAmount),
          params.actorUserId,
          params.actorName,
          cashierSessionId
        );
      amountPaid = roundMoney(amountPaid + params.paymentAmount);
      balanceDue = roundMoney(Math.max(0, totalAmount - amountPaid));
      if (resFolioId) {
        await db
          .prepare(
            `UPDATE folio_charges SET amount_paid = ?, payment_status = ?, updated_at = datetime('now')
             WHERE folio_id = ? AND source_type = 'reservation' AND source_id = ?`
          )
          .run(amountPaid, balanceDue <= 0.01 ? 'paid' : 'partial', resFolioId, params.reservationId);
        await recalculateFolioTotals(db, resFolioId);
      }
    }

    status = 'checked_out';
    await db
      .prepare(
        `UPDATE reservations SET status = 'checked_out', actual_check_out_at = ?, checked_out_by_user_id = ?, amount_paid = ?, balance_due = ?, updated_at = datetime('now') WHERE id = ?`
      )
      .run(nowIso(), params.actorUserId, amountPaid, balanceDue, params.reservationId);
    await db.prepare(`UPDATE rooms SET status = 'available' WHERE id = ?`).run(String(res.room_id));
    if (res.folio_id) {
      const fTotals = await recalculateFolioTotals(db, String(res.folio_id));
      if (fTotals.balanceDue <= 0.01) {
        await db
          .prepare(`UPDATE customer_folios SET status = 'closed', updated_at = datetime('now') WHERE id = ?`)
          .run(String(res.folio_id));
      }
    }
  } else if (params.action === 'cancel') {
    if (status === 'checked_out' || status === 'cancelled') {
      throw new DomainError('Reservation cannot be cancelled in current state', 409);
    }
    status = 'cancelled';
    await db
      .prepare(`UPDATE reservations SET status = 'cancelled', updated_at = datetime('now') WHERE id = ?`)
      .run(params.reservationId);
    await db.prepare(`UPDATE rooms SET status = 'available' WHERE id = ?`).run(String(res.room_id));
  } else if (params.action === 'extend') {
    if (!params.newCheckOutDate) {
      throw new DomainError('New check-out date is required', 400);
    }
    const newNights = computeNights(String(res.check_in_date), params.newCheckOutDate);
    if (
      !(await isRoomAvailableForDates(
        db,
        String(res.room_id),
        String(res.check_in_date),
        params.newCheckOutDate,
        params.reservationId
      ))
    ) {
      throw new DomainError('Room is already reserved for the extended dates', 409);
    }
    const business = (await db
      .prepare(`SELECT tax_rate, service_charge_rate FROM businesses WHERE id = ?`)
      .get(params.businessId)) as { tax_rate: number; service_charge_rate: number };
    const subtotal = roundMoney(newNights * Number(res.nightly_rate));
    const taxAmount = roundMoney(subtotal * ((business?.tax_rate ?? 0) / 100));
    const serviceCharge = roundMoney(subtotal * ((business?.service_charge_rate ?? 0) / 100));
    totalAmount = roundMoney(subtotal + taxAmount + serviceCharge);
    balanceDue = roundMoney(Math.max(0, totalAmount - amountPaid));

    await db
      .prepare(
        `UPDATE reservations SET check_out_date = ?, nights = ?, subtotal = ?, tax_amount = ?, service_charge = ?, total_amount = ?, balance_due = ?, updated_at = datetime('now') WHERE id = ?`
      )
      .run(
        params.newCheckOutDate.slice(0, 10),
        newNights,
        subtotal,
        taxAmount,
        serviceCharge,
        totalAmount,
        balanceDue,
        params.reservationId
      );
    if (res.folio_id) {
      await db
        .prepare(
          `UPDATE folio_charges SET quantity = ?, tax_amount = ?, service_charge = ?, total_amount = ?, payment_status = ?, updated_at = datetime('now')
           WHERE folio_id = ? AND source_type = 'reservation' AND source_id = ?`
        )
        .run(
          newNights,
          taxAmount,
          serviceCharge,
          totalAmount,
          balanceDue <= 0.01 ? 'paid' : amountPaid > 0 ? 'partial' : 'unpaid',
          String(res.folio_id),
          params.reservationId
        );
      await recalculateFolioTotals(db, String(res.folio_id));
    }
  } else if (params.action === 'record_payment') {
    const payAmt = roundMoney(params.paymentAmount ?? 0);
    if (payAmt <= 0) {
      throw new DomainError('Payment amount must be greater than zero', 400);
    }
    if (balanceDue <= 0.01) {
      throw new DomainError('Accommodation balance is already fully PAID.', 409);
    }
    const resFolioId = res.folio_id ? String(res.folio_id) : null;
    if (receptionDept) {
      const shift = await getOrCreateOpenShift(db, {
        businessId: params.businessId,
        branchId: String(res.branch_id),
        departmentId: receptionDept.id,
        openedByUserId: params.actorUserId,
      });
      const cashierSessionId = await findOpenCashierSessionId(db, params.businessId, params.actorUserId, receptionDept.id);
      const receiptNum = generateRef('RCP');
      await db
        .prepare(
          `INSERT INTO payments
           (id, payment_ref, business_id, branch_id, department_id, shift_id, reservation_id, folio_id, receipt_number, payment_method, payment_type, amount, status, recorded_by_user_id, recorded_by_name, cashier_session_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'payment', ?, 'completed', ?, ?, ?)`
        )
        .run(
          newId('pay'),
          generateRef('PAY'),
          params.businessId,
          String(res.branch_id),
          receptionDept.id,
          shift.id,
          params.reservationId,
          resFolioId,
          receiptNum,
          params.paymentMethod || 'cash',
          payAmt,
          params.actorUserId,
          params.actorName,
          cashierSessionId
        );
    }
    amountPaid = roundMoney(amountPaid + payAmt);
    balanceDue = roundMoney(Math.max(0, totalAmount - amountPaid));
    await db
      .prepare(`UPDATE reservations SET amount_paid = ?, balance_due = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(amountPaid, balanceDue, params.reservationId);
    if (resFolioId) {
      await db
        .prepare(
          `UPDATE folio_charges SET amount_paid = ?, payment_status = ?, updated_at = datetime('now')
           WHERE folio_id = ? AND source_type = 'reservation' AND source_id = ?`
        )
        .run(amountPaid, balanceDue <= 0.01 ? 'paid' : 'partial', resFolioId, params.reservationId);
      await recalculateFolioTotals(db, resFolioId);
    }
  }

  await recordAuditLog(db, {
    businessId: params.businessId,
    branchId: String(res.branch_id),
    departmentId: receptionDept?.id ?? null,
    actorUserId: params.actorUserId,
    actorName: params.actorName,
    action: `reservation_${params.action}`,
    entityType: 'reservation',
    entityId: params.reservationId,
    previousValue: { status: res.status, totalAmount: res.total_amount, amountPaid: res.amount_paid },
    newValue: { status, totalAmount, amountPaid, balanceDue },
  });

  emitBusinessEvent({
    type: 'reservation',
    businessId: params.businessId,
    branchId: String(res.branch_id),
    departmentId: receptionDept?.id,
    departmentName: 'Front Desk & Reception',
    customerId: res.customer_id ? String(res.customer_id) : undefined,
    reference: String(res.booking_ref || params.reservationId),
    amount: balanceDue,
    summary: `Reservation ${String(res.booking_ref || params.reservationId)} action: ${params.action} (${status})`,
    timestamp: new Date().toISOString(),
  });

  return { status, balanceDue, totalAmount };
}
