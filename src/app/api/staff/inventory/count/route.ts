import { NextRequest, NextResponse } from 'next/server';
import { getDb, withTransaction } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  assertDepartmentAccessOrAlert,
  assertSameBusinessOrAlert,
  requirePermission,
  requireSession,
  requireTenantStaffSession,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { recordPhysicalStockCount } from '@/lib/domain/inventory';
import { getOrCreateOpenShift } from '@/lib/domain/shifts';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError } from '@/lib/utils/format';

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
    await assertDepartmentAccessOrAlert(session, departmentId, 'view physical stock counts');

    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);
    const deptRow = (await db
      .prepare(`SELECT id, branch_id FROM departments WHERE id = ? AND business_id = ?`)
      .get(departmentId, session.businessId)) as { id: string; branch_id: string } | undefined;
    if (!deptRow) {
      return NextResponse.json({ error: 'Department not found' }, { status: 404 });
    }
    await assertBranchAccessOrAlert(session, deptRow.branch_id, 'view physical stock counts', { tx: db });
    const audits = await db
      .prepare(
        `SELECT sca.*, p.name AS product_name, p.sku, p.unit, d.name AS department_name
         FROM stock_count_audits sca
         JOIN products p ON p.id = sca.product_id
         JOIN departments d ON d.id = sca.department_id
         WHERE sca.business_id = ? AND sca.department_id = ?
         ORDER BY sca.created_at DESC LIMIT 60`
      )
      .all(session.businessId, departmentId);

    return NextResponse.json({ audits });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    requirePermission(session, PERMISSIONS.INVENTORY_VIEW);

    const body = await req.json();
    const productId = String(body.productId || '');
    const countedQty = Number(body.countedQty);

    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);
    const product = (await db
      .prepare(`SELECT id, business_id, branch_id, department_id FROM products WHERE id = ?`)
      .get(productId)) as { id: string; business_id: string; branch_id: string; department_id: string } | undefined;

    if (!product) {
      return NextResponse.json({ error: 'Product not found' }, { status: 404 });
    }

    await assertSameBusinessOrAlert(session, product.business_id, 'physical stock count');
    await assertBranchAccessOrAlert(session, product.branch_id, 'physical stock count', { tx: db });
    await assertDepartmentAccessOrAlert(session, product.department_id, 'physical stock count');

    const result = await withTransaction(async (tx) => {
      const shift = await getOrCreateOpenShift(tx, {
        businessId: session.businessId,
        branchId: product.branch_id,
        departmentId: product.department_id,
        openedByUserId: session.userId,
      });

      return recordPhysicalStockCount(tx, {
        businessId: session.businessId,
        productId,
        countedQty,
        shiftId: shift.id,
        countedByUserId: session.userId,
        countedByName: session.fullName,
        notes: String(body.notes || ''),
        applyAdjustment: body.applyAdjustment !== false,
      });
    });

    return NextResponse.json(result, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
