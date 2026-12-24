import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  assertDepartmentAccessOrAlert,
  requirePermission,
  requireSession,
  requireTenantStaffSession,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { evaluateMenuForBusiness, setProductLiveAvailability } from '@/lib/menu/scheduler';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    const { searchParams } = new URL(req.url);
    const departmentId = searchParams.get('departmentId') || session.departmentId;
    const branchId = searchParams.get('branchId') || session.branchId;

    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);
    const evaluated = await evaluateMenuForBusiness(db, {
      businessId: session.businessId,
      branchId,
      includeUnavailable: true,
    });

    if (branchId) {
      await assertBranchAccessOrAlert(session, branchId, 'view staff branch menu', { tx: db });
    }
    if (departmentId) {
      await assertDepartmentAccessOrAlert(session, departmentId, 'view staff department menu');
    }

    const filtered = departmentId
      ? evaluated.allEvaluatedItems.filter((item) => String((item as Record<string, unknown>).department_id) === departmentId)
      : evaluated.allEvaluatedItems;

    return NextResponse.json({
      localClock: evaluated.localClock,
      activeOverride: evaluated.activeOverride,
      items: filtered,
    });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    requirePermission(session, PERMISSIONS.POS_ORDERS_MANAGE);

    const body = await req.json();
    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);
    const prod = (await db
      .prepare(`SELECT id, branch_id, department_id FROM products WHERE id = ? AND business_id = ?`)
      .get(String(body.productId || ''), session.businessId)) as
      | { id: string; branch_id: string; department_id: string }
      | undefined;
    if (!prod) {
      return NextResponse.json({ error: 'Product not found' }, { status: 404 });
    }
    await assertBranchAccessOrAlert(session, prod.branch_id, 'update staff menu item availability', { tx: db });
    await assertDepartmentAccessOrAlert(session, prod.department_id, 'update staff menu item availability');
    const res = await setProductLiveAvailability(db, {
      businessId: session.businessId,
      productId: String(body.productId || ''),
      available: Boolean(body.available),
      reason: String(body.reason || ''),
      actorUserId: session.userId,
      actorName: session.fullName,
    });

    return NextResponse.json(res);
  } catch (err) {
    return handleApiError(err);
  }
}
