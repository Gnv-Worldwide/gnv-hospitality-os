import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId, nowIso, withTransaction } from '@/lib/db/client';
import { requireManagementSession, requirePermission, requireSession } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { recordAuditLog } from '@/lib/domain/audit';
import { recordStockMovement } from '@/lib/domain/inventory';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { generateRef, handleApiError, roundMoney } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);

    const purchaseOrders = (await db
      .prepare(
        `SELECT po.*, s.name AS supplier_name, d.name AS department_name, b.name AS branch_name
         FROM purchase_orders po
         LEFT JOIN suppliers s ON s.id = po.supplier_id
         JOIN departments d ON d.id = po.department_id
         JOIN branches b ON b.id = po.branch_id
         WHERE po.business_id = ?
         ORDER BY po.created_at DESC LIMIT 50`
      )
      .all(session.businessId)) as Array<Record<string, unknown>>;

    const enriched = await Promise.all(
      purchaseOrders.map(async (po) => {
        const items = await db
          .prepare(
            `SELECT poi.*, p.name AS product_name, p.unit
             FROM purchase_order_items poi
             JOIN products p ON p.id = poi.product_id
             WHERE poi.purchase_order_id = ?`
          )
          .all(String(po.id));
        return { ...po, items };
      })
    );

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

    const body = await req.json();
    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);

    if (body.action === 'receive' && body.purchaseOrderId) {
      const poId = String(body.purchaseOrderId);
      const po = (await db
        .prepare(`SELECT * FROM purchase_orders WHERE id = ? AND business_id = ?`)
        .get(poId, session.businessId)) as Record<string, unknown> | undefined;

      if (!po) return NextResponse.json({ error: 'Purchase order not found' }, { status: 404 });
      if (po.status === 'received') return NextResponse.json({ error: 'Already received' }, { status: 409 });

      const items = (await db
        .prepare(`SELECT * FROM purchase_order_items WHERE purchase_order_id = ?`)
        .all(poId)) as Array<{ product_id: string; quantity: number; unit_cost: number }>;

      await withTransaction(async (tx) => {
        for (const item of items) {
          await tx
            .prepare(`UPDATE products SET purchase_price = ?, date_received = date('now') WHERE id = ?`)
            .run(item.unit_cost, item.product_id);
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
      });

      return NextResponse.json({ ok: true });
    }

    const departmentId = String(body.departmentId || '');
    const dept = (await db
      .prepare(`SELECT id, branch_id FROM departments WHERE id = ? AND business_id = ?`)
      .get(departmentId, session.businessId)) as { id: string; branch_id: string } | undefined;
    if (!dept) return NextResponse.json({ error: 'Department not found' }, { status: 404 });

    const items = (body.items || []) as Array<{ productId: string; quantity: number; unitCost: number }>;
    if (items.length === 0) return NextResponse.json({ error: 'At least one PO item required' }, { status: 400 });

    const poId = newId('po');
    const poNumber = generateRef('PO');
    const totalCost = roundMoney(items.reduce((acc, i) => acc + i.quantity * i.unitCost, 0));

    await withTransaction(async (tx) => {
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
          body.supplierId || null,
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
            item.productId,
            item.quantity,
            item.unitCost,
            roundMoney(item.quantity * item.unitCost)
          );
      }
    });

    return NextResponse.json({ id: poId, poNumber, totalCost }, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
