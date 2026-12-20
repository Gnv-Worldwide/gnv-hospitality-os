import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId } from '@/lib/db/client';
import { requireSession } from '@/lib/auth/session';
import { isBusinessPaymentMethodEnabled } from '@/lib/payments/business-config';
import { GatewayConfigRow, GatewayProviderId, getPaymentGatewayAdapter } from '@/lib/payments/providers';
import { generateRef, handleApiError } from '@/lib/utils/format';

export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req);
    if (!session.customerId) {
      return NextResponse.json({ error: 'Customer session required' }, { status: 403 });
    }

    const body = await req.json();
    const orderId = body.orderId ? String(body.orderId) : null;
    const reservationId = body.reservationId ? String(body.reservationId) : null;
    if (!orderId && !reservationId) {
      return NextResponse.json({ error: 'orderId or reservationId required' }, { status: 400 });
    }

    const db = await getDb();
    let businessId = '';
    let branchId = '';
    let folioId = '';
    let expectedAmount = 0;

    if (orderId) {
      const ord = (await db
        .prepare(`SELECT * FROM orders WHERE id = ? AND customer_id = ?`)
        .get(orderId, session.customerId)) as Record<string, unknown> | undefined;
      if (!ord) return NextResponse.json({ error: 'Order not found' }, { status: 404 });
      businessId = String(ord.business_id);
      branchId = String(ord.branch_id);
      folioId = String(ord.folio_id || '');
      expectedAmount = Math.max(0, Number(ord.total_amount) - Number(ord.amount_paid || 0));
    } else if (reservationId) {
      const resv = (await db
        .prepare(`SELECT * FROM reservations WHERE id = ? AND customer_id = ?`)
        .get(reservationId, session.customerId)) as Record<string, unknown> | undefined;
      if (!resv) return NextResponse.json({ error: 'Booking not found' }, { status: 404 });
      businessId = String(resv.business_id);
      branchId = String(resv.branch_id);
      folioId = String(resv.folio_id || '');
      expectedAmount = Number(resv.balance_due);
    }

    if (!(await isBusinessPaymentMethodEnabled(db, businessId, 'virtual_account'))) {
      return NextResponse.json({ error: 'Dedicated virtual bank accounts are not enabled for this business.' }, { status: 400 });
    }

    const biz = (await db.prepare(`SELECT name, currency FROM businesses WHERE id = ?`).get(businessId)) as {
      name: string;
      currency: string;
    };

    const existing = (await db
      .prepare(
        `SELECT * FROM virtual_payment_accounts
         WHERE business_id = ? AND status = 'active' AND ((CAST(? AS TEXT) IS NOT NULL AND order_id = ?) OR (CAST(? AS TEXT) IS NOT NULL AND reservation_id = ?))
         LIMIT 1`
      )
      .get(businessId, orderId, orderId, reservationId, reservationId)) as Record<string, unknown> | undefined;
    if (existing) {
      return NextResponse.json({ virtualAccount: existing });
    }

    if (body.provider === 'flutterwave') {
      return NextResponse.json(
        { error: 'Flutterwave virtual accounts have been removed. Only Paystack virtual accounts are supported.' },
        { status: 400 }
      );
    }
    const preferredProvider: GatewayProviderId = 'paystack';
    const gwConfig = (await db
      .prepare(`SELECT * FROM payment_provider_configs WHERE business_id = ? AND provider = ?`)
      .get(businessId, preferredProvider)) as GatewayConfigRow | undefined;

    const txRef = generateRef('VA');
    const generated = getPaymentGatewayAdapter(preferredProvider).createVirtualAccount({
      businessId,
      businessName: biz.name,
      config: gwConfig,
      customerName: session.fullName,
      customerEmail: session.email,
      amount: expectedAmount,
      transactionRef: txRef,
    });

    const id = newId('vpa');
    await db
      .prepare(
        `INSERT INTO virtual_payment_accounts
         (id, business_id, branch_id, customer_id, folio_id, order_id, reservation_id, provider, bank_name, account_number, account_name, transaction_ref, expected_amount, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')`
      )
      .run(
        id,
        businessId,
        branchId,
        session.customerId,
        folioId || null,
        orderId,
        reservationId,
        preferredProvider,
        generated.bankName,
        generated.accountNumber,
        generated.accountName,
        txRef,
        expectedAmount
      );

    const created = await db.prepare(`SELECT * FROM virtual_payment_accounts WHERE id = ?`).get(id);
    return NextResponse.json({ virtualAccount: created }, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
