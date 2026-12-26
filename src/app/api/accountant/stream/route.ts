import { NextRequest, NextResponse } from 'next/server';
import { withTenantTransaction } from '@/lib/db/client';
import {
  assertSameBusinessOrAlert,
  requireAccountantSession,
  requireSession,
  resolveScopedBranchFilter,
} from '@/lib/auth/session';
import { isCentralAccountingAuthority } from '@/lib/auth/permissions';
import { subscribeBusinessEvents } from '@/lib/events/bus';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError } from '@/lib/utils/format';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireAccountantSession(rawSession);
    const centralAccess = isCentralAccountingAuthority(session);

    const { searchParams } = new URL(req.url);
    const requestedBranchId = searchParams.get('branchId')?.trim() || null;

    const { scopedBranchId, allowedSet } = await withTenantTransaction(
      session.businessId,
      async (db) => {
        await assertSubscriptionAccess(db, session.businessId);
        const scope = await resolveScopedBranchFilter(
          session,
          requestedBranchId,
          'subscribe accountant stream',
          { allowCentralAccounting: centralAccess, tx: db }
        );
        return {
          scopedBranchId:
            requestedBranchId ||
            (scope.allBranches ? null : scope.branchIds.length === 1 ? scope.branchIds[0] : null),
          allowedSet: scope.allBranches ? null : new Set(scope.branchIds),
        };
      }
    );
    void assertSameBusinessOrAlert;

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
          timestamp: new Date().toISOString(),
        });

        unsubscribe = subscribeBusinessEvents(session.businessId, (ev) => {
          if (allowedSet && (!ev.branchId || !allowedSet.has(ev.branchId))) {
            return;
          }
          send('financial_event', ev);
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
        }, 20_000);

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
