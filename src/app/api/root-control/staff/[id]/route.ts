import { NextRequest, NextResponse } from 'next/server';
import { PLATFORM_PERMISSIONS, runWithPlatformAdminContext } from '@/lib/auth/platform-rbac';
import {
  reassignOffboardedStaffWork,
  resetPlatformStaffMfaByRoot,
  revokePlatformStaffSessionsByAdmin,
  updatePlatformStaffAuthority,
  updatePlatformStaffStatus,
} from '@/lib/domain/platform-staff';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const body = await parseBoundedJson<{
      action?: 'update_authority' | 'update_status' | 'revoke_sessions' | 'reassign_tickets' | 'reset_mfa';
      roleSlugOrId?: string;
      department?: string;
      jobTitle?: string;
      supervisorUserId?: string | null;
      permissionOverrides?: { grants?: unknown; revokes?: unknown };
      assignedBusinessIds?: string[];
      assignedBranchIds?: string[];
      canManageCrossTeam?: boolean;
      status?: 'active' | 'suspended' | 'deactivated';
      reason?: string;
      reassignTicketsToUserId?: string | null;
      toUserId?: string;
    }>(req, 32 * 1024);

    const action = body.action || 'update_authority';

    if (action === 'revoke_sessions') {
      const res = await runWithPlatformAdminContext(
        req,
        PLATFORM_PERMISSIONS.STAFF_SESSIONS_REVOKE,
        ({ authority, tx }) =>
          revokePlatformStaffSessionsByAdmin(
            authority,
            id,
            String(body.reason || 'Administrative revocation'),
            tx
          )
      );
      return NextResponse.json(res);
    }

    if (action === 'reset_mfa') {
      const res = await runWithPlatformAdminContext(
        req,
        PLATFORM_PERMISSIONS.ADMIN_MANAGE,
        ({ authority, tx }) =>
          resetPlatformStaffMfaByRoot(authority, id, String(body.reason || ''), tx),
        { requireRoot: true, recentAuthMaxAgeMs: 15 * 60 * 1000 }
      );
      return NextResponse.json({ ok: true, ...res });
    }

    if (action === 'reassign_tickets') {
      const res = await runWithPlatformAdminContext(
        req,
        PLATFORM_PERMISSIONS.SUPPORT_TICKET_ASSIGN,
        ({ authority, tx }) =>
          reassignOffboardedStaffWork(
            authority,
            {
              fromUserId: id,
              toUserId: String(body.toUserId || ''),
              reason: body.reason,
            },
            tx
          )
      );
      return NextResponse.json({ ok: true, ...res });
    }

    if (action === 'update_status') {
      const res = await runWithPlatformAdminContext(
        req,
        PLATFORM_PERMISSIONS.STAFF_MANAGE,
        ({ authority, tx }) =>
          updatePlatformStaffStatus(
            authority,
            id,
            {
              status:
                body.status === 'suspended' || body.status === 'deactivated' ? body.status : 'active',
              reason: String(body.reason || ''),
              reassignTicketsToUserId: body.reassignTicketsToUserId,
            },
            tx
          )
      );
      return NextResponse.json({ ok: true, ...res });
    }

    const updated = await runWithPlatformAdminContext(
      req,
      PLATFORM_PERMISSIONS.STAFF_MANAGE,
      ({ authority, tx }) =>
        updatePlatformStaffAuthority(
          authority,
          id,
          {
            roleSlugOrId: body.roleSlugOrId,
            department: body.department,
            jobTitle: body.jobTitle,
            supervisorUserId: body.supervisorUserId,
            permissionOverrides: body.permissionOverrides,
            assignedBusinessIds: body.assignedBusinessIds,
            assignedBranchIds: body.assignedBranchIds,
            canManageCrossTeam: body.canManageCrossTeam,
          },
          tx
        )
    );
    return NextResponse.json({ ok: true, authority: updated });
  } catch (err) {
    return handleApiError(err);
  }
}
