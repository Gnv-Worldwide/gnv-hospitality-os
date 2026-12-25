import { NextRequest, NextResponse } from 'next/server';
import { PLATFORM_PERMISSIONS, runWithPlatformAdminContext } from '@/lib/auth/platform-rbac';
import { executePlatformTicketAction } from '@/lib/domain/platform-governance';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function POST(req: NextRequest) {
  try {
    const body = await parseBoundedJson<{
      action:
        | 'assign'
        | 'reassign_cross_team'
        | 'update_status'
        | 'update_triage'
        | 'add_internal_note'
        | 'reply'
        | 'escalate'
        | 'reopen'
        | 'emergency_intervene';
      ticketId: string;
      assigneeUserId?: string;
      targetSuperAdminId?: string | null;
      status?: string;
      priority?: string;
      severity?: string;
      incidentClassification?: string;
      category?: string;
      awaitingBusiness?: boolean;
      note?: string;
      message?: string;
      toTier?: 'support_admin' | 'super_admin' | 'root_admin';
      targetUserId?: string | null;
      reason?: string;
      recommendedAction?: string;
      actionsTaken?: string;
      restrictBusinessState?: string;
      applyBusinessLockdown?: boolean;
      riskLevel?: string;
    }>(req, 32 * 1024);

    const isRootOnly = body.action === 'emergency_intervene' || body.action === 'reassign_cross_team';

    const perm =
      body.action === 'emergency_intervene'
        ? PLATFORM_PERMISSIONS.ROOT_OVERRIDE
        : body.action === 'assign' || body.action === 'reassign_cross_team'
        ? PLATFORM_PERMISSIONS.SUPPORT_TICKET_ASSIGN
        : body.action === 'escalate'
        ? PLATFORM_PERMISSIONS.SUPPORT_TICKET_ESCALATE
        : body.action === 'update_status' || body.action === 'update_triage' || body.action === 'reopen'
        ? PLATFORM_PERMISSIONS.SUPPORT_TICKET_RESOLVE
        : PLATFORM_PERMISSIONS.SUPPORT_TICKET_VIEW;

    const result = await runWithPlatformAdminContext(
      req,
      perm,
      ({ authority, tx }) => executePlatformTicketAction(authority, body, tx),
      { requireRoot: isRootOnly }
    );
    return NextResponse.json(result);
  } catch (err) {
    return handleApiError(err);
  }
}
