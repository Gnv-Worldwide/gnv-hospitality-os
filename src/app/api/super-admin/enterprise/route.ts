import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId, nowIso, withPlatformAdminTransaction } from '@/lib/db/client';
import {
  buildSqlBusinessScopeFilter,
  getSpecialistScopedBusinessIds,
  PLATFORM_PERMISSIONS,
  requirePlatformPermission,
} from '@/lib/auth/platform-rbac';
import { requireSession } from '@/lib/auth/session';
import { recordAuditLog } from '@/lib/domain/audit';
import { reviewBusinessVerification, type BusinessVerificationStatus } from '@/lib/domain/business-verification';
import { executePlatformTicketAction } from '@/lib/domain/platform-governance';
import { canPlatformCallerAccessTicket } from '@/lib/domain/support';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const db = await getDb();

    const load = async (exec: typeof db) => {
      const { authority } = await requirePlatformPermission(rawSession, PLATFORM_PERMISSIONS.SUPPORT_TICKET_VIEW, {
        db: exec,
      });
      const canViewBusinesses = authority.permissionsSet.has(PLATFORM_PERMISSIONS.BUSINESS_VIEW) || authority.isRootAdmin;
      const allowedBusinessIds = getSpecialistScopedBusinessIds(authority);
      const fBiz = buildSqlBusinessScopeFilter('id', allowedBusinessIds);

      const [rawTickets, articles, announcements, businesses] = await Promise.all([
        exec
          .prepare(
            `SELECT t.*, b.name AS business_name, u.full_name AS reporter_name, u.email AS reporter_email
             FROM support_tickets t
             LEFT JOIN businesses b ON b.id = t.business_id
             JOIN users u ON u.id = t.user_id
             ORDER BY t.updated_at DESC LIMIT 100`
          )
          .all() as Promise<Array<Record<string, unknown>>>,
        exec.prepare(`SELECT * FROM knowledge_base_articles ORDER BY category ASC, title ASC`).all(),
        exec.prepare(`SELECT * FROM platform_announcements ORDER BY created_at DESC LIMIT 40`).all(),
        canViewBusinesses
          ? exec
              .prepare(
                `SELECT id, name, slug, category, status, verification_status, is_marketplace_published
                 FROM businesses
                 WHERE COALESCE(status, 'active') != 'archived' ${fBiz.clause}
                 ORDER BY created_at DESC LIMIT 100`
              )
              .all(...fBiz.args)
          : Promise.resolve([]),
      ]);

      const tickets = rawTickets.filter(
        (t) =>
          canPlatformCallerAccessTicket(authority, t) &&
          (!allowedBusinessIds || (t.business_id && allowedBusinessIds.includes(String(t.business_id))))
      );
      return { tickets, articles, announcements, businesses };
    };

    const payload =
      db.dialect === 'postgres' ? await withPlatformAdminTransaction(rawSession.userId, load) : await load(db);
    return NextResponse.json(payload);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const db = await getDb();
    const { session: admin } = await requirePlatformPermission(
      rawSession,
      PLATFORM_PERMISSIONS.SUPPORT_KB_MANAGE,
      { db }
    );
    const body = await parseBoundedJson<Record<string, any>>(req, 32 * 1024);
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
    const body = await parseBoundedJson<Record<string, any>>(req, 32 * 1024);
    const db = await getDb();
    const now = nowIso();
    const kind = String(body.kind || '');

    const runWrite = async (exec: typeof db) => {
      if (kind === 'ticket_status') {
        const { authority } = await requirePlatformPermission(
          rawSession,
          PLATFORM_PERMISSIONS.SUPPORT_TICKET_RESOLVE,
          { db: exec }
        );
        const ticketId = String(body.ticketId || '');
        const status = String(body.status || 'in_progress');
        if (body.replyMessage && String(body.replyMessage).trim()) {
          await executePlatformTicketAction(
            authority,
            { action: 'reply', ticketId, message: String(body.replyMessage).trim() },
            exec
          );
        }
        const res = await executePlatformTicketAction(
          authority,
          {
            action: 'update_status',
            ticketId,
            status,
            resolutionNotes: body.resolutionNotes ? String(body.resolutionNotes) : undefined,
          },
          exec
        );
        return NextResponse.json(res);
      }

      if (kind === 'business_verification') {
        const businessId = String(body.businessId || '');
        const { session: admin } = await requirePlatformPermission(
          rawSession,
          PLATFORM_PERMISSIONS.BUSINESS_VERIFY,
          { db: exec, targetBusinessId: businessId }
        );
        const verificationStatus = String(body.verificationStatus || 'verified') as BusinessVerificationStatus;
        const result = await reviewBusinessVerification(exec, {
          businessId,
          verificationStatus,
          isMarketplacePublished:
            body.isMarketplacePublished !== undefined ? Boolean(body.isMarketplacePublished) : undefined,
          reason: body.reason ? String(body.reason) : undefined,
          notes: body.notes ? String(body.notes) : undefined,
          reviewerUserId: admin.userId,
          reviewerName: admin.fullName,
        });
        return NextResponse.json(result);
      }

      return NextResponse.json({ error: 'Unknown admin patch kind' }, { status: 400 });
    };

    return db.dialect === 'postgres'
      ? await withPlatformAdminTransaction(rawSession.userId, runWrite)
      : await runWrite(db);
  } catch (err) {
    return handleApiError(err);
  }
}
