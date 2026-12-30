import { NextRequest, NextResponse } from 'next/server';
import { getDb, withCustomerTransaction, withTenantTransaction } from '@/lib/db/client';
import { requireSession } from '@/lib/auth/session';
import {
  getBusinessGuestRegistrationConfig,
  saveGuestRegistrationForReservation,
  validateGuestRegistrationInput,
} from '@/lib/domain/guest-registration';
import { createReservation } from '@/lib/domain/reservations';
import { assertGatewayActiveOrThrow } from '@/lib/payments/gateway-control';
import { initializePaymentWithProvider } from '@/lib/payments/providers';
import { isBusinessPaymentMethodEnabled, PaymentMethodKey } from '@/lib/payments/business-config';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { sendBookingConfirmationEmail } from '@/lib/email/transactional-notices';
import { generateRef, handleApiError, MAX_GUEST_ID_JSON_REQUEST_BYTES, parseBoundedJson, safeJsonParse } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const db = await getDb();

    if (!session.customerId) {
      return NextResponse.json({ bookings: [] });
    }

    const raw = (await withCustomerTransaction(session.userId, session.customerId, (tx) =>
      tx
        .prepare(
          `SELECT r.*, rm.room_number, rm.room_name, rm.primary_image_url, rm.images_json, rc.name AS room_category, rc.image_url AS category_image_url, b.name AS business_name, b.slug AS business_slug, b.currency,
                  br.name AS branch_name, br.address AS branch_address,
                  gr.id AS guest_registration_id, gr.city AS guest_city, gr.country AS guest_country,
                  gr.id_type AS guest_id_type, gr.id_number_masked AS guest_id_masked
           FROM reservations r
           JOIN rooms rm ON rm.id = r.room_id
           JOIN room_categories rc ON rc.id = rm.category_id
           JOIN businesses b ON b.id = r.business_id
           JOIN branches br ON br.id = r.branch_id
           LEFT JOIN guest_registrations gr ON gr.reservation_id = r.id
           WHERE r.customer_id = ?
           ORDER BY r.created_at DESC`
        )
        .all(session.customerId)
    )) as Array<Record<string, unknown>>;

    // Never leak raw identification numbers or file paths in customer bookings feed
    const bookings = raw.map((b) => ({
      ...b,
      has_id_on_file: Boolean(b.guest_id_masked),
      roomImages: safeJsonParse<string[]>(b.images_json, []),
    }));

    return NextResponse.json({ bookings });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req);
    if (!session.customerId) {
      return NextResponse.json({ error: 'Customer profile required to book' }, { status: 403 });
    }

    const body = await parseBoundedJson<Record<string, any>>(req, MAX_GUEST_ID_JSON_REQUEST_BYTES);
    const roomId = String(body.roomId || '');
    if (!roomId) return NextResponse.json({ error: 'A room is required to book.' }, { status: 400 });
    const db = await getDb();
    const room = (await db
      .prepare(
        `SELECT r.business_id, r.branch_id, r.price_per_night
         FROM rooms r
         JOIN businesses b ON b.id = r.business_id
         WHERE r.id = ? AND r.is_active = 1 AND b.status = 'active'`
      )
      .get(roomId)) as { business_id: string; branch_id: string; price_per_night: number } | undefined;
    if (!room) return NextResponse.json({ error: 'Room not found or inactive' }, { status: 404 });
    const businessId = String(room.business_id);
    if (body.businessId && String(body.businessId) !== businessId) {
      return NextResponse.json({ error: 'Business does not own the selected room.' }, { status: 400 });
    }
    const requestedBranchId = String(body.branchId || '');
    if (requestedBranchId && requestedBranchId !== String(room.branch_id)) {
      return NextResponse.json({ error: 'Branch does not own the selected room.' }, { status: 400 });
    }
    const branchId = String(room.branch_id);
    const checkInDate = String(body.checkInDate || '');
    const checkOutDate = String(body.checkOutDate || '');
    const rawPaymentMethod = String(body.paymentMethod || 'paystack');
    if (rawPaymentMethod === 'flutterwave') {
      await assertGatewayActiveOrThrow(db, 'flutterwave', {
        channel: 'customer_booking_checkout',
        businessId,
        actorUserId: session.userId,
        actorName: session.fullName,
      });
    }
    const paymentMethod = rawPaymentMethod as
      | 'cash'
      | 'pos_card'
      | 'bank_transfer'
      | 'paystack'
      | 'flutterwave'
      | 'online';
    const isOnlineGateway =
      paymentMethod === 'paystack' || paymentMethod === 'flutterwave' || paymentMethod === 'online';

    const preflight = await withTenantTransaction(businessId, async (tx) => {
      await assertSubscriptionAccess(tx, businessId);
      const regCfg = await getBusinessGuestRegistrationConfig(tx, businessId);
      const methodKey: PaymentMethodKey =
        paymentMethod === 'paystack' || paymentMethod === 'online'
          ? 'paystack'
          : paymentMethod === 'flutterwave'
            ? 'flutterwave'
            : paymentMethod === 'bank_transfer'
            ? 'bank_transfer'
            : paymentMethod === 'pos_card'
              ? 'pos_card'
              : 'cash';
      const enabled = await isBusinessPaymentMethodEnabled(tx, businessId, methodKey);
      const businessRow = (await tx
        .prepare(
          `SELECT b.name, b.currency, b.tax_rate, b.service_charge_rate, bp.email AS business_email
           FROM businesses b
           LEFT JOIN business_profiles bp ON bp.business_id = b.id
           WHERE b.id = ?`
        )
        .get(businessId)) as {
        name: string;
        currency: string;
        tax_rate: number;
        service_charge_rate: number;
        business_email?: string;
      };
      return { regCfg, enabled, businessRow };
    });

    const regConfig = preflight.regCfg;
    const validation = validateGuestRegistrationInput(
      regConfig,
      {
        fullName: String(body.guestName ?? ''),
        phone: String(body.guestPhone ?? ''),
        email: body.guestEmail !== undefined ? String(body.guestEmail) : session.email || '',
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
        privacyConsent: Boolean(body.privacyConsent),
      },
      'booking',
      { checkInDate }
    );

    if (!validation.valid) {
      return NextResponse.json(
        { error: validation.error, fieldErrors: validation.fieldErrors, code: 'INVALID_GUEST_DETAILS' },
        { status: 400 }
      );
    }

    if (!preflight.enabled) {
      return NextResponse.json(
        { error: `Payment method "${paymentMethod}" is not enabled by this hotel.`, code: 'PAYMENT_METHOD_DISABLED' },
        { status: 400 }
      );
    }

    const biz = preflight.businessRow;
    const gatewayRef = generateRef('GW');
    const guestData = validation.data;

    const { result, registration } = await withTenantTransaction(businessId, async (tx) => {
      const created = await createReservation(tx, {
        businessId,
        branchId,
        roomId,
        customerId: session.customerId,
        customerUserId: session.userId,
        guestName: guestData.fullName,
        guestPhone: guestData.phoneNormalized,
        guestEmail: guestData.email || session.email,
        checkInDate,
        checkOutDate,
        depositAmount: 0,
        paymentMethod,
        source: 'online',
        createdByUserId: session.userId,
        createdByName: guestData.fullName,
        clientTxId: body.clientTxId || null,
        notes: String(body.notes || ''),
      });

      await tx
        .prepare(`UPDATE reservations SET gateway_ref = ? WHERE id = ? AND business_id = ?`)
        .run(gatewayRef, created.reservationId, businessId);

      const savedReg = await saveGuestRegistrationForReservation(tx, {
        businessId,
        branchId,
        reservationId: created.reservationId,
        customerId: session.customerId,
        checkOutDate,
        retentionDays: regConfig.idRetentionDays,
        guest: guestData,
        actorUserId: session.userId,
        actorName: guestData.fullName,
      });

      return { result: created, registration: savedReg };
    });

    const appBase = (process.env.NEXT_PUBLIC_APP_URL || '').trim().replace(/\/$/, '') || req.nextUrl.origin;
    const paymentGateway = await initializePaymentWithProvider(db, {
      businessId,
      provider:
        paymentMethod === 'online'
          ? 'paystack'
          : (paymentMethod as 'paystack' | 'flutterwave' | 'cash' | 'pos_card' | 'bank_transfer'),
      amount: result.totalAmount,
      currency: biz?.currency || 'NGN',
      customerEmail: guestData.email || session.email,
      reference: gatewayRef,
      scope: 'business_customer',
      metadata: {
        scope: 'business_customer',
        businessId,
        reservationId: result.reservationId,
        folioId: result.folioId,
      },
      callbackUrl: `${appBase}/customer?tab=bookings&gatewayRef=${encodeURIComponent(gatewayRef)}&reservationId=${encodeURIComponent(result.reservationId)}`,
      requestedMode: body.requestedMode === 'live' ? 'live' : undefined,
    });

    if (
      isOnlineGateway &&
      paymentGateway.reference &&
      paymentGateway.reference !== gatewayRef
    ) {
      await withTenantTransaction(businessId, (tx) =>
        tx
          .prepare(
            `UPDATE reservations SET gateway_ref = ? WHERE id = ? AND business_id = ? AND COALESCE(amount_paid, 0) = 0`
          )
          .run(paymentGateway.reference, result.reservationId, businessId)
      );
    }

    await sendBookingConfirmationEmail({
      to: guestData.email || session.email,
      guestName: guestData.fullName,
      businessName: biz?.name || 'HOSPITALITY OS Partner',
      businessEmail: biz?.business_email || undefined,
      bookingRef: result.bookingRef,
      checkInDate,
      checkOutDate,
      totalAmount: result.totalAmount,
      currency: biz?.currency || 'NGN',
    });

    return NextResponse.json(
      {
        ...result,
        registrationId: registration.registrationId,
        hasIdOnFile: registration.hasIdOnFile,
        idExpiryStatus: guestData.idExpiryStatus,
        expiryWarning: guestData.expiryWarning || undefined,
        requiresPaymentVerification: isOnlineGateway && result.totalAmount > 0,
        paymentGateway,
      },
      { status: 201 }
    );
  } catch (err) {
    return handleApiError(err);
  }
}
