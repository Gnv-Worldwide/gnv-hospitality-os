import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import {
  assertDepartmentAccessOrAlert,
  assertSameBusinessOrAlert,
  hasPermission,
  requireSession,
  requireTenantStaffSession,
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

    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);

    const companyWideAccess =
      isCompanyWideManagementRole(session) || isCentralAccountingAuthority(session);

    const { searchParams } = new URL(req.url);
    const requestedBranchId = searchParams.get('branchId')?.trim() || '';
    const requestedDeptId = searchParams.get('departmentId')?.trim() || '';

    // 1. Branch validation
    if (requestedBranchId) {
      const branch = (await db
        .prepare(`SELECT id, business_id FROM branches WHERE id = ?`)
        .get(requestedBranchId)) as { id: string; business_id: string } | undefined;
      if (!branch) {
        return NextResponse.json({ error: 'Branch not found' }, { status: 404 });
      }
      await assertSameBusinessOrAlert(session, String(branch.business_id), 'staff order stream branch');
      if (!companyWideAccess && (!session.branchId || String(branch.id) !== session.branchId)) {
        return NextResponse.json(
          { error: 'Cross-branch staff order stream access is prohibited.' },
          { status: 403 }
        );
      }
    } else if (!companyWideAccess && !session.branchId) {
      return NextResponse.json(
        { error: 'Assigned branch is required for staff order stream access.' },
        { status: 403 }
      );
    }

    let scopedBranchId: string | null = companyWideAccess
      ? requestedBranchId || null
      : session.branchId;

    // 2. Department validation: staff assigned to a department cannot override via query params
    const targetDeptId = requestedDeptId || (!isManagementRole(session.role) ? session.departmentId || '' : '');
    let scopedDepartmentId = '';

    if (targetDeptId) {
      const dept = (await db
        .prepare(`SELECT id, business_id, branch_id FROM departments WHERE id = ?`)
        .get(targetDeptId)) as { id: string; business_id: string; branch_id: string } | undefined;
      if (!dept) {
        return NextResponse.json({ error: 'Department not found' }, { status: 404 });
      }
      await assertSameBusinessOrAlert(session, String(dept.business_id), 'staff order stream department');

      if (!companyWideAccess && (!session.branchId || String(dept.branch_id) !== session.branchId)) {
        return NextResponse.json(
          { error: 'Cross-branch department stream access is prohibited.' },
          { status: 403 }
        );
      }
      if (requestedBranchId && String(dept.branch_id) !== requestedBranchId) {
        return NextResponse.json(
          { error: 'Department does not belong to the requested branch.' },
          { status: 403 }
        );
      }

      await assertDepartmentAccessOrAlert(session, targetDeptId, 'staff order stream department');
      scopedDepartmentId = String(dept.id);
      if (!scopedBranchId) {
        scopedBranchId = String(dept.branch_id);
      }
    } else if (session.departmentId && !isManagementRole(session.role)) {
      scopedDepartmentId = session.departmentId;
    }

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
