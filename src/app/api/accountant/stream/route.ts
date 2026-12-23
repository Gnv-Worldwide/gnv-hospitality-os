import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import {
  assertSameBusinessOrAlert,
  requireAccountantSession,
  requireSession,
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

    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);

    const { searchParams } = new URL(req.url);
    const requestedBranchId = searchParams.get('branchId')?.trim() || null;

    if (!centralAccess) {
      if (!session.branchId) {
        return NextResponse.json(
          { error: 'Assigned branch is required to subscribe to financial events.' },
          { status: 403 }
        );
      }
      if (requestedBranchId && requestedBranchId !== session.branchId) {
        const foreignBranch = (await db
          .prepare(`SELECT id, business_id FROM branches WHERE id = ?`)
          .get(requestedBranchId)) as { id: string; business_id: string } | undefined;
        if (foreignBranch && foreignBranch.business_id !== session.businessId) {
          await assertSameBusinessOrAlert(
            session,
            String(foreignBranch.business_id),
            'subscribe cross-business accountant stream'
          );
        }
        return NextResponse.json(
          { error: 'Cross-branch financial event stream access is prohibited for branch-scoped roles.' },
          { status: 403 }
        );
      }
    } else if (requestedBranchId) {
      const targetBranch = (await db
        .prepare(`SELECT id, business_id FROM branches WHERE id = ?`)
        .get(requestedBranchId)) as { id: string; business_id: string } | undefined;
      if (!targetBranch) {
        return NextResponse.json({ error: 'Branch not found' }, { status: 404 });
      }
      await assertSameBusinessOrAlert(
        session,
        String(targetBranch.business_id),
        'subscribe accountant stream branch'
      );
    }

    const scopedBranchId = centralAccess ? requestedBranchId : session.branchId;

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
          if (scopedBranchId && ev.branchId !== scopedBranchId) {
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
