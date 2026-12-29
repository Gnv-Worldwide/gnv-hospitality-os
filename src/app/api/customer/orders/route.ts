import { NextRequest, NextResponse } from 'next/server';
import { getDb, withCustomerTransaction, withTenantTransaction } from '@/lib/db/client';
import { requireSession } from '@/lib/auth/session';
import { createAndRouteOrder } from '@/lib/domain/orders';
import { calculateDeliveryQuote } from '@/lib/domain/delivery';
import { assertGatewayActiveOrThrow } from '@/lib/payments/gateway-control';
import { initializePaymentWithProvider } from '@/lib/payments/providers';
import { isBusinessPaymentMethodEnabled, PaymentMethodKey } from '@/lib/payments/business-config';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { sendOrderConfirmationEmail } from '@/lib/email/transactional-notices';
import { generateRef, handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const db = await getDb();
    if (!session.customerId) {
      return NextResponse.json({ orders: [] });
    }

    const { searchParams } = new URL(req.url);
    const limit = Math.max(5, Math.min(100, Number(searchParams.get('limit') || 50)));
    const offset = Math.max(0, Number(searchParams.get('offset') || 0));

    const { orders, allQueues, allItems, allEtaHistory, allDeliveries, allCustNotifs } =
      await withCustomerTransaction(session.userId, session.customerId, async (tx) => {
        const orderRows = (await tx
          .prepare(
            `SELECT o.*, b.name AS business_name, b.slug AS business_slug, b.currency, b.tax_rate, b.service_charge_rate,
                    b.supports_delivery, b.delivery_fee AS business_delivery_fee, br.name AS branch_name
             FROM orders o
             JOIN businesses b ON b.id = o.business_id
             JOIN branches br ON br.id = o.branch_id
             WHERE o.customer_id = ?
             ORDER BY o.created_at DESC LIMIT ? OFFSET ?`
          )
          .all(session.customerId, limit, offset)) as Array<Record<string, unknown>>;

        const orderIds = orderRows.map((o) => String(o.id));
        if (orderIds.length === 0) {
          return {
            orders: orderRows,
            allQueues: [] as Array<Record<string, unknown>>,
            allItems: [] as Array<Record<string, unknown>>,
            allEtaHistory: [] as Array<Record<string, unknown>>,
            allDeliveries: [] as Array<Record<string, unknown>>,
            allCustNotifs: [] as Array<Record<string, unknown>>,
          };
        }
        const ph = orderIds.map(() => '?').join(',');
        const [queues, items, etas, delivs, custNotifs] = await Promise.all([
          tx
            .prepare(
              `SELECT dq.id, dq.order_id, dq.department_id, dq.status, dq.subtotal,
                      dq.estimated_prep_minutes, dq.estimated_ready_at, dq.accepted_by_name,
                      dq.rejection_reason, dq.escalated_at,
                      d.name AS department_name, d.type AS department_type
               FROM department_orders dq
               JOIN departments d ON d.id = dq.department_id
               WHERE dq.order_id IN (${ph})`
            )
            .all(...orderIds) as Promise<Array<Record<string, unknown>>>,
          tx
            .prepare(
              `SELECT oi.id, oi.order_id, oi.department_order_id, oi.product_id, oi.product_name, oi.quantity, oi.serving_unit,
                      oi.unit_price, oi.line_total, oi.status, p.image_url, p.is_available, d.name AS department_name, d.type AS department_type
               FROM order_items oi
               LEFT JOIN products p ON p.id = oi.product_id
               LEFT JOIN department_orders dq ON dq.id = oi.department_order_id
               LEFT JOIN departments d ON d.id = dq.department_id
               WHERE oi.order_id IN (${ph})`
            )
            .all(...orderIds) as Promise<Array<Record<string, unknown>>>,
          tx
            .prepare(
              `SELECT id, order_id, department_order_id, previous_minutes, new_minutes, estimated_ready_at, reason, created_at
               FROM order_eta_history WHERE order_id IN (${ph}) ORDER BY created_at DESC`
            )
            .all(...orderIds) as Promise<Array<Record<string, unknown>>>,
          tx
            .prepare(
              `SELECT d.id, d.order_id, d.delivery_ref, d.status, d.delivery_fee, d.delivery_fee_bearer,
                      d.estimated_pickup_at, d.estimated_arrival_at, d.tracking_enabled,
                      d.last_latitude, d.last_longitude, d.last_location_at,
                      d.assigned_at, d.accepted_at, d.arrived_pickup_at, d.picked_up_at,
                      d.on_the_way_at, d.arrived_dest_at, d.delivered_at, d.completed_at,
                      d.pickup_address, d.delivery_address,
                      r.full_name AS rider_full_name, r.photo_url AS rider_photo_url,
                      r.vehicle_type AS rider_vehicle_type, r.vehicle_plate AS rider_vehicle_plate
               FROM deliveries d
               LEFT JOIN riders r ON r.id = d.rider_id
               WHERE d.order_id IN (${ph})`
            )
            .all(...orderIds) as Promise<Array<Record<string, unknown>>>,
          tx
            .prepare(
              `SELECT id, order_id, event_key, title, message, created_at
               FROM customer_notification_logs WHERE order_id IN (${ph}) ORDER BY created_at DESC`
            )
            .all(...orderIds) as Promise<Array<Record<string, unknown>>>,
        ]);

        return {
          orders: orderRows,
          allQueues: queues,
          allItems: items,
          allEtaHistory: etas,
          allDeliveries: delivs,
          allCustNotifs: custNotifs,
        };
      });

    const queuesByOrder = new Map<string, Array<Record<string, unknown>>>();
    const itemsByOrder = new Map<string, Array<Record<string, unknown>>>();
    const etaHistoryByOrder = new Map<string, Array<Record<string, unknown>>>();
    const deliveryByOrder = new Map<string, Record<string, unknown>>();
    const notificationsByOrder = new Map<string, Array<Record<string, unknown>>>();

    if (orders.length > 0) {

      for (const q of allQueues) {
        const oid = String(q.order_id);
        const list = queuesByOrder.get(oid) ?? [];
        list.push(q);
        queuesByOrder.set(oid, list);
      }
      for (const it of allItems) {
        const oid = String(it.order_id);
        const list = itemsByOrder.get(oid) ?? [];
        list.push(it);
        itemsByOrder.set(oid, list);
      }
      for (const eh of allEtaHistory) {
        const oid = String(eh.order_id);
        const list = etaHistoryByOrder.get(oid) ?? [];
        list.push(eh);
        etaHistoryByOrder.set(oid, list);
      }
      for (const del of allDeliveries) {
        const oid = String(del.order_id);
        const fullName = String(del.rider_full_name || '').trim();
        const riderFirstName = fullName ? fullName.split(/\s+/)[0] : '';
        const trackingEnabled = Number(del.tracking_enabled || 0) === 1;
        const lastLocAt = del.last_location_at ? String(del.last_location_at) : null;
        const staleMs = lastLocAt ? Date.now() - new Date(lastLocAt).getTime() : Infinity;
        const isLive = trackingEnabled && typeof del.last_latitude === 'number' && typeof del.last_longitude === 'number';
        deliveryByOrder.set(oid, {
          id: del.id,
          deliveryRef: del.delivery_ref,
          status: del.status,
          deliveryFee: Number(del.delivery_fee || 0),
          deliveryFeeBearer: del.delivery_fee_bearer,
          estimatedPickupAt: del.estimated_pickup_at,
          estimatedArrivalAt: del.estimated_arrival_at,
          trackingEnabled,
          lastLatitude: isLive ? del.last_latitude : null,
          lastLongitude: isLive ? del.last_longitude : null,
          lastLocationAt: lastLocAt,
          locationStatusMessage: !trackingEnabled
            ? ['delivered', 'completed'].includes(String(del.status))
              ? 'Delivery completed — live GPS sharing ended'
              : 'Live map starts once a rider accepts & begins pickup'
            : !isLive || staleMs > 180_000
              ? 'Location temporarily unavailable (showing last known timestamp if any)'
              : 'Live GPS active',
          pickupAddress: del.pickup_address,
          deliveryAddress: del.delivery_address,
          timestamps: {
            assignedAt: del.assigned_at,
            acceptedAt: del.accepted_at,
            arrivedPickupAt: del.arrived_pickup_at,
            pickedUpAt: del.picked_up_at,
            onTheWayAt: del.on_the_way_at,
            arrivedDestAt: del.arrived_dest_at,
            deliveredAt: del.delivered_at,
            completedAt: del.completed_at,
          },
          rider: riderFirstName
            ? {
                firstName: riderFirstName,
                photoUrl: del.rider_photo_url || '',
                vehicleType: del.rider_vehicle_type || 'motorcycle',
                vehiclePlate: del.rider_vehicle_plate || '',
              }
            : null,
        });
      }
      for (const cn of allCustNotifs) {
        const oid = String(cn.order_id);
        const list = notificationsByOrder.get(oid) ?? [];
        list.push(cn);
        notificationsByOrder.set(oid, list);
      }
    }

    const enriched = orders.map((o) => {
      const oid = String(o.id);
      const effectiveStatus =
        o.fulfillment_stage === 'out_for_delivery' && o.status === 'ready' ? 'out_for_delivery' : String(o.status);
      return {
        ...o,
        effectiveStatus,
        departmentQueues: queuesByOrder.get(oid) ?? [],
        items: itemsByOrder.get(oid) ?? [],
        etaHistory: etaHistoryByOrder.get(oid) ?? [],
        delivery: deliveryByOrder.get(oid) ?? null,
        customerNotifications: notificationsByOrder.get(oid) ?? [],
      };
    });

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

    const body = await parseBoundedJson<Record<string, any>>(req, 64 * 1024);
    const branchId = String(body.branchId || '');
    if (!branchId) {
      return NextResponse.json({ error: 'A valid branch is required to place an order.' }, { status: 400 });
    }
    const db = await getDb();
    const branch = (await db
      .prepare(
        `SELECT br.business_id
         FROM branches br
         JOIN businesses b ON b.id = br.business_id
         WHERE br.id = ? AND br.is_active = 1 AND b.status = 'active'`
      )
      .get(branchId)) as { business_id: string } | undefined;
    if (!branch) return NextResponse.json({ error: 'Branch not found or inactive' }, { status: 404 });
    const businessId = String(branch.business_id);
    if (body.businessId && String(body.businessId) !== businessId) {
      return NextResponse.json({ error: 'Business does not own the selected branch.' }, { status: 400 });
    }
    const rawChoice = String(body.paymentChoice || body.paymentMethod || 'online_paystack');
    if (rawChoice === 'flutterwave' || rawChoice === 'online_flutterwave') {
      await assertGatewayActiveOrThrow(db, 'flutterwave', {
        channel: 'customer_order_checkout',
        businessId,
        actorUserId: session.userId,
        actorName: session.fullName,
      });
    }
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

    const orderType = (body.orderType || 'dine_in') as
      | 'dine_in'
      | 'takeaway'
      | 'pickup'
      | 'delivery'
      | 'room_service'
      | 'service'
      | 'event_group';

    const tenantGate = await withTenantTransaction(businessId, async (tx) => {
      await assertSubscriptionAccess(tx, businessId);
      const businessRow = (await tx
        .prepare(
          `SELECT b.name, b.currency, b.tax_rate, b.service_charge_rate, b.allow_cash_on_delivery, bp.email AS business_email
           FROM businesses b
           LEFT JOIN business_profiles bp ON bp.business_id = b.id
           WHERE b.id = ? AND b.status = 'active'`
        )
        .get(businessId)) as
        | {
            name: string;
            currency: string;
            tax_rate: number;
            service_charge_rate: number;
            allow_cash_on_delivery: number;
            business_email?: string;
          }
        | undefined;
      if (!businessRow) {
        return { error: 'Business not found', status: 404 as const };
      }

      if (paymentChoice === 'pay_on_delivery') {
        if (orderType !== 'delivery') {
          return { error: 'Pay on delivery is only valid for delivery orders.', status: 400 as const };
        }
        if (Number(businessRow.allow_cash_on_delivery ?? 1) !== 1) {
          return { error: 'Cash / pay on delivery is disabled by this business.', status: 400 as const };
        }
      } else {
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

        if (!(await isBusinessPaymentMethodEnabled(tx, businessId, methodCheckKey))) {
          return {
            error: `Payment method "${paymentChoice}" is not enabled for this business.`,
            code: 'PAYMENT_METHOD_DISABLED',
            status: 400 as const,
          };
        }
      }
      return { businessRow };
    });

    if ('error' in tenantGate) {
      return NextResponse.json(
        tenantGate.code ? { error: tenantGate.error, code: tenantGate.code } : { error: tenantGate.error },
        { status: tenantGate.status }
      );
    }
    const biz = tenantGate.businessRow;

    const cust = (await withCustomerTransaction(session.userId, session.customerId, (tx) =>
      tx
        .prepare(`SELECT full_name, phone FROM customers WHERE id = ?`)
        .get(session.customerId)
    )) as { full_name: string; phone: string } | undefined;

    const result = await withTenantTransaction(businessId, (tx) =>
      createAndRouteOrder(tx, {
        businessId,
        branchId,
        customerId: session.customerId,
        customerUserId: session.userId,
        customerName: String(body.customerName || cust?.full_name || session.fullName),
        customerPhone: String(body.customerPhone || cust?.phone || ''),
        orderType,
        tableId: body.tableId || null,
        roomId: body.roomId || null,
        tableOrRoomLabel: String(body.tableOrRoomLabel || ''),
        deliveryAddress: String(body.deliveryAddress || ''),
        deliveryInstructions: String(body.deliveryInstructions || ''),
        deliveryZoneId: body.deliveryZoneId || null,
        customerLat: typeof body.customerLat === 'number' ? body.customerLat : null,
        customerLng: typeof body.customerLng === 'number' ? body.customerLng : null,
        paymentChoice,
        gatewayRef,
        gatewayProvider: isOnlineGateway ? gatewayProvider : '',
        verifyRoomAccessForCustomer: orderType === 'room_service' || paymentChoice === 'charge_to_room',
        specialInstructions: String(body.specialInstructions || ''),
        items: body.items || [],
        payments: [],
        createdByUserId: session.userId,
        createdByName: String(body.customerName || session.fullName),
        isCustomerSelfOrder: true,
        clientTxId: body.clientTxId || null,
      })
    );

    const appBase = (process.env.NEXT_PUBLIC_APP_URL || '').trim().replace(/\/$/, '') || req.nextUrl.origin;
    const effectiveRef = gatewayRef || generateRef('GW');
    const paymentGateway = await initializePaymentWithProvider(db, {
      businessId,
      provider: gatewayProvider,
      amount: result.totalAmount,
      currency: biz.currency || 'NGN',
      customerEmail: session.email,
      reference: effectiveRef,
      scope: 'business_customer',
      metadata: {
        scope: 'business_customer',
        businessId,
        orderId: result.orderId,
        folioId: result.folioId,
      },
      callbackUrl: `${appBase}/customer?tab=orders&gatewayRef=${encodeURIComponent(effectiveRef)}&orderId=${encodeURIComponent(result.orderId)}`,
      requestedMode: body.requestedMode === 'live' ? 'live' : undefined,
    });

    if (
      isOnlineGateway &&
      !('deduplicated' in result && result.deduplicated) &&
      paymentGateway.reference &&
      paymentGateway.reference !== gatewayRef
    ) {
      await withTenantTransaction(businessId, (tx) =>
        tx
          .prepare(`UPDATE orders SET gateway_ref = ? WHERE id = ? AND business_id = ? AND payment_status != 'paid'`)
          .run(paymentGateway.reference, result.orderId, businessId)
      );
    }

    await sendOrderConfirmationEmail({
      to: session.email,
      customerName: String(body.customerName || cust?.full_name || session.fullName),
      businessName: biz.name || 'HOSPITALITY OS Partner',
      businessEmail: biz.business_email || undefined,
      orderRef: result.orderRef,
      orderType,
      totalAmount: result.totalAmount,
      currency: biz.currency || 'NGN',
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
