import { NextRequest, NextResponse } from 'next/server';
import { withTenantTransaction } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  assertDepartmentAccessOrAlert,
  assertNotCeoOperationalWrite,
  requirePermission,
  requireSession,
  requireTenantStaffSession,
  resolveScopedBranchFilter,
} from '@/lib/auth/session';
import { isCeoAuthority, PERMISSIONS } from '@/lib/auth/permissions';
import { listDamagedGoodsReports, submitDamagedGoodsReport, type DamageReason } from '@/lib/domain/damaged-goods';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    if (!isCeoAuthority(session) && !session.permissions.includes(PERMISSIONS.INVENTORY_VIEW) && !session.permissions.includes(PERMISSIONS.INVENTORY_WASTAGE)) {
      return NextResponse.json({ error: 'Inventory view or wastage permission required.' }, { status: 403 });
    }

    const { searchParams } = new URL(req.url);
    const branchId = searchParams.get('branchId') || null;
    const status = searchParams.get('status') || null;

    const payload = await withTenantTransaction(session.businessId, async (tx) => {
      const scope = await resolveScopedBranchFilter(session, branchId, 'view damaged goods reports', { tx });
      const targetBranch = scope.allBranches ? branchId : scope.branchIds[0] || session.branchId;
      return listDamagedGoodsReports(tx, {
        businessId: session.businessId,
        branchId: targetBranch,
        departmentId: !isCeoAuthority(session) && session.departmentId ? session.departmentId : null,
        status,
      });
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
    const body = await parseBoundedJson<Record<string, unknown>>(req, 32 * 1024);

    const outcome = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      assertNotCeoOperationalWrite(session, 'submit staff damaged goods reports');
      requirePermission(session, PERMISSIONS.INVENTORY_WASTAGE);

      const productId = String(body.productId || '').trim();
      const prod = (await tx
        .prepare(`SELECT id, branch_id, department_id FROM products WHERE id = ? AND business_id = ? LIMIT 1`)
        .get(productId, session.businessId)) as
        | { id: string; branch_id: string; department_id: string }
        | undefined;
      if (!prod) {
        return { status: 404 as const, body: { error: 'Product not found for this business.' } };
      }

      await assertBranchAccessOrAlert(session, prod.branch_id, 'submit damaged goods report', { tx });
      await assertDepartmentAccessOrAlert(session, prod.department_id, 'submit damaged goods report');

      const report = await submitDamagedGoodsReport(tx, {
        businessId: session.businessId,
        branchId: prod.branch_id,
        departmentId: prod.department_id,
        productId: prod.id,
        quantityDamaged: Number(body.quantityDamaged ?? body.quantity ?? 0),
        damageReason: String(body.damageReason || body.movementType || 'damaged') as DamageReason,
        description: String(body.description || body.reason || ''),
        photoUrls: Array.isArray(body.photoUrls) ? body.photoUrls : [],
        reportDate: body.reportDate ? String(body.reportDate) : undefined,
        reportedByUserId: session.userId,
        reportedByName: session.fullName,
        clientTxId: body.clientTxId ? String(body.clientTxId) : null,
      });

      return { status: 201 as const, body: report };
    });

    return NextResponse.json(outcome.body, { status: outcome.status });
  } catch (err) {
    return handleApiError(err);
  }
}
