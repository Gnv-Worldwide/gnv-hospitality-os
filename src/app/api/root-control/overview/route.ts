import { NextRequest, NextResponse } from 'next/server';
import { getDb, withPlatformAdminTransaction } from '@/lib/db/client';
import { resolvePlatformAuthority } from '@/lib/auth/platform-rbac';
import { requirePlatformAdminSession, requireSession } from '@/lib/auth/session';
import { getPlatformGovernanceWorkspace } from '@/lib/domain/platform-governance';
import { handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const db = await getDb();
    const session = await requirePlatformAdminSession(rawSession);
    const loadWorkspace = async (exec: typeof db) => {
      const authority = await resolvePlatformAuthority(exec, session.userId, { inPlatformTx: true });
      return getPlatformGovernanceWorkspace(exec, authority);
    };
    const workspace =
      db.dialect === 'postgres'
        ? await withPlatformAdminTransaction(session.userId, loadWorkspace)
        : await loadWorkspace(db);
    return NextResponse.json(workspace);
  } catch (err) {
    return handleApiError(err);
  }
}
