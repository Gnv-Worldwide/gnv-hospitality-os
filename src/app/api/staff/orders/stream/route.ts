import { NextRequest, NextResponse } from 'next/server';
import { withTenantTransaction } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  assertDepartmentAccessOrAlert,
  assertSameBusinessOrAlert,
  getAuthorizedBranchIds,
  hasPermission,
  isBranchAuthorized,
  requireSession,
  requireTenantStaffSession,
  resolveScopedBranchFilter,
} from '@/lib/auth/session';
import {
  isCentralAccountingAuthority,
  isCompanyWideManagementRole,
  isManagementRole,
  PERMISSIONS,
} from '@/lib/auth/permissions';
import { subscribeBusinessEvents } from '@/lib/events/bus';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError } from '@/lib/utils/format';

export const dynamic = 'force-dynamic';

/**
 * Department- and branch-scoped Server-Sent Events stream for Kitchen, Bar, Reception, and Staff POS portals.
 * Enforces business, branch, permission, and department isolation on connect and per emitted event.
 */
export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);

    const canSubscribeOrders =
      hasPermission(session, PERMISSIONS.POS_ORDERS_VIEW) ||
      hasPermission(session, PERMISSIONS.POS_ORDERS_MANAGE) ||
      hasPermission(session, PERMISSIONS.ROOMS_VIEW) ||
      hasPermission(session, PERMISSIONS.REPORTS_DEPARTMENT) ||
      hasPermission(session, PERMISSIONS.REPORTS_EXECUTIVE);
    if (!canSubscribeOrders) {
      return NextResponse.json(
        { error: 'Missing required order or department visibility permission.' },
        { status: 403 }
      );
    }

    const { searchParams } = new URL(req.url);
    const requestedBranchId = searchParams.get('branchId')?.trim() || '';
    const requestedDeptId = searchParams.get('departmentId')?.trim() || '';
    const companyWideAccess =
      isCompanyWideManagementRole(session) || isCentralAccountingAuthority(session);

    const streamScope = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);

      // 1. Branch validation (respects delegatedBranchIds)
      const branchScope = await resolveScopedBranchFilter(
        session,
        requestedBranchId || null,
        'staff order stream branch',
        { allowCentralAccounting: companyWideAccess, tx }
      );
      const allowedBranchSet = branchScope.allBranches ? null : new Set(branchScope.branchIds);
      let resolvedBranchId: string | null = requestedBranchId
        ? requestedBranchId
        : branchScope.branchIds.length === 1
        ? branchScope.branchIds[0]
        : null;

      // 2. Department validation: staff assigned to a department cannot override via query params
      const targetDeptId = requestedDeptId || (!isManagementRole(session.role) ? session.departmentId || '' : '');
      let resolvedDepartmentId = '';

      if (targetDeptId) {
        const dept = (await tx
          .prepare(`SELECT id, business_id, branch_id FROM departments WHERE id = ?`)
          .get(targetDeptId)) as { id: string; business_id: string; branch_id: string } | undefined;
        if (!dept) {
          return { errorStatus: 404 as const, error: 'Department not found' };
        }
        await assertSameBusinessOrAlert(session, String(dept.business_id), 'staff order stream department');

        if (!companyWideAccess && !isBranchAuthorized(session, String(dept.branch_id), { allowCentralAccounting: true })) {
          await assertBranchAccessOrAlert(session, String(dept.branch_id), 'staff order stream department', { tx });
        }
        if (requestedBranchId && String(dept.branch_id) !== requestedBranchId) {
          return { errorStatus: 403 as const, error: 'Department does not belong to the requested branch.' };
        }

        await assertDepartmentAccessOrAlert(session, targetDeptId, 'staff order stream department');
        resolvedDepartmentId = String(dept.id);
        if (!resolvedBranchId && (!allowedBranchSet || allowedBranchSet.size <= 1)) {
          resolvedBranchId = String(dept.branch_id);
        }
      } else if (session.departmentId && !isManagementRole(session.role)) {
        resolvedDepartmentId = session.departmentId;
      }

      return { allowedBranchSet, resolvedBranchId, resolvedDepartmentId };
    });

    if ('errorStatus' in streamScope && streamScope.errorStatus) {
      return NextResponse.json({ error: streamScope.error }, { status: streamScope.errorStatus });
    }
    const {
      allowedBranchSet,
      resolvedBranchId: scopedBranchId,
      resolvedDepartmentId: scopedDepartmentId,
    } = streamScope as {
      allowedBranchSet: Set<string> | null;
      resolvedBranchId: string | null;
      resolvedDepartmentId: string;
    };
    void getAuthorizedBranchIds;

    const encoder = new TextEncoder();
    let unsubscribe: (() => void) | null = null;
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    let cleanedUp = false;
    let eventSeq = 0;

    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (unsubscribe) {
        unsubscribe();
        unsubscribe = null;
      }
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
    };

    const stream = new ReadableStream({
      start(controller) {
        const send = (event: string, data: unknown) => {
          if (cleanedUp || req.signal?.aborted) {
            cleanup();
            return;
          }
          eventSeq += 1;
          try {
            controller.enqueue(
              encoder.encode(`id: ${Date.now()}-${eventSeq}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
            );
          } catch {
            cleanup();
          }
        };

        send('connected', {
          businessId: session.businessId,
          branchId: scopedBranchId,
          departmentId: scopedDepartmentId || null,
          timestamp: new Date().toISOString(),
        });

        unsubscribe = subscribeBusinessEvents(session.businessId, (ev) => {
          if (ev.businessId !== session.businessId) return;
          if (allowedBranchSet && (!ev.branchId || !allowedBranchSet.has(ev.branchId))) return;
          if (scopedBranchId && ev.branchId !== scopedBranchId) return;
          if (scopedDepartmentId && ev.departmentId !== scopedDepartmentId) return;
          send('department_event', ev);
        });

        heartbeat = setInterval(() => {
          if (cleanedUp || req.signal?.aborted) {
            cleanup();
            return;
          }
          try {
            controller.enqueue(encoder.encode(`: keepalive\n\n`));
          } catch {
            cleanup();
          }
        }, 25_000);

        req.signal?.addEventListener('abort', cleanup, { once: true });
      },
      cancel() {
        cleanup();
      },
    });

    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-store, no-transform',
        'X-Accel-Buffering': 'no',
        Connection: 'keep-alive',
      },
    });
  } catch (err) {
    return handleApiError(err);
  }
}
