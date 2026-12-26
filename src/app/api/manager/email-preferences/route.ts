import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { newId, nowIso, withTenantTransaction } from '@/lib/db/client';
import { requireManagementSession, requirePermission, requireSession } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { recordAuditLog } from '@/lib/domain/audit';
import { syncBusinessEmailDirectory } from '@/lib/email/centre';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const raw = await requireSession(req);
    const session = requireManagementSession(raw);
    const payload = await withTenantTransaction(session.businessId, async (tx) => {
      await syncBusinessEmailDirectory(tx, session.businessId);

      const contacts = await tx
        .prepare(
          `SELECT id, email, recipient_name, is_primary, email_verified,
                  allow_essential_notices, allow_security_notices, allow_product_updates, allow_marketing,
                  suppressed, suppression_reason, last_delivered_at, created_at
           FROM business_email_contacts
           WHERE business_id = ?
           ORDER BY is_primary DESC, created_at ASC`
        )
        .all(session.businessId);

      const recentLogs = await tx
        .prepare(
          `SELECT id, category, recipient_email, subject, status, created_at, delivered_at
           FROM email_delivery_logs
           WHERE business_id = ?
           ORDER BY created_at DESC LIMIT 20`
        )
        .all(session.businessId);

      return { contacts, recentLogs };
    });

    return NextResponse.json(payload);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const raw = await requireSession(req);
    const session = requireManagementSession(raw);
    requirePermission(session, PERMISSIONS.BUSINESS_SETTINGS_MANAGE);

    const body = await parseBoundedJson<Record<string, any>>(req, 16 * 1024);
    const action = String(body.action || 'update_preferences');
    const now = nowIso();

    const outcome = await withTenantTransaction(session.businessId, async (tx) => {
      if (action === 'add_recipient') {
        const email = String(body.email || '').trim().toLowerCase();
        const recipientName = String(body.recipientName || '').trim() || 'Additional Recipient';
        if (!email || !email.includes('@')) {
          return { status: 400 as const, body: { error: 'Valid email address is required' } };
        }
        const existing = await tx
          .prepare(`SELECT id FROM business_email_contacts WHERE business_id = ? AND LOWER(email) = ?`)
          .get(session.businessId, email);
        if (existing) {
          return { status: 409 as const, body: { error: 'This email address is already registered for your business.' } };
        }
        const id = newId('bec');
        await tx
          .prepare(
            `INSERT INTO business_email_contacts
             (id, business_id, email, recipient_name, is_primary, email_verified, allow_essential_notices, allow_security_notices, allow_product_updates, allow_marketing, suppressed, unsubscribe_token, created_at, updated_at)
             VALUES (?, ?, ?, ?, 0, 1, 1, 1, ?, ?, 0, ?, ?, ?)`
          )
          .run(
            id,
            session.businessId,
            email,
            recipientName,
            body.allowProductUpdates === false ? 0 : 1,
            body.allowMarketing === false ? 0 : 1,
            `unsub_${crypto.randomBytes(16).toString('hex')}`,
            now,
            now
          );

        await recordAuditLog(tx, {
          businessId: session.businessId,
          actorUserId: session.userId,
          actorName: session.fullName,
          action: 'email_recipient_added',
          entityType: 'business_email_contact',
          entityId: id,
          newValue: { email, recipientName },
        });

        return { status: 201 as const, body: { ok: true, id } };
      }

      if (action === 'remove_recipient') {
        const contactId = String(body.contactId || '');
        await tx
          .prepare(`DELETE FROM business_email_contacts WHERE id = ? AND business_id = ? AND is_primary = 0`)
          .run(contactId, session.businessId);
        return { status: 200 as const, body: { ok: true } };
      }

      const contactId = body.contactId ? String(body.contactId) : null;
      const allowProductUpdates = body.allowProductUpdates !== false ? 1 : 0;
      const allowMarketing = body.allowMarketing !== false ? 1 : 0;

      if (contactId) {
        await tx
          .prepare(
            `UPDATE business_email_contacts
             SET allow_product_updates = ?, allow_marketing = ?, allow_essential_notices = 1, allow_security_notices = 1, updated_at = ?
             WHERE id = ? AND business_id = ?`
          )
          .run(allowProductUpdates, allowMarketing, now, contactId, session.businessId);
      } else {
        await tx
          .prepare(
            `UPDATE business_email_contacts
             SET allow_product_updates = ?, allow_marketing = ?, allow_essential_notices = 1, allow_security_notices = 1, updated_at = ?
             WHERE business_id = ?`
          )
          .run(allowProductUpdates, allowMarketing, now, session.businessId);
      }

      await recordAuditLog(tx, {
        businessId: session.businessId,
        actorUserId: session.userId,
        actorName: session.fullName,
        action: 'email_preferences_updated',
        entityType: 'business_email_contact',
        entityId: contactId || session.businessId,
        newValue: { allowProductUpdates: Boolean(allowProductUpdates), allowMarketing: Boolean(allowMarketing) },
      });

      return { status: 200 as const, body: { ok: true } };
    });

    return NextResponse.json(outcome.body, { status: outcome.status });
  } catch (err) {
    return handleApiError(err);
  }
}
