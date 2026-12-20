import { NextRequest, NextResponse } from 'next/server';
import { getDb, withTenantTransaction } from '@/lib/db/client';
import { requireSession } from '@/lib/auth/session';
import {
  getBusinessGuestRegistrationConfig,
  saveGuestRegistrationForReservation,
  validateGuestRegistrationInput,
} from '@/lib/domain/guest-registration';
import { createReservation } from '@/lib/domain/reservations';
import { initializePaymentWithProvider } from '@/lib/payments/providers';
import { isBusinessPaymentMethodEnabled, PaymentMethodKey } from '@/lib/payments/business-config';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { generateRef, handleApiError, safeJsonParse } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const db = await getDb();

    if (!session.customerId) {
      return NextResponse.json({ bookings: [] });
    }

    const raw = (await db
      .prepare(
        `SELECT r.*, rm.room_number, rm.images_json, rc.name AS room_category, b.name AS business_name, b.slug AS business_slug, b.currency,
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
      .all(session.customerId)) as Array<Record<string, unknown>>;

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

    const body = await req.json();
    const businessId = String(body.businessId || '');
    const branchId = String(body.branchId || '');
    const roomId = String(body.roomId || '');
    const checkInDate = String(body.checkInDate || '');
    const checkOutDate = String(body.checkOutDate || '');
    const rawPaymentMethod = String(body.paymentMethod || 'paystack');
    if (rawPaymentMethod === 'flutterwave') {
      return NextResponse.json(
        { error: 'Flutterwave is no longer supported. Please pay with Paystack or another enabled method.' },
        { status: 400 }
      );
    }
    const paymentMethod = rawPaymentMethod as
      | 'cash'
      | 'pos_card'
      | 'bank_transfer'
      | 'paystack'
      | 'online';
    const isOnlineGateway = paymentMethod === 'paystack' || paymentMethod === 'online';

    const db = await getDb();
    if (businessId) {
      await assertSubscriptionAccess(db, businessId);
    }

    const regConfig = await getBusinessGuestRegistrationConfig(db, businessId);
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

    const methodCheckKey: PaymentMethodKey =
      paymentMethod === 'paystack' || paymentMethod === 'online'
        ? 'paystack'
        : paymentMethod === 'bank_transfer'
          ? 'bank_transfer'
          : paymentMethod === 'pos_card'
            ? 'pos_card'
            : 'cash';

    if (!(await isBusinessPaymentMethodEnabled(db, businessId, methodCheckKey))) {
      return NextResponse.json(
        { error: `Payment method "${paymentMethod}" is not enabled by this hotel.`, code: 'PAYMENT_METHOD_DISABLED' },
        { status: 400 }
      );
    }

    const room = (await db
      .prepare(`SELECT price_per_night, branch_id FROM rooms WHERE id = ? AND business_id = ?`)
      .get(roomId, businessId)) as { price_per_night: number; branch_id: string } | undefined;

    if (!room) {
      return NextResponse.json({ error: 'Room not found' }, { status: 404 });
    }

    const biz = (await db.prepare(`SELECT currency, tax_rate, service_charge_rate FROM businesses WHERE id = ?`).get(businessId)) as {
      currency: string;
      tax_rate: number;
      service_charge_rate: number;
    };

    const guestData = validation.data;

    const { result, registration } = await withTenantTransaction(businessId, async (tx) => {
      const created = await createReservation(tx, {
        businessId,
        branchId: branchId || room.branch_id,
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

      const savedReg = await saveGuestRegistrationForReservation(tx, {
        businessId,
        branchId: branchId || room.branch_id,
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

    const gatewayRef = generateRef('GW');
    await db
      .prepare(`UPDATE reservations SET gateway_ref = ? WHERE id = ? AND business_id = ?`)
      .run(gatewayRef, result.reservationId, businessId);

    const appBase = (process.env.NEXT_PUBLIC_APP_URL || '').trim().replace(/\/$/, '') || req.nextUrl.origin;
    const paymentGateway = await initializePaymentWithProvider(db, {
      businessId,
      provider: paymentMethod === 'online' ? 'paystack' : (paymentMethod as 'paystack' | 'cash' | 'pos_card' | 'bank_transfer'),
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
