import { NextRequest, NextResponse } from 'next/server';
import { withTenantTransaction } from '@/lib/db/client';
import {
  assertDepartmentAccessOrAlert,
  assertSameBusinessOrAlert,
  getAuthorizedBranchIds,
  hasPermission,
  isBranchAuthorized,
  requireSession,
} from '@/lib/auth/session';
import {
  isCentralAccountingAuthority,
  isCeoAuthority,
  isCompanyWideManagementRole,
  isManagementRole,
  PERMISSIONS,
} from '@/lib/auth/permissions';
import {
  getRealtimeTopicForBranch,
  getRealtimeTopicForBusiness,
  getRealtimeTopicForCustomer,
  getRealtimeTopicForDepartment,
  getRealtimeTopicForRider,
} from '@/lib/events/bus';
import { handleApiError } from '@/lib/utils/format';

/**
 * Issues strictly scoped, HMAC-signed opaque Realtime Broadcast topic names
 * for the authenticated user's authorized business, branch, department, rider, or customer scope.
 * Never returns SUPABASE_SERVICE_ROLE_KEY or AUTH_SECRET.
 */
export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const sbUrl = (process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim().replace(/\/$/, '');
    const anonKey = (process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '').trim();

    if (!sbUrl || !anonKey || sbUrl.includes('[YOUR-')) {
      return NextResponse.json(
        { enabled: false, topics: [] },
        { headers: { 'Cache-Control': 'no-store, private' } }
      );
    }

    const wsUrl = sbUrl.replace(/^http/i, (m) => (m.toLowerCase() === 'https' ? 'wss' : 'ws')) + '/realtime/v1/websocket';
    const topics: string[] = [];

    if (session.portalType === 'customer' && session.customerId) {
      topics.push(getRealtimeTopicForCustomer(session.customerId));
    } else if (session.riderId) {
      topics.push(getRealtimeTopicForRider(session.riderId));
    } else if (session.businessId) {
      const authorizedBranches = getAuthorizedBranchIds(session, { allowCentralAccounting: true });
      const hasBusinessWideScope =
        authorizedBranches === 'ALL' &&
        (isCeoAuthority(session) ||
          isCentralAccountingAuthority(session) ||
          (isCompanyWideManagementRole(session) && hasPermission(session, PERMISSIONS.REPORTS_EXECUTIVE)));
      const isBranchScopedAuthority =
        isManagementRole(session.role || '') ||
        session.role === 'accountant' ||
        session.permissions.includes('accountant.portal');

      if (hasBusinessWideScope) {
        topics.push(getRealtimeTopicForBusiness(session.businessId));
      } else if (isBranchScopedAuthority) {
        if (authorizedBranches === 'ALL') {
          if (session.branchId) {
            topics.push(getRealtimeTopicForBranch(session.businessId, session.branchId));
          }
        } else {
          for (const branchId of authorizedBranches) {
            topics.push(getRealtimeTopicForBranch(session.businessId, branchId));
          }
        }
      }

      const requestedDept = new URL(req.url).searchParams.get('departmentId')?.trim() || session.departmentId || '';
      if (requestedDept) {
        const dept = (await withTenantTransaction(session.businessId, (tx) =>
          tx
            .prepare(`SELECT id, business_id, branch_id FROM departments WHERE id = ?`)
            .get(requestedDept)
        )) as { id: string; business_id: string; branch_id: string } | undefined;
        if (!dept) {
          return NextResponse.json({ error: 'Department not found' }, { status: 404 });
        }
        await assertSameBusinessOrAlert(session, String(dept.business_id), 'realtime channel department');
        if (!hasBusinessWideScope && !isBranchAuthorized(session, String(dept.branch_id), { allowCentralAccounting: true })) {
          return NextResponse.json(
            { error: 'Cross-branch department realtime subscription is prohibited.' },
            { status: 403 }
          );
        }
        await assertDepartmentAccessOrAlert(session, requestedDept, 'realtime channel subscription');
        topics.push(getRealtimeTopicForDepartment(session.businessId, requestedDept));
      }
    }

    return NextResponse.json(
      {
        enabled: topics.length > 0,
        wsUrl,
        anonKey,
        topics: Array.from(new Set(topics)),
      },
      { headers: { 'Cache-Control': 'no-store, private' } }
    );
  } catch (err) {
    return handleApiError(err);
  }
}
