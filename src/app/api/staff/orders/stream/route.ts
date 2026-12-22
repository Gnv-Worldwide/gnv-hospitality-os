import { NextRequest } from 'next/server';
import { getDb } from '@/lib/db/client';
import { requireSession, requireTenantStaffSession } from '@/lib/auth/session';
import { subscribeBusinessEvents } from '@/lib/events/bus';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError } from '@/lib/utils/format';

export const dynamic = 'force-dynamic';

/**
 * Department-scoped Server-Sent Events stream for Kitchen, Bar, Reception, and Staff POS portals.
 * Filters platform events strictly by authenticated businessId and optional departmentId.
 */
export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);
    const departmentId = new URL(req.url).searchParams.get('departmentId') || session.departmentId || '';

    const encoder = new TextEncoder();
    let unsubscribe: (() => void) | null = null;
    let heartbeat: ReturnType<typeof setInterval> | null = null;

    const stream = new ReadableStream({
      start(controller) {
        const send = (event: string, data: unknown) => {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        };

        send('connected', {
          businessId: session.businessId,
          departmentId,
          timestamp: new Date().toISOString(),
        });

        unsubscribe = subscribeBusinessEvents(session.businessId, (ev) => {
          if (departmentId && ev.departmentId && ev.departmentId !== departmentId) {
            return;
          }
          try {
            send('department_event', ev);
          } catch {
            // stream closed
          }
        });

        heartbeat = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(`: keepalive\n\n`));
          } catch {
            // stream closed
          }
        }, 25_000);
      },
      cancel() {
        if (unsubscribe) unsubscribe();
        if (heartbeat) clearInterval(heartbeat);
      },
    });

    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      },
    });
  } catch (err) {
    return handleApiError(err);
  }
}
