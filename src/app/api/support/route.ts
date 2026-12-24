import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId, nowIso } from '@/lib/db/client';
import { getCurrentSession, requireSession } from '@/lib/auth/session';
import { isManagementRole } from '@/lib/auth/permissions';
import { sendSupportTicketEmails } from '@/lib/email/transactional-notices';
import { generateRef, handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const session = await getCurrentSession(req);
    const db = await getDb();

    const [articles, announcements] = await Promise.all([
      db
        .prepare(
          `SELECT id, slug, title, category, summary, body_markdown, audience, updated_at
           FROM knowledge_base_articles WHERE is_published = 1 ORDER BY category ASC, title ASC`
        )
        .all(),
      db
        .prepare(
          `SELECT id, title, message, severity, audience, starts_at, ends_at
           FROM platform_announcements WHERE is_active = 1 ORDER BY created_at DESC LIMIT 10`
        )
        .all(),
    ]);

    let tickets: Array<Record<string, unknown>> = [];
    if (session && !session.mustChangePassword) {
      if (session.businessId && isManagementRole(session.role)) {
        tickets = (await db
          .prepare(
            `SELECT * FROM support_tickets
             WHERE business_id = ? OR user_id = ?
             ORDER BY updated_at DESC LIMIT 60`
          )
          .all(session.businessId, session.userId)) as Array<Record<string, unknown>>;
      } else {
        tickets = (await db
          .prepare(
            `SELECT * FROM support_tickets
             WHERE user_id = ?
             ORDER BY updated_at DESC LIMIT 60`
          )
          .all(session.userId)) as Array<Record<string, unknown>>;
      }

      if (tickets.length > 0) {
        const ph = tickets.map(() => '?').join(',');
        const msgs = (await db
          .prepare(`SELECT * FROM support_ticket_messages WHERE ticket_id IN (${ph}) ORDER BY created_at ASC`)
          .all(...tickets.map((t) => String(t.id)))) as Array<Record<string, unknown>>;
        const msgMap = new Map<string, Array<Record<string, unknown>>>();
        for (const m of msgs) {
          const tid = String(m.ticket_id);
          const arr = msgMap.get(tid) ?? [];
          arr.push(m);
          msgMap.set(tid, arr);
        }
        tickets = tickets.map((t) => ({ ...t, messages: msgMap.get(String(t.id)) ?? [] }));
      }
    }

    return NextResponse.json({ articles, announcements, tickets });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const body = await req.json();
    const db = await getDb();
    const now = nowIso();

    if (body.action === 'reply' && body.ticketId) {
      const ticketId = String(body.ticketId);
      const message = String(body.message || '').trim();
      if (!message) return NextResponse.json({ error: 'Reply message is required' }, { status: 400 });

      const ticket = (await db
        .prepare(`SELECT id, user_id, business_id FROM support_tickets WHERE id = ?`)
        .get(ticketId)) as { id: string; user_id: string; business_id: string | null } | undefined;
      if (!ticket) return NextResponse.json({ error: 'Ticket not found' }, { status: 404 });

      const ownsTicket =
        ticket.user_id === session.userId ||
        (ticket.business_id && ticket.business_id === session.businessId && isManagementRole(session.role));
      if (!ownsTicket && session.portalType !== 'platform_admin') {
        return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
      }

      await db
        .prepare(
          `INSERT INTO support_ticket_messages (id, ticket_id, sender_user_id, sender_name, sender_role, message, attachment_url, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          newId('smsg'),
          ticketId,
          session.userId,
          session.fullName,
          session.portalType === 'platform_admin' ? 'GNV Support' : session.role || session.portalType,
          message,
          String(body.attachmentUrl || ''),
          now
        );
      await db.prepare(`UPDATE support_tickets SET updated_at = ? WHERE id = ?`).run(now, ticketId);
      return NextResponse.json({ ok: true });
    }

    const subject = String(body.subject || '').trim();
    const message = String(body.message || '').trim();
    if (!subject || !message) {
      return NextResponse.json({ error: 'Subject and detailed description are required' }, { status: 400 });
    }

    const id = newId('tkt');
    const ref = generateRef('SUP');
    const origin =
      session.portalType === 'customer'
        ? 'customer'
        : session.riderId
          ? 'rider'
          : session.portalType === 'ceo'
            ? 'business'
            : 'staff';

    await db
      .prepare(
        `INSERT INTO support_tickets (
           id, ticket_ref, business_id, user_id, portal_origin, category, priority, subject, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`
      )
      .run(
        id,
        ref,
        session.businessId || null,
        session.userId,
        origin,
        String(body.category || 'general'),
        String(body.priority || 'normal'),
        subject,
        now,
        now
      );

    await db
      .prepare(
        `INSERT INTO support_ticket_messages (id, ticket_id, sender_user_id, sender_name, sender_role, message, attachment_url, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(newId('smsg'), id, session.userId, session.fullName, origin, message, String(body.attachmentUrl || ''), now);

    await sendSupportTicketEmails({
      ticketRef: ref,
      requesterName: session.fullName,
      requesterEmail: session.email,
      category: String(body.category || 'general'),
      priority: String(body.priority || 'normal'),
      subject,
      message,
    });

    return NextResponse.json({ ok: true, id, ticketRef: ref }, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
