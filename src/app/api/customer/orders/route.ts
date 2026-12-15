import { NextRequest, NextResponse } from 'next/server';
import { getDb, withTransaction } from '@/lib/db/client';
import { requireSession } from '@/lib/auth/session';
import { createAndRouteOrder } from '@/lib/domain/orders';
import { initializePaymentWithProvider } from '@/lib/payments/providers';
import { isBusinessPaymentMethodEnabled, PaymentMethodKey } from '@/lib/payments/business-config';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { generateRef, handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const db = await getDb();
    if (!session.customerId) {
      return NextResponse.json({ orders: [] });
    }

    const orders = (await db
      .prepare(
        `SELECT o.*, b.name AS business_name, b.slug AS business_slug, b.currency, b.tax_rate, b.service_charge_rate,
                b.supports_delivery, b.delivery_fee AS business_delivery_fee, br.name AS branch_name
         FROM orders o
         JOIN businesses b ON b.id = o.business_id
         JOIN branches br ON br.id = o.branch_id
         WHERE o.customer_id = ?
         ORDER BY o.created_at DESC`
      )
      .all(session.customerId)) as Array<Record<string, unknown>>;

    const enriched = await Promise.all(
      orders.map(async (o) => {
        const departmentQueues = await db
          .prepare(
            `SELECT dq.id, dq.department_id, dq.status, dq.subtotal, d.name AS department_name, d.type AS department_type
             FROM department_orders dq
             JOIN departments d ON d.id = dq.department_id
             WHERE dq.order_id = ?`
          )
          .all(String(o.id));
        const items = await db
          .prepare(
            `SELECT oi.id, oi.department_order_id, oi.product_id, oi.product_name, oi.quantity, oi.serving_unit,
                    oi.unit_price, oi.line_total, oi.status, p.image_url, p.is_available, d.name AS department_name, d.type AS department_type
             FROM order_items oi
             LEFT JOIN products p ON p.id = oi.product_id
             LEFT JOIN department_orders dq ON dq.id = oi.department_order_id
             LEFT JOIN departments d ON d.id = dq.department_id
             WHERE oi.order_id = ?`
          )
          .all(String(o.id));
        const effectiveStatus =
          o.fulfillment_stage === 'out_for_delivery' && o.status === 'ready' ? 'out_for_delivery' : String(o.status);
        return { ...o, effectiveStatus, departmentQueues, items };
      })
    );

    return NextResponse.json({ orders: enriched });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req);
    if (!session.customerId) {
      return NextResponse.json({ error: 'Customer profile required to place orders' }, { status: 403 });
    }

    const body = await req.json();
    const businessId = String(body.businessId || '');
    const branchId = String(body.branchId || '');
    if (businessId) {
      await assertSubscriptionAccess(await getDb(), businessId);
    }

    // Accept both modern paymentChoice and legacy paymentMethod keys
    const rawChoice = String(body.paymentChoice || body.paymentMethod || 'online_paystack');
    const paymentChoice =
      rawChoice === 'paystack'
        ? 'online_paystack'
        : rawChoice === 'flutterwave'
          ? 'online_flutterwave'
          : rawChoice;

    const gatewayProvider: 'paystack' | 'flutterwave' | 'cash' | 'bank_transfer' =
      paymentChoice === 'online_paystack'
        ? 'paystack'
        : paymentChoice === 'online_flutterwave'
          ? 'flutterwave'
          : paymentChoice === 'bank_transfer'
            ? 'bank_transfer'
            : 'cash';

    const isOnlineGateway = paymentChoice === 'online_paystack' || paymentChoice === 'online_flutterwave';
    const gatewayRef = isOnlineGateway ? generateRef('GW') : '';

    const db = await getDb();
    const biz = (await db
      .prepare(`SELECT currency, tax_rate, service_charge_rate FROM businesses WHERE id = ?`)
      .get(businessId)) as
      | { currency: string; tax_rate: number; service_charge_rate: number }
      | undefined;

    if (!biz) {
      return NextResponse.json({ error: 'Business not found' }, { status: 404 });
    }

    const methodCheckKey: PaymentMethodKey =
      paymentChoice === 'online_paystack'
        ? 'paystack'
        : paymentChoice === 'online_flutterwave'
          ? 'flutterwave'
          : paymentChoice === 'bank_transfer'
            ? 'bank_transfer'
            : paymentChoice === 'virtual_account'
              ? 'virtual_account'
              : paymentChoice === 'charge_to_room'
                ? 'charge_to_room'
                : paymentChoice === 'pos_card'
                  ? 'pos_card'
                  : 'cash';

    if (!(await isBusinessPaymentMethodEnabled(db, businessId, methodCheckKey))) {
      return NextResponse.json(
        { error: `Payment method "${paymentChoice}" is not enabled for this business.`, code: 'PAYMENT_METHOD_DISABLED' },
        { status: 400 }
      );
    }

    const cust = (await db
      .prepare(`SELECT full_name, phone FROM customers WHERE id = ?`)
      .get(session.customerId)) as { full_name: string; phone: string } | undefined;

    const result = await withTransaction((tx) =>
      createAndRouteOrder(tx, {
        businessId,
        branchId,
        customerId: session.customerId,
        customerUserId: session.userId,
        customerName: String(body.customerName || cust?.full_name || session.fullName),
        customerPhone: String(body.customerPhone || cust?.phone || ''),
        orderType: body.orderType || 'dine_in',
        tableId: body.tableId || null,
        roomId: body.roomId || null,
        tableOrRoomLabel: String(body.tableOrRoomLabel || ''),
        deliveryAddress: String(body.deliveryAddress || ''),
        deliveryInstructions: String(body.deliveryInstructions || ''),
        paymentChoice,
        gatewayRef,
        gatewayProvider: isOnlineGateway ? gatewayProvider : '',
        verifyRoomAccessForCustomer: body.orderType === 'room_service' || paymentChoice === 'charge_to_room',
        specialInstructions: String(body.specialInstructions || ''),
        items: body.items || [],
        payments: [],
        createdByUserId: session.userId,
        createdByName: String(body.customerName || session.fullName),
        clientTxId: body.clientTxId || null,
      })
    );

    const paymentGateway = await initializePaymentWithProvider(db, {
      businessId,
      provider: gatewayProvider,
      amount: result.totalAmount,
      currency: biz.currency || 'NGN',
      customerEmail: session.email,
      reference: gatewayRef || generateRef('GW'),
      requestedMode: body.requestedMode === 'live' ? 'live' : undefined,
    });

    return NextResponse.json(
      {
        ...result,
        paymentChoice,
        paymentStatus: 'unpaid',
        requiresPaymentVerification: isOnlineGateway && result.totalAmount > 0,
        paymentGateway,
      },
      { status: 201 }
    );
  } catch (err) {
    return handleApiError(err);
  }
}
