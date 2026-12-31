import type { DbClient } from '@/lib/db/client';
import { newId, nowIso } from '@/lib/db/client';
import { DomainError, generateRef, roundMoney, safeJsonParse } from '@/lib/utils/format';
import { createNotification, notifyManagement, recordAuditLog } from './audit';
import { recordStockMovement } from './inventory';
import { processOrderPaymentOrRefund } from './orders';
import { recalculateFolioTotals } from './folios';

export type ApprovalRequestType = 'refund' | 'price_change' | 'inventory_adjustment' | 'sale_reversal';

export async function submitApprovalRequest(
  db: DbClient,
  params: {
    businessId: string;
    branchId: string;
    departmentId?: string | null;
    requestedByUserId: string;
    requestedByName: string;
    requestType: ApprovalRequestType;
    entityType: string;
    entityId: string;
    payload: Record<string, unknown>;
    reason: string;
  }
): Promise<{ id: string }> {
  if (!params.reason.trim()) {
    throw new DomainError('A clear reason is required for management approval', 400);
  }
  if (!params.entityId || !String(params.entityId).trim()) {
    throw new DomainError('Target entityId is required for management approval', 400);
  }

  if (
    params.entityType === 'product' ||
    params.requestType === 'price_change' ||
    params.requestType === 'inventory_adjustment'
  ) {
    const product = (await db
      .prepare(`SELECT id, branch_id, department_id FROM products WHERE id = ? AND business_id = ? LIMIT 1`)
      .get(params.entityId, params.businessId)) as
      | { id: string; branch_id: string; department_id: string }
      | undefined;
    if (!product) {
      throw new DomainError('Referenced product not found for this business', 404);
    }
    if (String(product.branch_id) !== params.branchId) {
      throw new DomainError('Referenced product belongs to another branch', 403, 'FORBIDDEN_BRANCH');
    }
    if (params.departmentId && String(product.department_id) !== params.departmentId) {
      throw new DomainError('Referenced product belongs to another department', 403, 'FORBIDDEN_DEPARTMENT');
    }
  } else if (
    params.entityType === 'order' ||
    params.requestType === 'refund' ||
    params.requestType === 'sale_reversal'
  ) {
    const order = (await db
      .prepare(`SELECT id, branch_id, status, amount_paid FROM orders WHERE id = ? AND business_id = ? LIMIT 1`)
      .get(params.entityId, params.businessId)) as
      | { id: string; branch_id: string; status?: string; amount_paid?: number }
      | undefined;
    if (!order) {
      throw new DomainError('Referenced order not found for this business', 404);
    }
    if (String(order.branch_id) !== params.branchId) {
      throw new DomainError('Referenced order belongs to another branch', 403, 'FORBIDDEN_BRANCH');
    }
    if (String(order.status || '') === 'cancelled') {
      throw new DomainError('Order is already cancelled/reversed', 409);
    }
    if (params.requestType === 'refund') {
      const paid = roundMoney(Number(order.amount_paid || 0));
      const requestedRefund = roundMoney(Number(params.payload?.amount || 0));
      if (paid <= 0) {
        throw new DomainError('Referenced order has no paid amount available to refund', 400);
      }
      if (requestedRefund > paid + 0.01) {
        throw new DomainError(
          `Refund (${requestedRefund}) cannot exceed total paid on this order (${paid})`,
          400
        );
      }
    }
  }

  const id = newId('apr');
  await db
    .prepare(
      `INSERT INTO approval_requests
       (id, business_id, branch_id, department_id, requested_by_user_id, requested_by_name, request_type, entity_type, entity_id, payload_json, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      params.businessId,
      params.branchId,
      params.departmentId ?? null,
      params.requestedByUserId,
      params.requestedByName,
      params.requestType,
      params.entityType,
      params.entityId,
      JSON.stringify(params.payload || {}),
      params.reason.trim()
    );

  await notifyManagement(db, params.businessId, {
    category: 'approval_request',
    title: `Approval Needed: ${params.requestType.replace(/_/g, ' ').toUpperCase()}`,
    message: `${params.requestedByName} requested ${params.requestType.replace(/_/g, ' ')} — Reason: ${params.reason.trim()}`,
    linkUrl: '/manager?tab=approvals',
  });

  await recordAuditLog(db, {
    businessId: params.businessId,
    branchId: params.branchId,
    departmentId: params.departmentId ?? null,
    actorUserId: params.requestedByUserId,
    actorName: params.requestedByName,
    action: 'approval_requested',
    entityType: params.entityType,
    entityId: params.entityId,
    newValue: { requestId: id, requestType: params.requestType, payload: params.payload, reason: params.reason },
  });

  return { id };
}

export async function reviewApprovalRequest(
  db: DbClient,
  params: {
    businessId: string;
    requestId: string;
    decision: 'approved' | 'rejected';
    reviewedByUserId: string;
    reviewedByName: string;
    reviewNotes?: string;
  }
): Promise<{ status: 'approved' | 'rejected'; executionResult?: unknown }> {
  const reqRow = (await db
    .prepare(`SELECT * FROM approval_requests WHERE id = ? AND business_id = ?`)
    .get(params.requestId, params.businessId)) as Record<string, unknown> | undefined;

  if (!reqRow) {
    throw new DomainError('Approval request not found', 404);
  }
  if (reqRow.status !== 'pending') {
    throw new DomainError(`Approval request already ${reqRow.status}`, 409);
  }

  const payload = safeJsonParse<Record<string, unknown>>(reqRow.payload_json, {});
  const requestType = String(reqRow.request_type) as ApprovalRequestType;
  let executionResult: unknown = null;

  if (params.decision === 'approved') {
    const reqBranchId = reqRow.branch_id ? String(reqRow.branch_id) : '';
    if (requestType === 'refund') {
      const orderCheck = (await db
        .prepare(`SELECT id, branch_id FROM orders WHERE id = ? AND business_id = ? LIMIT 1`)
        .get(String(reqRow.entity_id), params.businessId)) as { id: string; branch_id: string } | undefined;
      if (!orderCheck) throw new DomainError('Order not found', 404);
      if (reqBranchId && String(orderCheck.branch_id) !== reqBranchId) {
        throw new DomainError('Referenced order belongs to another branch', 403, 'FORBIDDEN_BRANCH');
      }
      executionResult = await processOrderPaymentOrRefund(db, {
        businessId: params.businessId,
        orderId: String(reqRow.entity_id),
        departmentId: String(reqRow.department_id || payload.departmentId || ''),
        paymentMethod: (payload.paymentMethod as 'cash' | 'pos_card' | 'bank_transfer') || 'cash',
        paymentType: 'refund',
        amount: Number(payload.amount || 0),
        actorUserId: params.reviewedByUserId,
        actorName: `${params.reviewedByName} (Approved for ${reqRow.requested_by_name})`,
        notes: `Approved refund request ${params.requestId}: ${reqRow.reason}`,
      });
    } else if (requestType === 'price_change') {
      const product = (await db
        .prepare(`SELECT * FROM products WHERE id = ? AND business_id = ?`)
        .get(String(reqRow.entity_id), params.businessId)) as Record<string, unknown> | undefined;
      if (!product) throw new DomainError('Product not found', 404);
      if (reqBranchId && String(product.branch_id || '') !== reqBranchId) {
        throw new DomainError('Referenced product belongs to another branch', 403, 'FORBIDDEN_BRANCH');
      }
      const newSellingPrice = roundMoney(Number(payload.newSellingPrice ?? product.selling_price));
      await db
        .prepare(`UPDATE products SET selling_price = ?, updated_at = datetime('now') WHERE id = ?`)
        .run(newSellingPrice, String(reqRow.entity_id));
      executionResult = { previousPrice: product.selling_price, newSellingPrice };
    } else if (requestType === 'inventory_adjustment') {
      const product = (await db
        .prepare(`SELECT * FROM products WHERE id = ? AND business_id = ?`)
        .get(String(reqRow.entity_id), params.businessId)) as Record<string, unknown> | undefined;
      if (!product) throw new DomainError('Product not found', 404);
      if (reqBranchId && String(product.branch_id || '') !== reqBranchId) {
        throw new DomainError('Referenced product belongs to another branch', 403, 'FORBIDDEN_BRANCH');
      }
      executionResult = await recordStockMovement(db, {
        businessId: params.businessId,
        branchId: String(product.branch_id),
        departmentId: String(product.department_id),
        productId: String(product.id),
        movementType: 'adjusted',
        quantityDelta: Number(payload.quantityDelta || 0),
        reason: `Approved adjustment (${params.requestId}): ${reqRow.reason}`,
        performedByUserId: String(reqRow.requested_by_user_id),
        performedByName: String(reqRow.requested_by_name),
        approvedByUserId: params.reviewedByUserId,
      });
    } else if (requestType === 'sale_reversal') {
      const order = (await db
        .prepare(`SELECT * FROM orders WHERE id = ? AND business_id = ?`)
        .get(String(reqRow.entity_id), params.businessId)) as Record<string, unknown> | undefined;
      if (!order) throw new DomainError('Order not found', 404);
      if (reqBranchId && String(order.branch_id || '') !== reqBranchId) {
        throw new DomainError('Referenced order belongs to another branch', 403, 'FORBIDDEN_BRANCH');
      }
      if (order.status === 'cancelled') throw new DomainError('Order is already cancelled/reversed', 409);

      await db
        .prepare(`UPDATE orders SET status = 'cancelled', updated_at = datetime('now') WHERE id = ?`)
        .run(String(order.id));
      await db
        .prepare(`UPDATE department_orders SET status = 'cancelled', updated_at = datetime('now') WHERE order_id = ?`)
        .run(String(order.id));
      if (Number(order.amount_paid) > 0) {
        await db
          .prepare(
            `INSERT INTO payments
             (id, payment_ref, business_id, branch_id, department_id, order_id, folio_id, payment_method, payment_type, amount, status, notes, recorded_by_user_id, recorded_by_name)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'cash', 'reversal', ?, 'completed', ?, ?, ?)`
          )
          .run(
            newId('pay'),
            generateRef('REV'),
            params.businessId,
            String(order.branch_id),
            reqRow.department_id ? String(reqRow.department_id) : null,
            String(order.id),
            order.folio_id ? String(order.folio_id) : null,
            roundMoney(Number(order.amount_paid)),
            `Authorized sale reversal (${params.requestId}): ${reqRow.reason}`,
            params.reviewedByUserId,
            params.reviewedByName
          );
        await db
          .prepare(`UPDATE orders SET amount_paid = 0, payment_status = 'refunded' WHERE id = ?`)
          .run(String(order.id));
      }
      if (order.folio_id) {
        await db
          .prepare(
            `UPDATE folio_charges SET payment_status = 'reversed', updated_at = datetime('now')
             WHERE folio_id = ? AND source_type = 'order' AND source_id = ?`
          )
          .run(String(order.folio_id), String(order.id));
        await recalculateFolioTotals(db, String(order.folio_id));
      }
      executionResult = { reversedOrderRef: order.order_ref };
    }
  }

  await db
    .prepare(
      `UPDATE approval_requests
       SET status = ?, reviewed_by_user_id = ?, reviewed_by_name = ?, review_notes = ?, reviewed_at = ?
       WHERE id = ?`
    )
    .run(
      params.decision,
      params.reviewedByUserId,
      params.reviewedByName,
      params.reviewNotes ?? '',
      nowIso(),
      params.requestId
    );

  await createNotification(db, {
    businessId: params.businessId,
    recipientUserId: String(reqRow.requested_by_user_id),
    category: 'approval_decision',
    title: `Approval ${params.decision.toUpperCase()}`,
    message: `Your ${requestType.replace(/_/g, ' ')} request was ${params.decision} by ${params.reviewedByName}.`,
    linkUrl: '/staff',
  });

  await recordAuditLog(db, {
    businessId: params.businessId,
    branchId: String(reqRow.branch_id),
    departmentId: reqRow.department_id ? String(reqRow.department_id) : null,
    actorUserId: params.reviewedByUserId,
    actorName: params.reviewedByName,
    action: `approval_${params.decision}`,
    entityType: String(reqRow.entity_type),
    entityId: String(reqRow.entity_id),
    newValue: { requestId: params.requestId, decision: params.decision, executionResult, reviewNotes: params.reviewNotes },
  });

  return { status: params.decision, executionResult };
}
