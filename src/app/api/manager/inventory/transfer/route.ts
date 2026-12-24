import { NextRequest, NextResponse } from 'next/server';
import { getDb, withTransaction } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  requireManagementSession,
  requirePermission,
  requireSession,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { transferStockBetweenDepartments } from '@/lib/domain/inventory';
import { assertBranchOperational } from '@/lib/domain/branches';
import { SAAS_FEATURES } from '@/lib/saas/plans';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError } from '@/lib/utils/format';

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    requirePermission(session, PERMISSIONS.INVENTORY_TRANSFER);
    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId, {
      feature: SAAS_FEATURES.INVENTORY_MANAGEMENT,
    });

    const body = await req.json();
    const srcProd = (await db
      .prepare(`SELECT id, branch_id FROM products WHERE id = ? AND business_id = ?`)
      .get(String(body.sourceProductId || ''), session.businessId)) as { id: string; branch_id: string } | undefined;
    if (srcProd) {
      await assertBranchAccessOrAlert(session, srcProd.branch_id, 'transfer stock from source branch', { tx: db });
      await assertBranchOperational(db, session.businessId, srcProd.branch_id, 'inventory transfer', {
        allowTemporarilyClosed: true,
      });
    }
    const targetDept = (await db
      .prepare(`SELECT id, branch_id FROM departments WHERE id = ? AND business_id = ?`)
      .get(String(body.targetDepartmentId || ''), session.businessId)) as { id: string; branch_id: string } | undefined;
    if (targetDept) {
      await assertBranchAccessOrAlert(session, targetDept.branch_id, 'transfer stock into target branch', { tx: db });
      await assertBranchOperational(db, session.businessId, targetDept.branch_id, 'inventory transfer', {
        allowTemporarilyClosed: true,
      });
    }
    const result = await withTransaction((tx) =>
      transferStockBetweenDepartments(tx, {
        businessId: session.businessId,
        sourceProductId: String(body.sourceProductId),
        targetDepartmentId: String(body.targetDepartmentId),
        quantity: Number(body.quantity || 0),
        reason: String(body.reason || 'Department stock transfer'),
        approvedByUserId: session.userId,
        actorName: session.fullName,
      })
    );

    return NextResponse.json(result, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
