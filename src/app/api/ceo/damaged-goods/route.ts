import { NextRequest, NextResponse } from 'next/server';
import { getDb, withTenantTransaction } from '@/lib/db/client';
import { requireCeoSession, requireSession } from '@/lib/auth/session';
import { listDamagedGoodsReports, reviewDamagedGoodsReport } from '@/lib/domain/damaged-goods';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const db = await getDb();
    const session = await requireCeoSession(rawSession, db);
    const { searchParams } = new URL(req.url);
    const branchId = searchParams.get('branchId') || null;
    const status = searchParams.get('status') || null;

    const payload = await withTenantTransaction(session.businessId, (tx) =>
      listDamagedGoodsReports(tx, {
        businessId: session.businessId,
        branchId,
        status,
        limit: 120,
      })
    );

    return NextResponse.json(payload);
  } catch (err) {
    return handleApiError(err);
  }
}

async function handleDecision(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const db = await getDb();
    const session = await requireCeoSession(rawSession, db);
    const body = await parseBoundedJson<Record<string, unknown>>(req, 16 * 1024);

    const reportId = String(body.reportId || body.id || '').trim();
    const decision = body.decision === 'approved' ? 'approved' : body.decision === 'rejected' ? 'rejected' : null;
    if (!reportId || !decision) {
      return NextResponse.json({ error: 'reportId and decision (approved or rejected) are required.' }, { status: 400 });
    }

    const result = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      return reviewDamagedGoodsReport(tx, {
        businessId: session.businessId,
        reportId,
        decision,
        approvalComment: String(body.approvalComment || body.comment || body.reviewNotes || ''),
        ceoUserId: session.userId,
        ceoName: session.fullName,
      });
    });

    return NextResponse.json(result);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  return handleDecision(req);
}

export async function PATCH(req: NextRequest) {
  return handleDecision(req);
}
