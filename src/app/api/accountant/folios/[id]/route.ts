import { NextRequest, NextResponse } from 'next/server';
import { getDb, withTenantTransaction } from '@/lib/db/client';
import {
  assertSameBusinessOrAlert,
  hasPermission,
  requireSession,
  requireTenantStaffSession,
} from '@/lib/auth/session';
import { AuthError } from '@/lib/auth/errors';
import { isCentralAccountingAuthority, PERMISSIONS } from '@/lib/auth/permissions';
import { getFolioFullDetails } from '@/lib/domain/folios';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError } from '@/lib/utils/format';

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);

    const canAccessFolio =
      hasPermission(session, PERMISSIONS.ACCOUNTANT_PORTAL) ||
      hasPermission(session, PERMISSIONS.ACCOUNTING_MANAGE) ||
      hasPermission(session, PERMISSIONS.POS_PAYMENTS_COLLECT) ||
      hasPermission(session, PERMISSIONS.REPORTS_EXECUTIVE);

    if (!canAccessFolio) {
      throw new AuthError('Missing billing or accounting permission to view customer folio details.', 403);
    }

    const { id } = await context.params;
    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);
    const details = await withTenantTransaction(session.businessId, async (tx) => {
      const res = await getFolioFullDetails(tx, session.businessId, id);
      if (res?.folio?.business_id) {
        await assertSameBusinessOrAlert(session, String(res.folio.business_id), 'view folio details');
      }
      if (res?.folio?.branch_id && !isCentralAccountingAuthority(session)) {
        if (!session.branchId || session.branchId !== String(res.folio.branch_id)) {
          throw new AuthError('Cross-branch folio access is prohibited for branch-scoped roles.', 403, 'FORBIDDEN_BRANCH');
        }
      }
      return res;
    });

    return NextResponse.json(details);
  } catch (err) {
    return handleApiError(err);
  }
}
