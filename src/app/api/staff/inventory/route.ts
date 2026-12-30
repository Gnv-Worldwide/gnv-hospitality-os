import { NextRequest, NextResponse } from 'next/server';
import { withTenantTransaction } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  assertDepartmentAccessOrAlert,
  assertNotCeoOperationalWrite,
  assertSameBusinessOrAlert,
  hasPermission,
  requirePermission,
  requireSession,
  requireTenantStaffSession,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { assertBranchOperational } from '@/lib/domain/branches';
import { submitDamagedGoodsReport, type DamageReason } from '@/lib/domain/damaged-goods';
import { MovementType, recordStockMovement } from '@/lib/domain/inventory';
import { createLossPreventionAlert } from '@/lib/domain/loss-prevention';
import { getOrCreateOpenShift } from '@/lib/domain/shifts';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    requirePermission(session, PERMISSIONS.INVENTORY_VIEW);

    const { searchParams } = new URL(req.url);
    const departmentId = searchParams.get('departmentId') || session.departmentId;
    if (!departmentId) {
      return NextResponse.json({ error: 'Department ID required' }, { status: 400 });
    }
    await assertDepartmentAccessOrAlert(session, departmentId, 'view department inventory');

    const outcome = await withTenantTransaction(session.businessId, async (tx) => {
      const deptRow = (await tx
        .prepare(`SELECT id, branch_id FROM departments WHERE id = ? AND business_id = ?`)
        .get(departmentId, session.businessId)) as { id: string; branch_id: string } | undefined;
      if (!deptRow) {
        return { status: 404 as const, body: { error: 'Department not found' } };
      }
      await assertBranchAccessOrAlert(session, deptRow.branch_id, 'view department inventory', { tx });
      const products = await tx
        .prepare(
          `SELECT * FROM products WHERE business_id = ? AND department_id = ? AND is_active = 1 ORDER BY name ASC`
        )
        .all(session.businessId, departmentId);

      const movements = await tx
        .prepare(
          `SELECT sm.*, p.name AS product_name, p.unit, u.full_name AS performed_by_name
           FROM stock_movements sm
           JOIN products p ON p.id = sm.product_id
           LEFT JOIN users u ON u.id = sm.performed_by_user_id
           WHERE sm.business_id = ? AND sm.department_id = ?
           ORDER BY sm.created_at DESC LIMIT 80`
        )
        .all(session.businessId, departmentId);

      return { status: 200 as const, body: { products, movements } };
    });

    return NextResponse.json(outcome.body, { status: outcome.status });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    const body = await parseBoundedJson<Record<string, any>>(req, 16 * 1024);

    const outcome = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      assertNotCeoOperationalWrite(session, 'adjust stock or submit inventory movements');
      const product = (await tx
        .prepare(`SELECT id, business_id, branch_id, department_id, name FROM products WHERE id = ?`)
        .get(String(body.productId || ''))) as
        | { id: string; business_id: string; branch_id: string; department_id: string; name: string }
        | undefined;

      if (!product) {
        return { status: 404 as const, body: { error: 'Product not found' } };
      }

      await assertSameBusinessOrAlert(session, product.business_id, 'staff inventory movement');
      await assertBranchAccessOrAlert(session, product.branch_id, 'staff inventory movement', { tx });
      await assertBranchOperational(tx, session.businessId, product.branch_id, 'staff inventory movement', {
        allowTemporarilyClosed: true,
      });
      await assertDepartmentAccessOrAlert(session, product.department_id, 'staff inventory movement');

      if (body.action === 'toggle_availability') {
        requirePermission(session, PERMISSIONS.POS_ORDERS_MANAGE);
        const isAvail = body.isAvailable ? 1 : 0;
        await tx
          .prepare(`UPDATE products SET is_available = ?, updated_at = datetime('now') WHERE id = ? AND business_id = ?`)
          .run(isAvail, product.id, session.businessId);
        return { status: 200 as const, body: { ok: true, isAvailable: Boolean(isAvail) } };
      }

      const movementType = String(body.movementType || 'wastage') as MovementType;
      const rawQty = Number(body.quantity || 0);
      if (rawQty <= 0) {
        return { status: 400 as const, body: { error: 'Quantity must be positive' } };
      }

      if (movementType === 'received') {
        if (!hasPermission(session, PERMISSIONS.INVENTORY_RECEIVE)) {
          await createLossPreventionAlert(tx, {
            businessId: session.businessId,
            branchId: product.branch_id,
            departmentId: product.department_id,
            employeeUserId: session.userId,
            alertType: 'unauthorized_stock_change_attempt',
            riskLevel: 'high',
            explanation: `${session.fullName} attempted to record stock received for ${product.name} without INVENTORY_RECEIVE permission.`,
          });
          return { status: 403 as const, body: { error: 'You are not authorized to receive stock' } };
        }
      } else if (movementType === 'adjusted') {
        if (!hasPermission(session, PERMISSIONS.INVENTORY_ADJUST) && !hasPermission(session, PERMISSIONS.INVENTORY_APPROVE)) {
          await createLossPreventionAlert(tx, {
            businessId: session.businessId,
            branchId: product.branch_id,
            departmentId: product.department_id,
            employeeUserId: session.userId,
            alertType: 'unauthorized_stock_change_attempt',
            riskLevel: 'high',
            explanation: `${session.fullName} attempted an unauthorized stock adjustment on ${product.name}.`,
          });
          return { status: 403 as const, body: { error: 'Management authorization required to adjust stock' } };
        }
      } else {
        requirePermission(session, PERMISSIONS.INVENTORY_WASTAGE);
      }

      // Ordinary staff reporting damaged or expired stock creates a pending report for CEO approval
      // without immediately deducting inventory unless explicitly approved by management policy.
      if (
        (movementType === 'damaged' || movementType === 'expired') &&
        !(hasPermission(session, PERMISSIONS.INVENTORY_APPROVE) && body.immediateApprove === true)
      ) {
        const pendingReport = await submitDamagedGoodsReport(tx, {
          businessId: session.businessId,
          branchId: product.branch_id,
          departmentId: product.department_id,
          productId: product.id,
          quantityDamaged: rawQty,
          damageReason: movementType as DamageReason,
          description: String(body.description || body.reason || `${movementType} reported by ${session.fullName}`),
          photoUrls: Array.isArray(body.photoUrls) ? body.photoUrls : [],
          reportedByUserId: session.userId,
          reportedByName: session.fullName,
          clientTxId: body.clientTxId ? String(body.clientTxId) : null,
        });
        return { status: 201 as const, body: { ...pendingReport, pendingApproval: true } };
      }

      const isPositive =
        movementType === 'received' ||
        movementType === 'returned' ||
        (movementType === 'adjusted' && body.direction === 'increase');
      const quantityDelta = isPositive ? rawQty : -rawQty;

      const shift = await getOrCreateOpenShift(tx, {
        businessId: session.businessId,
        branchId: product.branch_id,
        departmentId: product.department_id,
        openedByUserId: session.userId,
      });

      const movement = await recordStockMovement(tx, {
        businessId: session.businessId,
        branchId: product.branch_id,
        departmentId: product.department_id,
        productId: product.id,
        shiftId: shift.id,
        movementType,
        quantityDelta,
        reason: String(body.reason || `${movementType} logged by ${session.fullName}`),
        performedByUserId: session.userId,
        performedByName: session.fullName,
        approvedByUserId: hasPermission(session, PERMISSIONS.INVENTORY_APPROVE) ? session.userId : null,
        clientTxId: body.clientTxId || null,
      });

      return { status: 201 as const, body: movement };
    });

    return NextResponse.json(outcome.body, { status: outcome.status });
  } catch (err) {
    return handleApiError(err);
  }
}
