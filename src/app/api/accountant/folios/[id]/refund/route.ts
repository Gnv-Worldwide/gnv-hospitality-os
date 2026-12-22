import { NextRequest, NextResponse } from 'next/server';
import { getDb, withTenantTransaction } from '@/lib/db/client';
import {
  assertSameBusinessOrAlert,
  requirePermission,
  requireSession,
  requireTenantStaffSession,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { refundFolioPayment } from '@/lib/domain/folios';
import { refundPaymentWithProvider } from '@/lib/payments/providers';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError } from '@/lib/utils/format';

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    requirePermission(session, PERMISSIONS.POS_REFUND_ISSUE);

    const { id } = await context.params;
    const body = await req.json();
    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);

    const folio = (await db
      .prepare(`SELECT id, business_id, total_paid FROM customer_folios WHERE id = ?`)
      .get(id)) as { id: string; business_id: string; total_paid: number } | undefined;
    if (!folio) {
      return NextResponse.json({ error: 'Folio not found' }, { status: 404 });
    }
    await assertSameBusinessOrAlert(session, folio.business_id, 'issue folio refund');

    // Look up the original settled payment so refunds route through the business's original provider account
    const origPay = (await db
      .prepare(
        `SELECT payment_method, provider_ref
         FROM payments
         WHERE folio_id = ? AND business_id = ? AND payment_type IN ('payment', 'deposit') AND status = 'completed'
         ORDER BY created_at DESC LIMIT 1`
      )
      .get(id, session.businessId)) as { payment_method: string; provider_ref: string } | undefined;

    const method = (body.paymentMethod || origPay?.payment_method || 'cash') as
      | 'cash'
      | 'pos_card'
      | 'bank_transfer'
      | 'paystack'
      | 'online';
    if ((method as string) === 'flutterwave') {
      return NextResponse.json(
        { error: 'Flutterwave has been removed. Only Paystack is supported for online refunds.' },
        { status: 400 }
      );
    }
    const refundAmount = Number(body.amount || 0);
    const reason = String(body.reason || '');

    let gatewayRefundRef = '';
    if (method === 'paystack' || method === 'online') {
      const origRef = String(body.originalReference || origPay?.provider_ref || '');
      if (!origRef) {
        return NextResponse.json(
          { error: 'Original gateway transaction reference is required to refund an online payment.' },
          { status: 400 }
        );
      }
      const biz = (await db.prepare(`SELECT currency FROM businesses WHERE id = ?`).get(session.businessId)) as
        | { currency?: string }
        | undefined;
      const gwRefund = await refundPaymentWithProvider(db, {
        businessId: session.businessId,
        provider: method,
        originalReference: origRef,
        amount: refundAmount,
        currency: biz?.currency || 'NGN',
        reason,
        confirmSandbox: body.confirmSandbox === true,
      });
      gatewayRefundRef = gwRefund.refundRef;
    }

    const result = await withTenantTransaction(session.businessId, (tx) =>
      refundFolioPayment(tx, {
        businessId: session.businessId,
        folioId: id,
        folioChargeId: body.folioChargeId || null,
        paymentMethod: method,
        amount: refundAmount,
        reason,
        providerRef: gatewayRefundRef,
        actorUserId: session.userId,
        actorName: session.fullName,
      })
    );

    return NextResponse.json(result, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
