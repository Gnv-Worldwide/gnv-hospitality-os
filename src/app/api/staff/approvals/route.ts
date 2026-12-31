import { NextRequest, NextResponse } from 'next/server';
import { withTenantTransaction } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  assertDepartmentAccessOrAlert,
  assertNotCeoOperationalWrite,
  hasPermission,
  requireSession,
  requireTenantStaffSession,
} from '@/lib/auth/session';
import { isManagementRole, PERMISSIONS } from '@/lib/auth/permissions';
import { ApprovalRequestType, submitApprovalRequest } from '@/lib/domain/approvals';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { DomainError, handleApiError, parseBoundedJson } from '@/lib/utils/format';

const VALID_APPROVAL_REQUEST_TYPES = new Set<ApprovalRequestType>([
  'refund',
  'price_change',
  'inventory_adjustment',
  'sale_reversal',
]);

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);

    const { searchParams } = new URL(req.url);
    const requestedDeptId = searchParams.get('departmentId')?.trim() || session.departmentId || '';
    const requestedBranchId = searchParams.get('branchId')?.trim() || '';

    if (requestedDeptId) {
      await assertDepartmentAccessOrAlert(session, requestedDeptId, 'view approval request options');
    }

    const payload = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);

      let deptRow: { id: string; branch_id: string; type: string; name: string } | undefined;
      if (requestedDeptId) {
        deptRow = (await tx
          .prepare(`SELECT id, branch_id, type, name FROM departments WHERE id = ? AND business_id = ? LIMIT 1`)
          .get(requestedDeptId, session.businessId)) as
          | { id: string; branch_id: string; type: string; name: string }
          | undefined;
        if (!deptRow) {
          return { errorStatus: 404, error: 'Department not found for this business' };
        }
      }

      const resolvedBranchId = requestedBranchId || String(deptRow?.branch_id || session.branchId || '').trim();
      if (resolvedBranchId) {
        await assertBranchAccessOrAlert(session, resolvedBranchId, 'view approval request options', { tx });
      }
      if (deptRow && resolvedBranchId && String(deptRow.branch_id) !== resolvedBranchId) {
        return { errorStatus: 400, error: 'Selected department does not belong to the requested branch' };
      }

      const canViewBranchOrders =
        isManagementRole(session.role) ||
        deptRow?.type === 'reception' ||
        hasPermission(session, PERMISSIONS.POS_PAYMENTS_COLLECT) ||
        hasPermission(session, PERMISSIONS.BILLING_ADD_CHARGE) ||
        hasPermission(session, PERMISSIONS.POS_REFUND_ISSUE);

      const productConditions = ['business_id = ?', 'is_active = 1'];
      const productArgs: unknown[] = [session.businessId];
      if (resolvedBranchId) {
        productConditions.push('branch_id = ?');
        productArgs.push(resolvedBranchId);
      }
      if (requestedDeptId) {
        productConditions.push('department_id = ?');
        productArgs.push(requestedDeptId);
      }

      const orderScopeConditions = ['o.business_id = ?', "o.status != 'cancelled'"];
      const orderScopeArgs: unknown[] = [session.businessId];
      if (resolvedBranchId) {
        orderScopeConditions.push('o.branch_id = ?');
        orderScopeArgs.push(resolvedBranchId);
      }
      if (requestedDeptId && !canViewBranchOrders) {
        orderScopeConditions.push(
          'EXISTS (SELECT 1 FROM department_orders dq WHERE dq.order_id = o.id AND dq.business_id = o.business_id AND dq.department_id = ?)'
        );
        orderScopeArgs.push(requestedDeptId);
      }

      const [requests, products, refundOrders, reversalOrders] = await Promise.all([
        tx
          .prepare(
            `SELECT ar.*, d.name AS department_name
             FROM approval_requests ar
             LEFT JOIN departments d ON d.id = ar.department_id
             WHERE ar.business_id = ? AND ar.requested_by_user_id = ?
             ORDER BY ar.created_at DESC LIMIT 50`
          )
          .all(session.businessId, session.userId),
        resolvedBranchId || requestedDeptId
          ? tx
              .prepare(
                `SELECT id, name, sku, product_type, unit, selling_price, current_qty, branch_id, department_id
                 FROM products
                 WHERE ${productConditions.join(' AND ')}
                 ORDER BY name ASC LIMIT 200`
              )
              .all(...productArgs)
          : Promise.resolve([]),
        resolvedBranchId
          ? tx
              .prepare(
                `SELECT o.id, o.order_ref, o.customer_name, o.order_type, o.table_or_room_label,
                        o.total_amount, o.amount_paid, o.payment_status, o.status, o.branch_id, o.created_at
                 FROM orders o
                 WHERE ${orderScopeConditions.join(' AND ')} AND COALESCE(o.amount_paid, 0) > 0
                 ORDER BY o.created_at DESC LIMIT 80`
              )
              .all(...orderScopeArgs)
          : Promise.resolve([]),
        resolvedBranchId
          ? tx
              .prepare(
                `SELECT o.id, o.order_ref, o.customer_name, o.order_type, o.table_or_room_label,
                        o.total_amount, o.amount_paid, o.payment_status, o.status, o.branch_id, o.created_at
                 FROM orders o
                 WHERE ${orderScopeConditions.join(' AND ')}
                 ORDER BY o.created_at DESC LIMIT 80`
              )
              .all(...orderScopeArgs)
          : Promise.resolve([]),
      ]);

      return {
        requests,
        targets: {
          products,
          refundOrders,
          reversalOrders,
        },
        context: {
          businessId: session.businessId,
          branchId: resolvedBranchId || null,
          departmentId: requestedDeptId || null,
        },
      };
    });

    if (payload && typeof payload === 'object' && 'errorStatus' in payload) {
      return NextResponse.json(
        { error: (payload as { error: string }).error },
        { status: Number((payload as { errorStatus: number }).errorStatus) }
      );
    }

    return NextResponse.json(payload);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    const body = await parseBoundedJson<Record<string, unknown>>(req, 16 * 1024);

    const departmentId = String(body.departmentId || session.departmentId || '');
    if (departmentId) {
      await assertDepartmentAccessOrAlert(session, departmentId, 'submit approval request');
    }

    const res = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      assertNotCeoOperationalWrite(session, 'submit staff approval requests (use Approval Centre to review requests)');
      const deptRow = departmentId
        ? ((await tx
            .prepare(`SELECT id, branch_id FROM departments WHERE id = ? AND business_id = ? LIMIT 1`)
            .get(departmentId, session.businessId)) as { id: string; branch_id: string } | undefined)
        : undefined;
      if (departmentId && !deptRow) {
        return { errorStatus: 404, error: 'Department not found for this business' };
      }
      const requestedBranchId = body.branchId ? String(body.branchId).trim() : '';
      const branchId = requestedBranchId || String(deptRow?.branch_id || session.branchId || '').trim();
      if (!branchId) {
        return { errorStatus: 400, error: 'Branch ID is required to submit an approval request' };
      }
      if (deptRow && String(deptRow.branch_id) !== branchId) {
        return { errorStatus: 400, error: 'Selected department does not belong to the requested branch' };
      }
      await assertBranchAccessOrAlert(session, branchId, 'submit approval request', { tx });

      const requestType = String(body.requestType || '').trim() as ApprovalRequestType;
      if (!VALID_APPROVAL_REQUEST_TYPES.has(requestType)) {
        throw new DomainError(
          'Invalid approval request type. Allowed values: inventory_adjustment, price_change, refund, sale_reversal.',
          400
        );
      }

      const targetEntityId = String(body.targetEntityId ?? body.entityId ?? '').trim();
      if (!targetEntityId) {
        throw new DomainError('Target entityId is required for management approval', 400);
      }

      const expectedEntityType = requestType === 'refund' || requestType === 'sale_reversal' ? 'order' : 'product';
      const requestedEntityType = body.entityType ? String(body.entityType).trim() : expectedEntityType;
      if (requestedEntityType !== expectedEntityType) {
        throw new DomainError(
          `Approval category "${requestType}" requires entityType "${expectedEntityType}".`,
          400
        );
      }

      const payloadObj =
        body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload)
          ? (body.payload as Record<string, unknown>)
          : {};

      if (requestType === 'price_change') {
        const nextPrice = Number(payloadObj.newSellingPrice);
        if (!Number.isFinite(nextPrice) || nextPrice < 0) {
          throw new DomainError('A valid proposed selling price (0 or higher) is required.', 400);
        }
      } else if (requestType === 'inventory_adjustment') {
        const qtyDelta = Number(payloadObj.quantityDelta);
        if (!Number.isFinite(qtyDelta) || qtyDelta === 0) {
          throw new DomainError('A non-zero stock quantity delta is required.', 400);
        }
      } else if (requestType === 'refund') {
        const refundAmt = Number(payloadObj.amount);
        if (!Number.isFinite(refundAmt) || refundAmt <= 0) {
          throw new DomainError('A valid positive refund amount is required.', 400);
        }
      }

      const created = await submitApprovalRequest(tx, {
        businessId: session.businessId,
        branchId,
        departmentId: departmentId || null,
        requestedByUserId: session.userId,
        requestedByName: session.fullName,
        requestType,
        entityType: expectedEntityType,
        entityId: targetEntityId,
        payload: payloadObj,
        reason: String(body.reason || ''),
      });
      return { ...created, targetEntityId };
    });

    if (res && typeof res === 'object' && 'errorStatus' in res) {
      return NextResponse.json({ error: (res as { error: string }).error }, { status: Number((res as { errorStatus: number }).errorStatus) });
    }
    return NextResponse.json(res, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
