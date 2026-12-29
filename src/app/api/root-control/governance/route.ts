import { NextRequest, NextResponse } from 'next/server';
import { PLATFORM_PERMISSIONS, runWithPlatformAdminContext } from '@/lib/auth/platform-rbac';
import { executePlatformGovernanceAction } from '@/lib/domain/platform-governance';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function POST(req: NextRequest) {
  try {
    const body = await parseBoundedJson<Record<string, unknown>>(req, 32 * 1024);
    const action = String(body.action || '').trim();

    if (action === 'decide_business_deletion' || action === 'activate_flutterwave_gateway') {
      const res = await runWithPlatformAdminContext(
        req,
        action === 'activate_flutterwave_gateway'
          ? PLATFORM_PERMISSIONS.ROOT_OVERRIDE
          : PLATFORM_PERMISSIONS.BUSINESS_DELETE_APPROVE,
        ({ authority, tx }) => executePlatformGovernanceAction(authority, body, tx),
        { requireRoot: true, recentAuthMaxAgeMs: 15 * 60 * 1000 }
      );
      return NextResponse.json(res);
    }

    const permMap: Record<string, (typeof PLATFORM_PERMISSIONS)[keyof typeof PLATFORM_PERMISSIONS]> = {
      mark_notifications_read: PLATFORM_PERMISSIONS.SUPPORT_TICKET_VIEW,
      revoke_session: PLATFORM_PERMISSIONS.STAFF_SESSIONS_REVOKE,
      review_escalation: PLATFORM_PERMISSIONS.SUPPORT_TICKET_ESCALATE,
      log_risk_assessment: PLATFORM_PERMISSIONS.FRAUD_FLAG,
      restrict_business: PLATFORM_PERMISSIONS.BUSINESS_RESTRICT,
      lift_restriction: PLATFORM_PERMISSIONS.BUSINESS_ACTIVATE,
      request_business_deletion: PLATFORM_PERMISSIONS.BUSINESS_DELETE_REQUEST,
      open_compliance_case: PLATFORM_PERMISSIONS.COMPLIANCE_MANAGE,
      update_compliance_case: PLATFORM_PERMISSIONS.COMPLIANCE_MANAGE,
      grant_support_access: PLATFORM_PERMISSIONS.BUSINESS_SUPPORT_ACCESS,
      revoke_support_access: PLATFORM_PERMISSIONS.BUSINESS_SUPPORT_ACCESS,
      update_platform_settings: PLATFORM_PERMISSIONS.PLATFORM_SETTINGS_MANAGE,
      upsert_sla_policy: PLATFORM_PERMISSIONS.PLATFORM_SETTINGS_MANAGE,
    };

    const requiredPerm = permMap[action] || PLATFORM_PERMISSIONS.ROOT_OVERRIDE;
    const requireRoot = !permMap[action];

    const res = await runWithPlatformAdminContext(
      req,
      requiredPerm,
      ({ authority, tx }) => executePlatformGovernanceAction(authority, body, tx),
      { requireRoot }
    );
    return NextResponse.json(res);
  } catch (err) {
    return handleApiError(err);
  }
}
