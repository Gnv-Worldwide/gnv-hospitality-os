import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { requirePlatformAdminSession, requireSession } from '@/lib/auth/session';
import { verifyBusinessLicenceServerSide } from '@/lib/saas/licensing';
import { adminPerformBusinessAction, getSuperAdminBusinessDetail } from '@/lib/saas/super-admin';
import { handleApiError } from '@/lib/utils/format';

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const rawSession = await requireSession(req);
    requirePlatformAdminSession(rawSession);

    const { id } = await context.params;
    const db = await getDb();
    const detail = await getSuperAdminBusinessDetail(db, id);
    const verification = await verifyBusinessLicenceServerSide(db, id);
    return NextResponse.json({ ...detail, licenceVerification: verification });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const rawSession = await requireSession(req);
    const admin = requirePlatformAdminSession(rawSession, { requireSuperAdmin: true });

    const { id } = await context.params;
    const body = await req.json();
    const action = String(body.action || '') as
      | 'activate'
      | 'suspend'
      | 'reactivate'
      | 'extend'
      | 'change_plan'
      | 'cancel'
      | 'extend_trial'
      | 'review_trial';

    if (
      !['activate', 'suspend', 'reactivate', 'extend', 'change_plan', 'cancel', 'extend_trial', 'review_trial'].includes(
        action
      )
    ) {
      return NextResponse.json({ error: 'Invalid administrative business action' }, { status: 400 });
    }

    const db = await getDb();
    await adminPerformBusinessAction(db, {
      businessId: id,
      action,
      planCodeOrId: body.planCode ? String(body.planCode) : body.planId ? String(body.planId) : undefined,
      extendDays: body.extendDays !== undefined ? Number(body.extendDays) : undefined,
      reviewDecision: body.reviewDecision === 'reject' ? 'reject' : body.reviewDecision === 'approve' ? 'approve' : undefined,
      reason: String(body.reason || ''),
      actorUserId: admin.userId,
      actorName: admin.fullName,
    });

    const detail = await getSuperAdminBusinessDetail(db, id);
    return NextResponse.json({ ok: true, detail });
  } catch (err) {
    return handleApiError(err);
  }
}
