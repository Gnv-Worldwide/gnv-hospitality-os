import type { DbClient } from '@/lib/db/client';
import { newId, nowIso, withTenantTransaction } from '@/lib/db/client';
import { withPlatformReadOrWrite } from '@/lib/auth/pg-auth-rpc';
import { sendTransactionalEmail } from '@/lib/email/mailer';
import { escapeHtml, renderBrandedPlatformEmail } from '@/lib/email/templates';
import { getBrandContactConfig } from '@/lib/config/brand-contact';
import { emitBusinessEvent } from '@/lib/events/bus';
import { DomainError, roundMoney, safeJsonParse } from '@/lib/utils/format';
import { createNotification, notifyManagement, recordAuditLog } from './audit';
import { recalculateFolioTotals } from './folios';
import { getOrCreateOpenShift } from './shifts';
import { assignRiderToDelivery } from './delivery';

export type DepartmentOrderAction = 'accept' | 'reject' | 'request_more_time';

export async function getStaffNotificationPreferences(db: DbClient, userId: string) {
  const row = (await db
    .prepare(`SELECT * FROM staff_notification_preferences WHERE user_id = ?`)
    .get(userId)) as Record<string, unknown> | undefined;
  if (!row) {
    return {
      userId,
      inAppEnabled: true,
      soundEnabled: true,
      pushEnabled: false,
      emailEnabled: true,
      mutedCategories: [] as string[],
    };
  }
  return {
    userId,
    inAppEnabled: Number(row.in_app_enabled) === 1,
    soundEnabled: Number(row.sound_enabled) === 1,
    pushEnabled: Number(row.push_enabled) === 1,
    emailEnabled: Number(row.email_enabled) === 1,
    mutedCategories: safeJsonParse<string[]>(row.muted_categories_json, []),
  };
}

export async function upsertStaffNotificationPreferences(
  db: DbClient,
  params: {
    userId: string;
    businessId?: string | null;
    inAppEnabled?: boolean;
    soundEnabled?: boolean;
    pushEnabled?: boolean;
    emailEnabled?: boolean;
    mutedCategories?: string[];
  }
) {
  const current = await getStaffNotificationPreferences(db, params.userId);
  const next = {
    inAppEnabled: params.inAppEnabled ?? current.inAppEnabled,
    soundEnabled: params.soundEnabled ?? current.soundEnabled,
    pushEnabled: params.pushEnabled ?? current.pushEnabled,
    emailEnabled: params.emailEnabled ?? current.emailEnabled,
    mutedCategories: params.mutedCategories ?? current.mutedCategories,
  };
  const now = nowIso();

  await db
    .prepare(
      `INSERT INTO staff_notification_preferences (
         id, user_id, business_id, in_app_enabled, sound_enabled, push_enabled,
         email_enabled, muted_categories_json, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET
         business_id = COALESCE(EXCLUDED.business_id, staff_notification_preferences.business_id),
         in_app_enabled = EXCLUDED.in_app_enabled,
         sound_enabled = EXCLUDED.sound_enabled,
         push_enabled = EXCLUDED.push_enabled,
         email_enabled = EXCLUDED.email_enabled,
         muted_categories_json = EXCLUDED.muted_categories_json,
         updated_at = EXCLUDED.updated_at`
    )
    .run(
      newId('snpref'),
      params.userId,
      params.businessId || null,
      next.inAppEnabled ? 1 : 0,
      next.soundEnabled ? 1 : 0,
      next.pushEnabled ? 1 : 0,
      next.emailEnabled ? 1 : 0,
      JSON.stringify(next.mutedCategories),
      now
    );

  return next;
}

export async function notifyCustomerOrderEvent(
  db: DbClient,
  params: {
    businessId: string;
    orderId: string;
    deliveryId?: string | null;
    customerUserId?: string | null;
    customerEmail?: string | null;
    eventKey: string;
    dedupeKey: string;
    title: string;
    message: string;
    linkUrl?: string;
    sendEmail?: boolean;
  }
) {
  const existing = (await db
    .prepare(`SELECT id FROM customer_notification_logs WHERE dedupe_key = ?`)
    .get(params.dedupeKey)) as { id: string } | undefined;
  if (existing) return { skippedDuplicate: true };

  const now = nowIso();
  const logId = newId('cnotif');

  await db
    .prepare(
      `INSERT INTO customer_notification_logs (
         id, business_id, order_id, delivery_id, recipient_user_id, channel,
         event_key, title, message, delivery_status, dedupe_key, created_at, sent_at
       ) VALUES (?, ?, ?, ?, ?, 'in_app', ?, ?, ?, 'sent', ?, ?, ?)`
    )
    .run(
      logId,
      params.businessId,
      params.orderId,
      params.deliveryId || null,
      params.customerUserId || null,
      params.eventKey,
      params.title,
      params.message,
      params.dedupeKey,
      now,
      now
    );

  if (params.customerUserId) {
    await createNotification(db, {
      businessId: params.businessId,
      recipientUserId: params.customerUserId,
      recipientRole: 'customer',
      category: 'order_status',
      title: params.title,
      message: params.message,
      linkUrl: params.linkUrl || '/customer?tab=orders',
    });
  }

  if (params.sendEmail && params.customerEmail && params.customerEmail.includes('@')) {
    const emailDedupe = `${params.dedupeKey}:email`;
    const emailLogId = newId('cnotif');
    try {
      const brand = getBrandContactConfig();
      const rendered = renderBrandedPlatformEmail({
        category: 'general',
        subject: params.title,
        heading: params.title,
        bodyHtml: `<p>${escapeHtml(params.message)}</p>`,
        ctaLabel: 'Track Order Status',
        ctaUrl: `${brand.websiteUrl}${params.linkUrl || '/customer?tab=orders'}`,
        tokens: {},
        footerText: `${brand.parentCompany} • ${brand.brandName} • ${brand.websiteUrl} • ${brand.phone}`,
        supportEmail: brand.supportEmail,
      });
      const res = await sendTransactionalEmail({
        to: params.customerEmail,
        replyTo: brand.supportEmail,
        subject: rendered.subject,
        text: rendered.text,
        html: rendered.html,
        auditContext: {
          db,
          businessId: params.businessId,
          category: 'general',
          actorName: 'Order Workflow Update',
        },
      });
      await db
        .prepare(
          `INSERT INTO customer_notification_logs (
             id, business_id, order_id, delivery_id, recipient_user_id, channel,
             event_key, title, message, delivery_status, dedupe_key, created_at, sent_at
           ) VALUES (?, ?, ?, ?, ?, 'email', ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (dedupe_key) DO NOTHING`
        )
        .run(
          emailLogId,
          params.businessId,
          params.orderId,
          params.deliveryId || null,
          params.customerUserId || null,
          params.eventKey,
          params.title,
          params.message,
          res.delivered ? 'sent' : res.deliveryState,
          emailDedupe,
          now,
          now
        );
    } catch (err) {
      await db
        .prepare(
          `INSERT INTO customer_notification_logs (
             id, business_id, order_id, delivery_id, recipient_user_id, channel,
             event_key, title, message, delivery_status, dedupe_key, last_error, created_at
           ) VALUES (?, ?, ?, ?, ?, 'email', ?, ?, ?, 'failed', ?, ?, ?)
           ON CONFLICT (dedupe_key) DO NOTHING`
        )
        .run(
          emailLogId,
          params.businessId,
          params.orderId,
          params.deliveryId || null,
          params.customerUserId || null,
          params.eventKey,
          params.title,
          params.message,
          emailDedupe,
          err instanceof Error ? err.message : 'Email send failed',
          now
        );
    }
  }

  return { skippedDuplicate: false, logId };
}

export async function recomputeOrderAggregatedEtaAndStatus(
  db: DbClient,
  orderId: string,
  extraTravelMinutes = 25
) {
  const deptOrders = (await db
    .prepare(
      `SELECT id, status, estimated_prep_minutes, estimated_ready_at, rejection_reason
       FROM department_orders WHERE order_id = ?`
    )
    .all(orderId)) as Array<{
    id: string;
    status: string;
    estimated_prep_minutes: number | null;
    estimated_ready_at: string | null;
    rejection_reason: string;
  }>;

  if (deptOrders.length === 0) return null;

  const order = (await db
    .prepare(`SELECT id, order_type, status, delivery_zone_id FROM orders WHERE id = ?`)
    .get(orderId)) as
    | { id: string; order_type: string; status: string; delivery_zone_id: string | null }
    | undefined;
  if (!order) return null;

  const allRejected = deptOrders.every((d) => d.status === 'rejected');
  const allReady =
    deptOrders.every((d) => ['ready', 'out_for_delivery', 'served', 'completed', 'rejected'].includes(d.status)) &&
    deptOrders.some((d) => d.status !== 'rejected');
  const allCompleted =
    deptOrders.every((d) => ['completed', 'served', 'rejected', 'cancelled'].includes(d.status)) &&
    deptOrders.some((d) => ['completed', 'served'].includes(d.status));
  const anyPreparing = deptOrders.some((d) => d.status === 'preparing');
  const anyAccepted = deptOrders.some((d) => ['accepted', 'preparing', 'ready'].includes(d.status));

  let nextMasterStatus = order.status;
  if (allRejected) nextMasterStatus = 'rejected';
  else if (allCompleted && order.order_type !== 'delivery') nextMasterStatus = 'completed';
  else if (allReady) nextMasterStatus = 'ready';
  else if (anyPreparing) nextMasterStatus = 'preparing';
  else if (anyAccepted && order.status === 'received') nextMasterStatus = 'accepted';

  const maxPrep = deptOrders.reduce((acc, d) => {
    const mins = Number(d.estimated_prep_minutes || 0);
    return mins > acc ? mins : acc;
  }, 0);

  let latestReadyIso: string | null = null;
  for (const d of deptOrders) {
    if (d.status !== 'rejected' && d.estimated_ready_at) {
      if (!latestReadyIso || new Date(d.estimated_ready_at).getTime() > new Date(latestReadyIso).getTime()) {
        latestReadyIso = d.estimated_ready_at;
      }
    }
  }

  let estDeliveryIso: string | null = null;
  if (order.order_type === 'delivery' && latestReadyIso) {
    let travelMins = extraTravelMinutes;
    if (order.delivery_zone_id) {
      const z = (await db
        .prepare(`SELECT estimated_delivery_minutes FROM delivery_zones WHERE id = ?`)
        .get(order.delivery_zone_id)) as { estimated_delivery_minutes: number } | undefined;
      if (z?.estimated_delivery_minutes) {
        travelMins = Math.max(10, Number(z.estimated_delivery_minutes) - maxPrep);
        if (travelMins < 10) travelMins = 15;
      }
    }
    estDeliveryIso = new Date(new Date(latestReadyIso).getTime() + travelMins * 60_000).toISOString();
  }

  const now = nowIso();
  await db
    .prepare(
      `UPDATE orders
       SET status = ?,
           estimated_prep_minutes = COALESCE(?, estimated_prep_minutes),
           estimated_ready_at = COALESCE(?, estimated_ready_at),
           estimated_delivery_at = COALESCE(?, estimated_delivery_at),
           rejection_reason = CASE WHEN ? = 'rejected' THEN ? ELSE rejection_reason END,
           updated_at = ?
       WHERE id = ?`
    )
    .run(
      nextMasterStatus,
      maxPrep > 0 ? maxPrep : null,
      latestReadyIso,
      estDeliveryIso,
      nextMasterStatus,
      allRejected ? deptOrders.map((d) => d.rejection_reason).filter(Boolean).join('; ') : '',
      now,
      orderId
    );

  if (order.order_type === 'delivery') {
    await db
      .prepare(
        `UPDATE deliveries
         SET estimated_pickup_at = COALESCE(?, estimated_pickup_at),
             estimated_arrival_at = COALESCE(?, estimated_arrival_at),
             status = CASE WHEN ? = 'rejected' THEN 'cancelled' WHEN ? = 'ready' AND status = 'awaiting_prep' THEN 'awaiting_rider' ELSE status END,
             tracking_enabled = CASE WHEN ? = 'rejected' THEN 0 ELSE tracking_enabled END,
             updated_at = ?
         WHERE order_id = ?`
      )
      .run(latestReadyIso, estDeliveryIso, nextMasterStatus, nextMasterStatus, nextMasterStatus, now, orderId);
  }

  return { nextMasterStatus, maxPrep, latestReadyIso, estDeliveryIso };
}

export async function respondToDepartmentOrder(
  db: DbClient,
  params: {
    departmentOrderId: string;
    businessId: string;
    action: DepartmentOrderAction;
    estimatedPrepMinutes?: number;
    reason?: string;
    actorUserId: string;
    actorName: string;
  }
) {
  const deptOrder = (await db
    .prepare(
      `SELECT dq.*, d.name AS department_name
       FROM department_orders dq
       JOIN departments d ON d.id = dq.department_id
       WHERE dq.id = ? AND dq.business_id = ?`
    )
    .get(params.departmentOrderId, params.businessId)) as
    | {
        id: string;
        order_id: string;
        business_id: string;
        branch_id: string;
        department_id: string;
        department_name: string;
        status: string;
        subtotal: number;
        estimated_prep_minutes: number | null;
        estimated_ready_at: string | null;
      }
    | undefined;
  if (!deptOrder) throw new DomainError('Department order not found for this business.', 404);

  const masterOrder = (await db
    .prepare(
      `SELECT o.id, o.order_ref, o.order_type, o.folio_id, o.customer_id, o.customer_name,
              o.payment_status, c.user_id AS customer_user_id, c.email AS customer_email
       FROM orders o
       LEFT JOIN customers c ON c.id = o.customer_id
       WHERE o.id = ?`
    )
    .get(deptOrder.order_id)) as
    | {
        id: string;
        order_ref: string;
        order_type: string;
        folio_id: string | null;
        customer_id: string | null;
        customer_name: string;
        payment_status: string;
        customer_user_id: string | null;
        customer_email: string | null;
      }
    | undefined;
  if (!masterOrder) throw new DomainError('Parent order not found.', 404);

  const now = new Date();
  const nowStr = now.toISOString();

  if (params.action === 'accept') {
    if (!['received', 'accepted'].includes(deptOrder.status)) {
      throw new DomainError(`Cannot accept an order in status '${deptOrder.status}'.`, 400);
    }
    const mins = Math.round(Number(params.estimatedPrepMinutes || 0));
    if (!Number.isFinite(mins) || mins < 1 || mins > 360) {
      throw new DomainError('Please enter a valid estimated preparation time between 1 and 360 minutes.', 400);
    }
    const readyAtIso = new Date(now.getTime() + mins * 60_000).toISOString();

    await withTenantTransaction(params.businessId, async (tx) => {
      await tx
        .prepare(
          `UPDATE department_orders
           SET status = 'accepted',
               estimated_prep_minutes = ?,
               estimated_ready_at = ?,
               accepted_by_user_id = ?,
               accepted_by_name = ?,
               accepted_at = COALESCE(accepted_at, ?),
               handled_by_user_id = ?,
               updated_at = ?
           WHERE id = ? AND business_id = ?`
        )
        .run(
          mins,
          readyAtIso,
          params.actorUserId,
          params.actorName,
          nowStr,
          params.actorUserId,
          nowStr,
          deptOrder.id,
          params.businessId
        );
      await tx
        .prepare(`UPDATE order_items SET status = 'accepted' WHERE department_order_id = ?`)
        .run(deptOrder.id);
      await tx
        .prepare(
          `INSERT INTO order_eta_history (
             id, business_id, order_id, department_order_id, previous_minutes, new_minutes,
             estimated_ready_at, reason, changed_by_user_id, changed_by_name, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          newId('oeta'),
          params.businessId,
          deptOrder.order_id,
          deptOrder.id,
          deptOrder.estimated_prep_minutes ?? null,
          mins,
          readyAtIso,
          params.reason?.trim() || 'Order accepted by department',
          params.actorUserId,
          params.actorName,
          nowStr
        );
    });

    const agg = await recomputeOrderAggregatedEtaAndStatus(db, deptOrder.order_id);

    await recordAuditLog(db, {
      businessId: params.businessId,
      branchId: deptOrder.branch_id,
      departmentId: deptOrder.department_id,
      actorUserId: params.actorUserId,
      actorName: params.actorName,
      action: 'department_order_accepted',
      entityType: 'department_order',
      entityId: deptOrder.id,
      previousValue: { status: deptOrder.status },
      newValue: { status: 'accepted', estimatedPrepMinutes: mins, estimatedReadyAt: readyAtIso },
    });

    await notifyCustomerOrderEvent(db, {
      businessId: params.businessId,
      orderId: deptOrder.order_id,
      customerUserId: masterOrder.customer_user_id,
      customerEmail: masterOrder.customer_email,
      eventKey: 'order_accepted',
      dedupeKey: `cust_evt:${deptOrder.id}:accepted:${mins}`,
      title: `Order ${masterOrder.order_ref} Accepted by ${deptOrder.department_name}`,
      message: `${deptOrder.department_name} confirmed your order. Estimated ready time: ~${mins} minutes.`,
    });

    emitBusinessEvent({
      type: 'order_status',
      businessId: params.businessId,
      branchId: deptOrder.branch_id,
      departmentId: deptOrder.department_id,
      departmentName: deptOrder.department_name,
      customerId: masterOrder.customer_id || undefined,
      reference: masterOrder.order_ref,
      summary: `${deptOrder.department_name} accepted ${masterOrder.order_ref} (${mins}m ETA)`,
      timestamp: nowStr,
    });

    return {
      status: 'accepted',
      estimatedPrepMinutes: mins,
      estimatedReadyAt: readyAtIso,
      orderEstimatedDeliveryAt: agg?.estDeliveryIso || null,
    };
  }

  if (params.action === 'request_more_time') {
    if (['completed', 'served', 'cancelled', 'rejected'].includes(deptOrder.status)) {
      throw new DomainError(`Cannot adjust preparation time when order is ${deptOrder.status}.`, 400);
    }
    const mins = Math.round(Number(params.estimatedPrepMinutes || 0));
    if (!Number.isFinite(mins) || mins < 1 || mins > 480) {
      throw new DomainError('Please enter a valid updated preparation time in minutes.', 400);
    }
    if (!(params.reason || '').trim()) {
      throw new DomainError('A reason is required when requesting additional preparation time.', 400);
    }
    const readyAtIso = new Date(now.getTime() + mins * 60_000).toISOString();

    await withTenantTransaction(params.businessId, async (tx) => {
      await tx
        .prepare(
          `UPDATE department_orders
           SET estimated_prep_minutes = ?,
               estimated_ready_at = ?,
               updated_at = ?
           WHERE id = ? AND business_id = ?`
        )
        .run(mins, readyAtIso, nowStr, deptOrder.id, params.businessId);
      await tx
        .prepare(
          `INSERT INTO order_eta_history (
             id, business_id, order_id, department_order_id, previous_minutes, new_minutes,
             estimated_ready_at, reason, changed_by_user_id, changed_by_name, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          newId('oeta'),
          params.businessId,
          deptOrder.order_id,
          deptOrder.id,
          deptOrder.estimated_prep_minutes ?? null,
          mins,
          readyAtIso,
          params.reason!.trim(),
          params.actorUserId,
          params.actorName,
          nowStr
        );
    });

    const agg = await recomputeOrderAggregatedEtaAndStatus(db, deptOrder.order_id);

    await recordAuditLog(db, {
      businessId: params.businessId,
      branchId: deptOrder.branch_id,
      departmentId: deptOrder.department_id,
      actorUserId: params.actorUserId,
      actorName: params.actorName,
      action: 'department_order_eta_extended',
      entityType: 'department_order',
      entityId: deptOrder.id,
      previousValue: { estimatedPrepMinutes: deptOrder.estimated_prep_minutes },
      newValue: { estimatedPrepMinutes: mins, reason: params.reason!.trim() },
    });

    await notifyCustomerOrderEvent(db, {
      businessId: params.businessId,
      orderId: deptOrder.order_id,
      customerUserId: masterOrder.customer_user_id,
      customerEmail: masterOrder.customer_email,
      eventKey: 'eta_updated',
      dedupeKey: `cust_evt:${deptOrder.id}:eta:${mins}:${nowStr.slice(0, 16)}`,
      title: `Updated Preparation Time for ${masterOrder.order_ref}`,
      message: `${deptOrder.department_name} updated estimated prep time to ${mins} minutes (${params.reason!.trim()}).`,
    });

    emitBusinessEvent({
      type: 'order_status',
      businessId: params.businessId,
      branchId: deptOrder.branch_id,
      departmentId: deptOrder.department_id,
      departmentName: deptOrder.department_name,
      customerId: masterOrder.customer_id || undefined,
      reference: masterOrder.order_ref,
      summary: `${deptOrder.department_name} updated ${masterOrder.order_ref} ETA to ${mins}m`,
      timestamp: nowStr,
    });

    return {
      status: deptOrder.status,
      estimatedPrepMinutes: mins,
      estimatedReadyAt: readyAtIso,
      orderEstimatedDeliveryAt: agg?.estDeliveryIso || null,
    };
  }

  // REJECT
  if (!['received', 'accepted'].includes(deptOrder.status)) {
    throw new DomainError(`Cannot reject order in status '${deptOrder.status}'.`, 400);
  }
  const rejectReason = (params.reason || '').trim();
  if (!rejectReason) {
    throw new DomainError('A rejection reason is required so customer and management are informed.', 400);
  }

  const shift = await getOrCreateOpenShift(db, {
    businessId: params.businessId,
    branchId: deptOrder.branch_id,
    departmentId: deptOrder.department_id,
    openedByUserId: params.actorUserId,
  });

  await withTenantTransaction(params.businessId, async (tx) => {
    await tx
      .prepare(
        `UPDATE department_orders
         SET status = 'rejected',
             rejected_by_user_id = ?,
             rejected_by_name = ?,
             rejected_at = ?,
             rejection_reason = ?,
             handled_by_user_id = ?,
             updated_at = ?
         WHERE id = ? AND business_id = ?`
      )
      .run(
        params.actorUserId,
        params.actorName,
        nowStr,
        rejectReason,
        params.actorUserId,
        nowStr,
        deptOrder.id,
        params.businessId
      );
    await tx
      .prepare(`UPDATE order_items SET status = 'rejected' WHERE department_order_id = ?`)
      .run(deptOrder.id);

    // Reverse any inventory deducted when order was received (idempotent via client_tx_id + item inventory_deducted)
    const items = (await tx
      .prepare(
        `SELECT id, product_id, quantity, inventory_deducted
         FROM order_items WHERE department_order_id = ? AND inventory_deducted = 1`
      )
      .all(deptOrder.id)) as Array<{ id: string; product_id: string; quantity: number; inventory_deducted: number }>;

    for (const item of items) {
      const prod = (await tx
        .prepare(
          `SELECT id, product_type, current_qty, is_recipe_item, purchase_price
           FROM products WHERE id = ? AND business_id = ?`
        )
        .get(item.product_id, params.businessId)) as
        | { id: string; product_type: string; current_qty: number; is_recipe_item: number; purchase_price: number }
        | undefined;

      if (prod && prod.product_type !== 'service' && Number(prod.is_recipe_item) === 0) {
        const clientTxId = `reject:${deptOrder.id}:${item.product_id}`;
        const alreadyRestored = (await tx
          .prepare(`SELECT id FROM stock_movements WHERE client_tx_id = ?`)
          .get(clientTxId)) as { id: string } | undefined;
        if (!alreadyRestored) {
          const before = Number(prod.current_qty || 0);
          const after = roundMoney(before + Number(item.quantity || 0));
          await tx
            .prepare(`UPDATE products SET current_qty = ?, updated_at = ? WHERE id = ? AND business_id = ?`)
            .run(after, nowStr, prod.id, params.businessId);
          await tx
            .prepare(
              `INSERT INTO stock_movements (
                 id, business_id, branch_id, department_id, product_id, shift_id, movement_type,
                 quantity_delta, previous_qty, new_qty, unit_cost, reference_type, reference_id,
                 reason, performed_by_user_id, client_tx_id, created_at
               ) VALUES (?, ?, ?, ?, ?, ?, 'returned', ?, ?, ?, ?, 'department_order', ?, ?, ?, ?, ?)`
            )
            .run(
              newId('stk'),
              params.businessId,
              deptOrder.branch_id,
              deptOrder.department_id,
              prod.id,
              shift.id,
              roundMoney(Number(item.quantity || 0)),
              before,
              after,
              Number(prod.purchase_price || 0),
              deptOrder.id,
              `Department order rejected: ${rejectReason}`,
              params.actorUserId,
              clientTxId,
              nowStr
            );
        }
      }
      await tx.prepare(`UPDATE order_items SET inventory_deducted = 0 WHERE id = ?`).run(item.id);
    }

    // Reverse unpaid folio charge so rejected order portion is never billed
    if (masterOrder.folio_id) {
      await tx
        .prepare(
          `UPDATE folio_charges
           SET payment_status = 'reversed',
               notes = COALESCE(notes, '') || ?,
               updated_at = ?
           WHERE folio_id = ? AND source_type = 'order' AND source_id = ? AND department_id = ? AND payment_status = 'unpaid'`
        )
        .run(` [Rejected: ${rejectReason}]`, nowStr, masterOrder.folio_id, deptOrder.order_id, deptOrder.department_id);
    }
  });

  if (masterOrder.folio_id) {
    await recalculateFolioTotals(db, masterOrder.folio_id);
  }

  const agg = await recomputeOrderAggregatedEtaAndStatus(db, deptOrder.order_id);

  await recordAuditLog(db, {
    businessId: params.businessId,
    branchId: deptOrder.branch_id,
    departmentId: deptOrder.department_id,
    actorUserId: params.actorUserId,
    actorName: params.actorName,
    action: 'department_order_rejected',
    entityType: 'department_order',
    entityId: deptOrder.id,
    previousValue: { status: deptOrder.status },
    newValue: { status: 'rejected', rejectionReason: rejectReason, masterStatus: agg?.nextMasterStatus },
  });

  await notifyManagement(db, params.businessId, {
    category: 'order_status',
    title: `${deptOrder.department_name} Rejected ${masterOrder.order_ref}`,
    message: `Rejected by ${params.actorName}. Reason: ${rejectReason}`,
    linkUrl: '/manager',
  });

  await notifyCustomerOrderEvent(db, {
    businessId: params.businessId,
    orderId: deptOrder.order_id,
    customerUserId: masterOrder.customer_user_id,
    customerEmail: masterOrder.customer_email,
    eventKey: 'order_rejected',
    dedupeKey: `cust_evt:${deptOrder.id}:rejected`,
    title: `Update on Order ${masterOrder.order_ref}`,
    message: `${deptOrder.department_name} could not fulfill part of your order: ${rejectReason}.${
      masterOrder.payment_status === 'paid' ? ' Management has been notified for refund/adjustment.' : ''
    }`,
  });

  emitBusinessEvent({
    type: 'order_status',
    businessId: params.businessId,
    branchId: deptOrder.branch_id,
    departmentId: deptOrder.department_id,
    departmentName: deptOrder.department_name,
    customerId: masterOrder.customer_id || undefined,
    reference: masterOrder.order_ref,
    summary: `${deptOrder.department_name} rejected ${masterOrder.order_ref}: ${rejectReason}`,
    timestamp: nowStr,
  });

  return {
    status: 'rejected',
    rejectionReason: rejectReason,
    masterStatus: agg?.nextMasterStatus || 'rejected',
  };
}

export async function triggerAutoRiderDispatchWhenReady(db: DbClient, orderId: string, businessId: string) {
  const order = (await db
    .prepare(`SELECT order_type FROM orders WHERE id = ? AND business_id = ?`)
    .get(orderId, businessId)) as { order_type: string } | undefined;
  if (!order || order.order_type !== 'delivery') return null;

  const delivery = (await db
    .prepare(`SELECT id, status, rider_id, assignment_mode FROM deliveries WHERE order_id = ? AND business_id = ?`)
    .get(orderId, businessId)) as
    | { id: string; status: string; rider_id: string | null; assignment_mode: string }
    | undefined;
  if (!delivery || delivery.rider_id || delivery.status === 'cancelled') return null;
  if (delivery.assignment_mode === 'manual') return null;

  return assignRiderToDelivery(db, {
    deliveryId: delivery.id,
    businessId,
    mode: delivery.assignment_mode as 'auto_inhouse' | 'external_pool' | 'hybrid',
  });
}

export async function runDepartmentOrderEscalationSweep(db: DbClient, businessId?: string) {
  const nowStr = nowIso();
  const params: unknown[] = [nowStr];
  let sql = `SELECT dq.id, dq.business_id, dq.branch_id, dq.department_id, dep.name AS department_name, dq.order_id,
                    o.order_ref, o.customer_name
             FROM department_orders dq
             JOIN businesses b ON b.id = dq.business_id
             JOIN departments dep ON dep.id = dq.department_id
             JOIN orders o ON o.id = dq.order_id
             WHERE dq.status = 'received'
               AND b.status = 'active'
               AND dq.escalated_at IS NULL
               AND dq.response_deadline_at IS NOT NULL
               AND dq.response_deadline_at <= ?`;
  if (businessId) {
    sql += ` AND dq.business_id = ?`;
    params.push(businessId);
  }
  sql += ` LIMIT 100`;

  const overdue = (await withPlatformReadOrWrite(db, 'gnv_escalation_cron', (exec) =>
    exec.prepare(sql).all(...params)
  )) as Array<{
    id: string;
    business_id: string;
    branch_id: string;
    department_id: string;
    department_name: string;
    order_id: string;
    order_ref: string;
    customer_name: string;
  }>;

  let escalatedCount = 0;
  for (const row of overdue) {
    const escalated = await withTenantTransaction(row.business_id, async (tx) => {
      const res = await tx
        .prepare(
          `UPDATE department_orders
           SET escalated_at = ?, escalation_reason = 'Department response SLA elapsed without explicit confirmation', updated_at = ?
           WHERE id = ? AND business_id = ? AND status = 'received' AND escalated_at IS NULL`
        )
        .run(nowStr, nowStr, row.id, row.business_id);
      if (res.changes > 0) {
        await notifyManagement(tx, row.business_id, {
          category: 'escalation',
          title: `URGENT SLA Alert: ${row.department_name} unaccepted order ${row.order_ref}`,
          message: `Order ${row.order_ref} (${row.customer_name || 'Guest'}) is still waiting confirmation from ${row.department_name}. Not auto-cancelled — please follow up.`,
          linkUrl: '/manager',
        });
        await recordAuditLog(tx, {
          businessId: row.business_id,
          branchId: row.branch_id,
          departmentId: row.department_id,
          actorName: 'SLA Escalation Monitor',
          action: 'department_order_sla_escalated',
          entityType: 'department_order',
          entityId: row.id,
          newValue: { orderRef: row.order_ref, escalatedAt: nowStr },
        });
        return true;
      }
      return false;
    });

    if (escalated) {
      escalatedCount += 1;
      emitBusinessEvent({
        type: 'order_status',
        businessId: row.business_id,
        branchId: row.branch_id,
        departmentId: row.department_id,
        departmentName: row.department_name,
        reference: row.order_ref,
        summary: `SLA Escalation: ${row.department_name} has not accepted ${row.order_ref}`,
        timestamp: nowStr,
      });
    }
  }
  return escalatedCount;
}
