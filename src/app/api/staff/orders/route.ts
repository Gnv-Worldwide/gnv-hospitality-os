import { NextRequest, NextResponse } from 'next/server';
import { withTenantTransaction } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  assertDepartmentAccessOrAlert,
  assertNotCeoOperationalWrite,
  hasPermission,
  requirePermission,
  requireSession,
  requireTenantStaffSession,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { createAndRouteOrder } from '@/lib/domain/orders';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    requirePermission(session, PERMISSIONS.POS_ORDERS_MANAGE);

    const body = await parseBoundedJson<Record<string, any>>(req, 64 * 1024);
    const branchId = String(body.branchId || session.branchId || '');
    const departmentId = String(body.departmentId || session.departmentId || '');
    const discountAmount = Number(body.discountAmount || 0);
    const isDiscountAuthorized = hasPermission(session, PERMISSIONS.POS_DISCOUNT_APPLY);

    const result = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      assertNotCeoOperationalWrite(session, 'create POS sales or sell food and drinks');
      await assertBranchAccessOrAlert(session, branchId, 'create POS order', { tx });
      if (departmentId) {
        await assertDepartmentAccessOrAlert(session, departmentId, 'create POS order');
      }

      return createAndRouteOrder(tx, {
        businessId: session.businessId,
        branchId,
        customerId: body.customerId || null,
        customerName: String(body.customerName || 'Walk-in Guest'),
        orderType: body.orderType || 'dine_in',
        tableId: body.tableId || null,
        roomId: body.roomId || null,
        tableOrRoomLabel: String(body.tableOrRoomLabel || ''),
        specialInstructions: String(body.specialInstructions || ''),
        items: body.items || [],
        discountAmount,
        payments: body.payments || [],
        createdByUserId: session.userId,
        createdByName: session.fullName,
        clientTxId: body.clientTxId || null,
        isStaffDiscountAuthorized: isDiscountAuthorized,
      });
    });

    return NextResponse.json(result, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
