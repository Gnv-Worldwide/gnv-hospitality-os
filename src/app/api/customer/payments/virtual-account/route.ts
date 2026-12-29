import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId, withCustomerTransaction, withTenantTransaction } from '@/lib/db/client';
import { requireSession } from '@/lib/auth/session';
import { isBusinessPaymentMethodEnabled } from '@/lib/payments/business-config';
import { assertGatewayActiveOrThrow } from '@/lib/payments/gateway-control';
import { GatewayConfigRow, GatewayProviderId, getPaymentGatewayAdapter } from '@/lib/payments/providers';
import { generateRef, handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req);
    if (!session.customerId) {
      return NextResponse.json({ error: 'Customer session required' }, { status: 403 });
    }

    const body = await parseBoundedJson<Record<string, any>>(req, 16 * 1024);
    const orderId = body.orderId ? String(body.orderId) : null;
    const reservationId = body.reservationId ? String(body.reservationId) : null;
    if (!orderId && !reservationId) {
      return NextResponse.json({ error: 'orderId or reservationId required' }, { status: 400 });
    }

    const db = await getDb();
    const preferredProvider: GatewayProviderId =
      body.provider === 'flutterwave' ? 'flutterwave' : 'paystack';
    await assertGatewayActiveOrThrow(db, preferredProvider, {
      channel: 'customer_virtual_account',
      actorUserId: session.userId,
      actorName: session.fullName,
    });
    const targetRow = await withCustomerTransaction(session.userId, session.customerId, async (tx) => {
      if (orderId) {
        const ord = (await tx
          .prepare(`SELECT business_id, branch_id, folio_id, total_amount, amount_paid FROM orders WHERE id = ? AND customer_id = ?`)
          .get(orderId, session.customerId)) as Record<string, unknown> | undefined;
        if (!ord) return null;
        return {
          businessId: String(ord.business_id),
          branchId: String(ord.branch_id),
          folioId: String(ord.folio_id || ''),
          expectedAmount: Math.max(0, Number(ord.total_amount) - Number(ord.amount_paid || 0)),
        };
      }
      const resv = (await tx
        .prepare(`SELECT business_id, branch_id, folio_id, balance_due FROM reservations WHERE id = ? AND customer_id = ?`)
        .get(reservationId, session.customerId)) as Record<string, unknown> | undefined;
      if (!resv) return null;
      return {
        businessId: String(resv.business_id),
        branchId: String(resv.branch_id),
        folioId: String(resv.folio_id || ''),
        expectedAmount: Number(resv.balance_due),
      };
    });
    if (!targetRow) {
      return NextResponse.json({ error: orderId ? 'Order not found' : 'Booking not found' }, { status: 404 });
    }
    const { businessId, branchId, folioId, expectedAmount } = targetRow;
    const prep = await withTenantTransaction(businessId, async (tx) => {
      if (!(await isBusinessPaymentMethodEnabled(tx, businessId, 'virtual_account'))) {
        return { error: 'Dedicated virtual bank accounts are not enabled for this business.', status: 400 as const };
      }

      const biz = (await tx.prepare(`SELECT name, currency FROM businesses WHERE id = ?`).get(businessId)) as {
        name: string;
        currency: string;
      };

      const existing = (await tx
        .prepare(
          `SELECT * FROM virtual_payment_accounts
           WHERE business_id = ? AND status = 'active' AND ((CAST(? AS TEXT) IS NOT NULL AND order_id = ?) OR (CAST(? AS TEXT) IS NOT NULL AND reservation_id = ?))
           LIMIT 1`
        )
        .get(businessId, orderId, orderId, reservationId, reservationId)) as Record<string, unknown> | undefined;
      if (existing) {
        return { existing };
      }

      const gwConfig = (await tx
        .prepare(`SELECT * FROM payment_provider_configs WHERE business_id = ? AND provider = ?`)
        .get(businessId, preferredProvider)) as GatewayConfigRow | undefined;

      return { biz, gwConfig };
    });

    if ('error' in prep && prep.error) {
      return NextResponse.json({ error: prep.error }, { status: prep.status });
    }
    if ('existing' in prep && prep.existing) {
      return NextResponse.json({ virtualAccount: prep.existing });
    }

    // Perform gateway account generation outside any active DB transaction
    const txRef = generateRef('VA');
    const generated = getPaymentGatewayAdapter(preferredProvider).createVirtualAccount({
      businessId,
      businessName: prep.biz!.name,
      config: prep.gwConfig,
      customerName: session.fullName,
      customerEmail: session.email,
      amount: expectedAmount,
      transactionRef: txRef,
    });

    const created = await withTenantTransaction(businessId, async (tx) => {
      const id = newId('vpa');
      await tx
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

      return tx.prepare(`SELECT * FROM virtual_payment_accounts WHERE id = ?`).get(id);
    });

    return NextResponse.json({ virtualAccount: created }, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
