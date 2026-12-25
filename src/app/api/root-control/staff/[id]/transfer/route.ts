import { NextRequest, NextResponse } from 'next/server';
import { PLATFORM_PERMISSIONS, runWithPlatformAdminContext } from '@/lib/auth/platform-rbac';
import { transferPlatformStaffTeam } from '@/lib/domain/platform-staff';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const body = await parseBoundedJson<{
      toSuperAdminId?: string | null;
      toSupervisorUserId?: string | null;
      reason?: string;
    }>(req, 16 * 1024);

    const res = await runWithPlatformAdminContext(
      req,
      PLATFORM_PERMISSIONS.STAFF_TRANSFER,
      ({ authority, tx }) =>
        transferPlatformStaffTeam(
          authority,
          id,
          {
            toSuperAdminId: body.toSuperAdminId ?? null,
            toSupervisorUserId: body.toSupervisorUserId,
            reason: String(body.reason || ''),
          },
          tx
        ),
      { requireRoot: true }
    );
    return NextResponse.json({ ok: true, ...res });
  } catch (err) {
    return handleApiError(err);
  }
}
