import { NextRequest, NextResponse } from 'next/server';
import { getDb, withTransaction } from '@/lib/db/client';
import { requireSession } from '@/lib/auth/session';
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
                br.name AS branch_name, br.address AS branch_address
         FROM reservations r
         JOIN rooms rm ON rm.id = r.room_id
         JOIN room_categories rc ON rc.id = rm.category_id
         JOIN businesses b ON b.id = r.business_id
         JOIN branches br ON br.id = r.branch_id
         WHERE r.customer_id = ?
         ORDER BY r.created_at DESC`
      )
      .all(session.customerId)) as Array<Record<string, unknown>>;

    const bookings = raw.map((b) => ({
      ...b,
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
    const paymentMethod = (body.paymentMethod || 'paystack') as
      | 'cash'
      | 'pos_card'
      | 'bank_transfer'
      | 'paystack'
      | 'flutterwave'
      | 'online';
    const isOnlineGateway = paymentMethod === 'paystack' || paymentMethod === 'flutterwave' || paymentMethod === 'online';

    const db = await getDb();
    if (businessId) {
      await assertSubscriptionAccess(db, businessId);
    }
    const methodCheckKey: PaymentMethodKey =
      paymentMethod === 'paystack' || paymentMethod === 'online'
        ? 'paystack'
        : paymentMethod === 'flutterwave'
          ? 'flutterwave'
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
      .prepare(`SELECT price_per_night FROM rooms WHERE id = ? AND business_id = ?`)
      .get(roomId, businessId)) as { price_per_night: number } | undefined;

    if (!room) {
      return NextResponse.json({ error: 'Room not found' }, { status: 404 });
    }

    const biz = (await db.prepare(`SELECT currency, tax_rate, service_charge_rate FROM businesses WHERE id = ?`).get(businessId)) as {
      currency: string;
      tax_rate: number;
      service_charge_rate: number;
    };

    const cust = (await db
      .prepare(`SELECT full_name, phone FROM customers WHERE id = ?`)
      .get(session.customerId)) as { full_name: string; phone: string } | undefined;

    const result = await withTransaction((tx) =>
      createReservation(tx, {
        businessId,
        branchId,
        roomId,
        customerId: session.customerId,
        customerUserId: session.userId,
        guestName: String(body.guestName || cust?.full_name || session.fullName),
        guestPhone: String(body.guestPhone || cust?.phone || ''),
        guestEmail: String(body.guestEmail || session.email),
        checkInDate,
        checkOutDate,
        depositAmount: 0,
        paymentMethod,
        source: 'online',
        createdByUserId: session.userId,
        createdByName: String(body.guestName || session.fullName),
        clientTxId: body.clientTxId || null,
        notes: String(body.notes || ''),
      })
    );

    const gatewayRef = generateRef('GW');
    const paymentGateway = await initializePaymentWithProvider(db, {
      businessId,
      provider: paymentMethod === 'online' ? 'paystack' : (paymentMethod as 'paystack' | 'flutterwave' | 'cash' | 'pos_card' | 'bank_transfer'),
      amount: result.totalAmount,
      currency: biz?.currency || 'NGN',
      customerEmail: session.email,
      reference: gatewayRef,
    });

    return NextResponse.json(
      {
        ...result,
        requiresPaymentVerification: isOnlineGateway && result.totalAmount > 0,
        paymentGateway,
      },
      { status: 201 }
    );
  } catch (err) {
    return handleApiError(err);
  }
}
