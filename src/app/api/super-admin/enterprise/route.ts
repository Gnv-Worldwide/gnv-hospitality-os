import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId, nowIso } from '@/lib/db/client';
import { requirePlatformAdminSession, requireSession } from '@/lib/auth/session';
import { recordAuditLog } from '@/lib/domain/audit';
import { handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    requirePlatformAdminSession(rawSession);
    const db = await getDb();

    const [tickets, articles, announcements, businesses] = await Promise.all([
      db
        .prepare(
          `SELECT t.*, b.name AS business_name, u.full_name AS reporter_name, u.email AS reporter_email
           FROM support_tickets t
           LEFT JOIN businesses b ON b.id = t.business_id
           JOIN users u ON u.id = t.user_id
           ORDER BY t.updated_at DESC LIMIT 100`
        )
        .all(),
      db.prepare(`SELECT * FROM knowledge_base_articles ORDER BY category ASC, title ASC`).all(),
      db.prepare(`SELECT * FROM platform_announcements ORDER BY created_at DESC LIMIT 40`).all(),
      db
        .prepare(
          `SELECT id, name, slug, category, status, verification_status, is_marketplace_published
           FROM businesses
           WHERE COALESCE(status, 'active') != 'archived'
           ORDER BY created_at DESC LIMIT 100`
        )
        .all(),
    ]);

    return NextResponse.json({ tickets, articles, announcements, businesses });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const admin = requirePlatformAdminSession(rawSession);
    const body = await req.json();
    const db = await getDb();
    const now = nowIso();
    const kind = String(body.kind || '');

    if (kind === 'announcement') {
      const title = String(body.title || '').trim();
      const message = String(body.message || '').trim();
      if (!title || !message) return NextResponse.json({ error: 'Title and message required' }, { status: 400 });
      const id = newId('ann');
      await db
        .prepare(
          `INSERT INTO platform_announcements (id, title, message, severity, audience, is_active, starts_at, created_by_user_id, created_at)
           VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`
        )
        .run(id, title, message, String(body.severity || 'info'), String(body.audience || 'all'), now, admin.userId, now);
      return NextResponse.json({ ok: true, id }, { status: 201 });
    }

    if (kind === 'kb_article') {
      const title = String(body.title || '').trim();
      const slug = String(body.slug || '').trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-');
      const bodyMd = String(body.bodyMarkdown || '').trim();
      if (!title || !slug || !bodyMd) return NextResponse.json({ error: 'Title, slug and body required' }, { status: 400 });
      const id = newId('kb');
      await db
        .prepare(
          `INSERT INTO knowledge_base_articles (id, slug, title, category, summary, body_markdown, audience, is_published, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
           ON CONFLICT (slug) DO UPDATE SET title = EXCLUDED.title, summary = EXCLUDED.summary, body_markdown = EXCLUDED.body_markdown, updated_at = EXCLUDED.updated_at`
        )
        .run(id, slug, title, String(body.category || 'Operations'), String(body.summary || ''), bodyMd, String(body.audience || 'all'), now, now);
      return NextResponse.json({ ok: true, id, slug }, { status: 201 });
    }

    return NextResponse.json({ error: 'Unknown enterprise admin action' }, { status: 400 });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const admin = requirePlatformAdminSession(rawSession);
    const body = await req.json();
    const db = await getDb();
    const now = nowIso();
    const kind = String(body.kind || '');

    if (kind === 'ticket_status') {
      const ticketId = String(body.ticketId || '');
      const status = String(body.status || 'in_progress');
      await db
        .prepare(
          `UPDATE support_tickets SET status = ?, resolution_notes = COALESCE(?, resolution_notes), assigned_to_user_id = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(status, body.resolutionNotes ?? null, admin.userId, now, ticketId);

      if (body.replyMessage && String(body.replyMessage).trim()) {
        await db
          .prepare(
            `INSERT INTO support_ticket_messages (id, ticket_id, sender_user_id, sender_name, sender_role, message, created_at)
             VALUES (?, ?, ?, ?, 'GNV Support', ?, ?)`
          )
          .run(newId('smsg'), ticketId, admin.userId, admin.fullName, String(body.replyMessage).trim(), now);
      }
      return NextResponse.json({ ok: true, status });
    }

    if (kind === 'business_verification') {
      const businessId = String(body.businessId || '');
      const verificationStatus = String(body.verificationStatus || 'verified');
      const isPublished = body.isMarketplacePublished !== undefined ? (body.isMarketplacePublished ? 1 : 0) : 1;
      await db
        .prepare(
          `UPDATE businesses SET verification_status = ?, is_marketplace_published = ?, updated_at = ? WHERE id = ?`
        )
        .run(verificationStatus, isPublished, now, businessId);
      await recordAuditLog(db, {
        businessId,
        actorUserId: admin.userId,
        actorName: admin.fullName,
        action: 'business_marketplace_verification_updated',
        entityType: 'business',
        entityId: businessId,
        newValue: { verificationStatus, isPublished },
      });
      return NextResponse.json({ ok: true, verificationStatus, isMarketplacePublished: Boolean(isPublished) });
    }

    return NextResponse.json({ error: 'Unknown admin patch kind' }, { status: 400 });
  } catch (err) {
    return handleApiError(err);
  }
}
