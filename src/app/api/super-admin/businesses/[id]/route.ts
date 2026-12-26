import { NextRequest, NextResponse } from 'next/server';
import { getDb, withPlatformAdminTransaction } from '@/lib/db/client';
import { PLATFORM_PERMISSIONS, requirePlatformPermission } from '@/lib/auth/platform-rbac';
import { requireSession } from '@/lib/auth/session';
import { verifyBusinessLicenceServerSide } from '@/lib/saas/licensing';
import { adminPerformBusinessAction, getSuperAdminBusinessDetail } from '@/lib/saas/super-admin';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const rawSession = await requireSession(req);
    const { id } = await context.params;
    const db = await getDb();
    const { authority } = await requirePlatformPermission(rawSession, PLATFORM_PERMISSIONS.BUSINESS_VIEW, {
      db,
      targetBusinessId: id,
    });
    const runRead = async (exec: typeof db) => {
      const detail = await getSuperAdminBusinessDetail(exec, id);
      const verification = await verifyBusinessLicenceServerSide(exec, id);
      return { detail, verification };
    };
    const { detail, verification } =
      db.dialect === 'postgres'
        ? await withPlatformAdminTransaction(authority.userId, runRead)
        : await runRead(db);

    const canViewBilling =
      authority.isRootAdmin ||
      authority.permissionsSet.has(PLATFORM_PERMISSIONS.BILLING_VIEW) ||
      authority.permissionsSet.has(PLATFORM_PERMISSIONS.SUBSCRIPTION_VIEW);

    return NextResponse.json({
      ...detail,
      invoices: canViewBilling ? detail.invoices : [],
      payments: canViewBilling ? detail.payments : [],
      licenceVerification: verification,
    });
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
    const { id } = await context.params;
    const body = await parseBoundedJson<Record<string, any>>(req, 32 * 1024);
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
    const requiredPermission =
      action === 'suspend'
        ? PLATFORM_PERMISSIONS.BUSINESS_SUSPEND
        : action === 'activate' || action === 'reactivate'
        ? PLATFORM_PERMISSIONS.BUSINESS_ACTIVATE
        : PLATFORM_PERMISSIONS.SUBSCRIPTION_MANAGE;
    const { session: admin } = await requirePlatformPermission(rawSession, requiredPermission, {
      db,
      targetBusinessId: id,
    });
    const runAction = async (exec: typeof db) => {
      await adminPerformBusinessAction(exec, {
        businessId: id,
        action,
        planCodeOrId: body.planCode ? String(body.planCode) : body.planId ? String(body.planId) : undefined,
        extendDays: body.extendDays !== undefined ? Number(body.extendDays) : undefined,
        reviewDecision: body.reviewDecision === 'reject' ? 'reject' : body.reviewDecision === 'approve' ? 'approve' : undefined,
        reason: String(body.reason || ''),
        actorUserId: admin.userId,
        actorName: admin.fullName,
      });
      return getSuperAdminBusinessDetail(exec, id);
    };
    const detail =
      db.dialect === 'postgres' ? await withPlatformAdminTransaction(admin.userId, runAction) : await runAction(db);

    return NextResponse.json({ ok: true, detail });
  } catch (err) {
    return handleApiError(err);
  }
}
