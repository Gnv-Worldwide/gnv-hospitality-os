import { NextRequest, NextResponse } from 'next/server';
import { PLATFORM_PERMISSIONS, runWithPlatformAdminContext } from '@/lib/auth/platform-rbac';
import {
  listPlatformStaffInvitations,
  resendPlatformStaffInvitation,
  revokePlatformStaffInvitation,
} from '@/lib/domain/platform-staff';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const invitations = await runWithPlatformAdminContext(
      req,
      PLATFORM_PERMISSIONS.STAFF_VIEW,
      ({ authority, tx }) => listPlatformStaffInvitations(tx, authority)
    );
    return NextResponse.json({ invitations });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const body = await parseBoundedJson<{
      action?: 'resend' | 'revoke';
      invitationId?: string;
      ttlHours?: number;
      reason?: string;
    }>(req, 16 * 1024);

    const inviteId = String(body.invitationId || '').trim();
    if (!inviteId) {
      return NextResponse.json({ error: 'invitationId is required' }, { status: 400 });
    }

    if (body.action === 'revoke') {
      const res = await runWithPlatformAdminContext(
        req,
        PLATFORM_PERMISSIONS.STAFF_INVITE,
        ({ authority, tx }) =>
          revokePlatformStaffInvitation(authority, inviteId, String(body.reason || 'Revoked by administrator'), tx)
      );
      return NextResponse.json({ ok: true, ...res });
    }

    const res = await runWithPlatformAdminContext(
      req,
      PLATFORM_PERMISSIONS.STAFF_INVITE,
      ({ authority, tx }) => resendPlatformStaffInvitation(authority, inviteId, body.ttlHours, tx)
    );
    return NextResponse.json({ ok: true, invitation: res });
  } catch (err) {
    return handleApiError(err);
  }
}
