import { NextRequest, NextResponse } from 'next/server';
import { withTenantTransaction } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  assertDepartmentAccessOrAlert,
  assertNotCeoOperationalWrite,
  requirePermission,
  requireSession,
  requireTenantStaffSession,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { evaluateMenuForBusiness, setProductLiveAvailability } from '@/lib/menu/scheduler';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    const { searchParams } = new URL(req.url);
    const departmentId = searchParams.get('departmentId') || session.departmentId;
    const branchId = searchParams.get('branchId') || session.branchId;

    const payload = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      const evaluated = await evaluateMenuForBusiness(tx, {
        businessId: session.businessId,
        branchId,
        includeUnavailable: true,
      });

      if (branchId) {
        await assertBranchAccessOrAlert(session, branchId, 'view staff branch menu', { tx });
      }
      if (departmentId) {
        await assertDepartmentAccessOrAlert(session, departmentId, 'view staff department menu');
      }

      const filtered = departmentId
        ? evaluated.allEvaluatedItems.filter((item) => String((item as Record<string, unknown>).department_id) === departmentId)
        : evaluated.allEvaluatedItems;

      return {
        localClock: evaluated.localClock,
        activeOverride: evaluated.activeOverride,
        items: filtered,
      };
    });

    return NextResponse.json(payload);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    requirePermission(session, PERMISSIONS.POS_ORDERS_MANAGE);

    const body = await parseBoundedJson<Record<string, any>>(req, 16 * 1024);
    const result = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      assertNotCeoOperationalWrite(session, 'modify live staff menu item availability');
      const prod = (await tx
        .prepare(`SELECT id, branch_id, department_id FROM products WHERE id = ? AND business_id = ?`)
        .get(String(body.productId || ''), session.businessId)) as
        | { id: string; branch_id: string; department_id: string }
        | undefined;
      if (!prod) {
        return { status: 404 as const, body: { error: 'Product not found' } };
      }
      await assertBranchAccessOrAlert(session, prod.branch_id, 'update staff menu item availability', { tx });
      await assertDepartmentAccessOrAlert(session, prod.department_id, 'update staff menu item availability');
      const res = await setProductLiveAvailability(tx, {
        businessId: session.businessId,
        productId: String(body.productId || ''),
        available: Boolean(body.available),
        reason: String(body.reason || ''),
        actorUserId: session.userId,
        actorName: session.fullName,
      });
      return { status: 200 as const, body: res };
    });

    return NextResponse.json(result.body, { status: result.status });
  } catch (err) {
    return handleApiError(err);
  }
}
