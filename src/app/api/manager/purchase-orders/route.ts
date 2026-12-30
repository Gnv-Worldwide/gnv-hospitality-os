import { NextRequest, NextResponse } from 'next/server';
import { newId, nowIso, withTenantTransaction } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  assertNotCeoOperationalWrite,
  buildSqlBranchFilter,
  requireManagementSession,
  requirePermission,
  requireSession,
  resolveScopedBranchFilter,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { recordAuditLog } from '@/lib/domain/audit';
import { assertBranchOperational } from '@/lib/domain/branches';
import { recordStockMovement } from '@/lib/domain/inventory';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { generateRef, handleApiError, parseBoundedJson, roundMoney } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    const { searchParams } = new URL(req.url);
    const branchId = searchParams.get('branchId') || null;

    const enriched = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      const scope = await resolveScopedBranchFilter(session, branchId, 'view purchase orders', { tx });
      const fPo = buildSqlBranchFilter('po.branch_id', scope);

      const purchaseOrders = (await tx
        .prepare(
          `SELECT po.*, s.name AS supplier_name, d.name AS department_name, b.name AS branch_name
           FROM purchase_orders po
           LEFT JOIN suppliers s ON s.id = po.supplier_id
           JOIN departments d ON d.id = po.department_id
           JOIN branches b ON b.id = po.branch_id
           WHERE po.business_id = ? ${fPo.clause}
           ORDER BY po.created_at DESC LIMIT 50`
        )
        .all(session.businessId, ...fPo.args)) as Array<Record<string, unknown>>;

      // Batched lookup eliminates N+1 queries across purchase_order_items
      const poIds = purchaseOrders.map((po) => String(po.id));
      const itemsByPo = new Map<string, Array<Record<string, unknown>>>();
      if (poIds.length > 0) {
        const placeholders = poIds.map(() => '?').join(',');
        const allItems = (await tx
          .prepare(
            `SELECT poi.*, p.name AS product_name, p.unit
             FROM purchase_order_items poi
             JOIN products p ON p.id = poi.product_id
             WHERE poi.purchase_order_id IN (${placeholders})`
          )
          .all(...poIds)) as Array<Record<string, unknown>>;
        for (const it of allItems) {
          const idKey = String(it.purchase_order_id);
          const list = itemsByPo.get(idKey) || [];
          list.push(it);
          itemsByPo.set(idKey, list);
        }
      }
      return purchaseOrders.map((po) => ({
        ...po,
        items: itemsByPo.get(String(po.id)) || [],
      }));
    });

    return NextResponse.json({ purchaseOrders: enriched });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    requirePermission(session, PERMISSIONS.INVENTORY_RECEIVE);

    const body = await parseBoundedJson<Record<string, any>>(req, 32 * 1024);

    const outcome = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      assertNotCeoOperationalWrite(session, 'create or receive purchase orders');

      if (body.action === 'receive' && body.purchaseOrderId) {
        const poId = String(body.purchaseOrderId);
        const po = (await tx
          .prepare(`SELECT * FROM purchase_orders WHERE id = ? AND business_id = ?`)
          .get(poId, session.businessId)) as Record<string, unknown> | undefined;

        if (!po) return { status: 404 as const, body: { error: 'Purchase order not found' } };
        await assertBranchAccessOrAlert(session, String(po.branch_id), 'receive purchase order', { tx });
        await assertBranchOperational(tx, session.businessId, String(po.branch_id), 'purchase order receiving', {
          allowTemporarilyClosed: true,
        });
        if (po.status === 'received') return { status: 409 as const, body: { error: 'Already received' } };

        const items = (await tx
          .prepare(`SELECT * FROM purchase_order_items WHERE purchase_order_id = ?`)
          .all(poId)) as Array<{ product_id: string; quantity: number; unit_cost: number }>;

        for (const item of items) {
          const prod = (await tx
            .prepare(`SELECT id, branch_id FROM products WHERE id = ? AND business_id = ? LIMIT 1`)
            .get(item.product_id, session.businessId)) as { id: string; branch_id: string } | undefined;
          if (!prod || String(prod.branch_id) !== String(po.branch_id)) {
            return { status: 400 as const, body: { error: 'Purchase order contains an invalid or cross-branch product' } };
          }
        }

        for (const item of items) {
          await tx
            .prepare(`UPDATE products SET purchase_price = ?, date_received = date('now') WHERE id = ? AND business_id = ?`)
            .run(item.unit_cost, item.product_id, session.businessId);
          await recordStockMovement(tx, {
            businessId: session.businessId,
            branchId: String(po.branch_id),
            departmentId: String(po.department_id),
            productId: item.product_id,
            movementType: 'received',
            quantityDelta: item.quantity,
            reason: `Received PO ${po.po_number}: ${body.receivingNote || 'Verified delivery'}`,
            referenceType: 'purchase_order',
            referenceId: poId,
            performedByUserId: session.userId,
            performedByName: session.fullName,
            approvedByUserId: session.userId,
          });
        }

        await tx
          .prepare(
            `UPDATE purchase_orders SET status = 'received', receiving_note = ?, received_by_user_id = ?, received_at = ? WHERE id = ?`
          )
          .run(String(body.receivingNote || ''), session.userId, nowIso(), poId);

        await recordAuditLog(tx, {
          businessId: session.businessId,
          branchId: String(po.branch_id),
          departmentId: String(po.department_id),
          actorUserId: session.userId,
          actorName: session.fullName,
          action: 'purchase_order_received',
          entityType: 'purchase_order',
          entityId: poId,
          newValue: { poNumber: po.po_number, totalCost: po.total_cost },
        });

        return { status: 200 as const, body: { ok: true } };
      }

      const departmentId = String(body.departmentId || '');
      const dept = (await tx
        .prepare(`SELECT id, branch_id FROM departments WHERE id = ? AND business_id = ?`)
        .get(departmentId, session.businessId)) as { id: string; branch_id: string } | undefined;
      if (!dept) return { status: 404 as const, body: { error: 'Department not found' } };
      await assertBranchAccessOrAlert(session, dept.branch_id, 'create purchase order', { tx });
      await assertBranchOperational(tx, session.businessId, dept.branch_id, 'purchase order creation', {
        allowTemporarilyClosed: true,
      });

      const supplierId = body.supplierId ? String(body.supplierId).trim() : null;
      if (supplierId) {
        const sup = await tx
          .prepare(`SELECT id FROM suppliers WHERE id = ? AND business_id = ? LIMIT 1`)
          .get(supplierId, session.businessId);
        if (!sup) {
          return { status: 404 as const, body: { error: 'Selected supplier not found for this business' } };
        }
      }

      const items = (body.items || []) as Array<{ productId: string; quantity: number; unitCost: number }>;
      if (items.length === 0) return { status: 400 as const, body: { error: 'At least one PO item required' } };

      for (const item of items) {
        const prodId = String(item.productId || '').trim();
        const prod = (await tx
          .prepare(`SELECT id, branch_id FROM products WHERE id = ? AND business_id = ? LIMIT 1`)
          .get(prodId, session.businessId)) as { id: string; branch_id: string } | undefined;
        if (!prod) {
          return { status: 404 as const, body: { error: `Product not found for this business (${prodId})` } };
        }
        if (String(prod.branch_id) !== dept.branch_id) {
          return { status: 400 as const, body: { error: 'All purchase order products must belong to the target department branch.' } };
        }
      }

      const poId = newId('po');
      const poNumber = generateRef('PO');
      const totalCost = roundMoney(items.reduce((acc, i) => acc + i.quantity * i.unitCost, 0));

      await tx
        .prepare(
          `INSERT INTO purchase_orders (id, po_number, business_id, branch_id, department_id, supplier_id, status, total_cost, created_by_user_id)
           VALUES (?, ?, ?, ?, ?, ?, 'ordered', ?, ?)`
        )
        .run(
          poId,
          poNumber,
          session.businessId,
          dept.branch_id,
          dept.id,
          supplierId,
          totalCost,
          session.userId
        );

      for (const item of items) {
        await tx
          .prepare(
            `INSERT INTO purchase_order_items (id, purchase_order_id, product_id, quantity, unit_cost, line_total)
             VALUES (?, ?, ?, ?, ?, ?)`
          )
          .run(
            newId('poi'),
            poId,
            String(item.productId).trim(),
            item.quantity,
            item.unitCost,
            roundMoney(item.quantity * item.unitCost)
          );
      }

      return { status: 201 as const, body: { id: poId, poNumber, totalCost } };
    });

    return NextResponse.json(outcome.body, { status: outcome.status });
  } catch (err) {
    return handleApiError(err);
  }
}
