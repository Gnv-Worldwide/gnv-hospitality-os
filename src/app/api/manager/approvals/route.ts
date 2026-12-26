import { NextRequest, NextResponse } from 'next/server';
import { withTenantTransaction } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  buildSqlBranchFilter,
  hasPermission,
  requireManagementSession,
  requireSession,
  resolveScopedBranchFilter,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { reviewApprovalRequest } from '@/lib/domain/approvals';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    if (
      !hasPermission(session, PERMISSIONS.STAFF_MANAGE) &&
      !hasPermission(session, PERMISSIONS.INVENTORY_APPROVE) &&
      !hasPermission(session, PERMISSIONS.POS_REFUND_ISSUE) &&
      !hasPermission(session, PERMISSIONS.REPORTS_EXECUTIVE)
    ) {
      return NextResponse.json({ error: 'Approval management permission is required.' }, { status: 403 });
    }
    const { searchParams } = new URL(req.url);
    const branchId = searchParams.get('branchId') || null;
    const status = searchParams.get('status') || null;

    const requests = await withTenantTransaction(session.businessId, async (tx) => {
      const scope = await resolveScopedBranchFilter(session, branchId, 'view approval requests', { tx });
      const fAr = buildSqlBranchFilter('ar.branch_id', scope);
      const conditions = ['ar.business_id = ?'];
      const args: string[] = [session.businessId];
      if (fAr.clause) {
        conditions.push(fAr.clause.replace(/^\s*AND\s+/, ''));
        args.push(...fAr.args);
      }
      if (status) {
        conditions.push('ar.status = ?');
        args.push(status);
      }

      return tx
        .prepare(
          `SELECT ar.*, b.name AS branch_name, d.name AS department_name
           FROM approval_requests ar
           JOIN branches b ON b.id = ar.branch_id
           LEFT JOIN departments d ON d.id = ar.department_id
           WHERE ${conditions.join(' AND ')}
           ORDER BY CASE ar.status WHEN 'pending' THEN 1 ELSE 2 END, ar.created_at DESC
           LIMIT 100`
        )
        .all(...args);
    });

    return NextResponse.json({ requests });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    if (
      !hasPermission(session, PERMISSIONS.INVENTORY_APPROVE) &&
      !hasPermission(session, PERMISSIONS.POS_REFUND_ISSUE) &&
      !hasPermission(session, PERMISSIONS.STAFF_MANAGE)
    ) {
      return NextResponse.json({ error: 'Approval decision permission is required.' }, { status: 403 });
    }
    const body = await parseBoundedJson<Record<string, unknown>>(req, 16 * 1024);
    const result = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      const existingReq = (await tx
        .prepare(`SELECT id, branch_id FROM approval_requests WHERE id = ? AND business_id = ?`)
        .get(String(body.requestId || ''), session.businessId)) as { id: string; branch_id: string } | undefined;
      if (existingReq) {
        await assertBranchAccessOrAlert(session, existingReq.branch_id, 'review approval request', { tx });
      }

      return reviewApprovalRequest(tx, {
        businessId: session.businessId,
        requestId: String(body.requestId || ''),
        decision: body.decision === 'approved' ? 'approved' : 'rejected',
        reviewedByUserId: session.userId,
        reviewedByName: session.fullName,
        reviewNotes: String(body.reviewNotes || ''),
      });
    });

    return NextResponse.json(result);
  } catch (err) {
    return handleApiError(err);
  }
}
