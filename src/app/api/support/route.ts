import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { getCurrentSession, requireSession } from '@/lib/auth/session';
import { sendSupportTicketEmails } from '@/lib/email/transactional-notices';
import {
  createBusinessSupportTicket,
  getBusinessSupportWorkspace,
  reopenBusinessSupportTicket,
  replyBusinessSupportTicket,
  runWithSessionTicketScope,
} from '@/lib/domain/support';
import { checkRequestRateLimit } from '@/lib/utils/rate-limit';
import {
  assertFormDataTotalWithinLimit,
  assertMultipartPayloadWithinLimit,
  assertUploadedFilesWithinLimits,
  handleApiError,
  MAX_FILE_UPLOAD_BYTES,
  parseBoundedJson,
} from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const session = await getCurrentSession(req);
    if (!session) {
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
      return NextResponse.json({
        articles,
        announcements,
        tickets: [],
        branches: [],
        authenticated: false,
        portalPath: '/login',
      });
    }

    const workspace = await runWithSessionTicketScope(session, (tx) =>
      getBusinessSupportWorkspace(tx, session)
    );
    const portalPath =
      session.portalType === 'ceo'
        ? '/ceo'
        : session.portalType === 'platform_admin'
          ? session.portalScope === 'root_control'
            ? '/root-control'
            : session.portalScope === 'super_admin'
              ? '/super-admin'
              : '/gnv-staff'
          : '/manager';
    return NextResponse.json({ ...workspace, authenticated: true, portalPath });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const rl = await checkRequestRateLimit(req, `support-post:${session.userId}`, 30, 15 * 60_000, 'ip');
    if (!rl.allowed) {
      return NextResponse.json({ error: 'Too many support requests. Please wait a moment.' }, { status: 429 });
    }

    const contentType = req.headers.get('content-type') || '';
    let body: Record<string, unknown> = {};
    const uploadedFiles: Array<{ filename: string; mimeType: string; bytes: Buffer }> = [];

    if (contentType.includes('multipart/form-data')) {
      assertMultipartPayloadWithinLimit(req);
      const formData = await req.formData();
      const rawFiles: File[] = [];
      for (const [key, val] of formData.entries()) {
        if (val instanceof File) {
          if (val.size > 0) {
            rawFiles.push(val);
          }
        } else if (typeof val === 'string') {
          body[key] = val;
        }
      }
      if (rawFiles.length > 0) {
        assertUploadedFilesWithinLimits(
          rawFiles.map((f) => ({ size: f.size, name: f.name })),
          MAX_FILE_UPLOAD_BYTES
        );
        assertFormDataTotalWithinLimit(formData);
        for (const val of rawFiles) {
          uploadedFiles.push({
            filename: val.name || 'attachment',
            mimeType: val.type || '',
            bytes: Buffer.from(await val.arrayBuffer()),
          });
        }
      } else {
        assertFormDataTotalWithinLimit(formData);
      }
    } else {
      body = await parseBoundedJson<Record<string, unknown>>(req, 64 * 1024);
    }

    const action = String(body.action || '').trim();

    if (action === 'reply' && body.ticketId) {
      const res = await runWithSessionTicketScope(session, (tx) =>
        replyBusinessSupportTicket(tx, session, {
          ticketId: String(body.ticketId),
          message: String(body.message || ''),
          files: uploadedFiles,
        })
      );
      return NextResponse.json(res);
    }

    if (action === 'reopen' && body.ticketId) {
      const res = await runWithSessionTicketScope(session, (tx) =>
        reopenBusinessSupportTicket(tx, session, {
          ticketId: String(body.ticketId),
          reason: String(body.reason || ''),
        })
      );
      return NextResponse.json(res);
    }

    const created = await runWithSessionTicketScope(session, (tx) =>
      createBusinessSupportTicket(tx, session, {
        subject: String(body.subject || ''),
        message: String(body.message || ''),
        category: body.category ? String(body.category) : undefined,
        priority: body.priority ? String(body.priority) : undefined,
        severity: body.severity ? String(body.severity) : undefined,
        branchId: body.branchId ? String(body.branchId) : null,
        clientTxId: body.clientTxId ? String(body.clientTxId) : null,
        files: uploadedFiles,
      })
    );

    if (!created.idempotentReplay) {
      await sendSupportTicketEmails({
        ticketRef: created.ticketRef,
        requesterName: session.fullName,
        requesterEmail: session.email,
        category: created.category,
        priority: created.priority,
        subject: String(body.subject || '').trim(),
        message: String(body.message || '').trim(),
      });
    }

    return NextResponse.json(created, { status: created.idempotentReplay ? 200 : 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
