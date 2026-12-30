import { NextRequest, NextResponse } from 'next/server';
import { getDb, nowIso } from '@/lib/db/client';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const url = new URL(req.url);
    const token = url.searchParams.get('token') || '';
    const scope = (url.searchParams.get('scope') || '').trim().toLowerCase();
    if (!token) {
      return new NextResponse('Missing preference token.', { status: 400 });
    }
    const db = await getDb();

    if (scope === 'birthday') {
      let optedEmail = '';
      if (db.dialect === 'postgres') {
        const res = (await db
          .prepare(`SELECT * FROM public.public_opt_out_ceo_birthday_by_token(?)`)
          .get(token)) as { email?: string } | undefined;
        if (!res?.email) {
          return new NextResponse('Invalid or expired unsubscribe link.', { status: 404 });
        }
        optedEmail = res.email;
      } else {
        const row = (await db
          .prepare(
            `SELECT c.id AS contact_id, c.email, b.id AS business_id, b.owner_user_id
             FROM business_email_contacts c
             JOIN businesses b ON b.id = c.business_id
             JOIN users u ON u.id = b.owner_user_id
             WHERE c.unsubscribe_token = ?
               AND u.portal_type = 'ceo'
               AND (c.is_primary = 1 OR LOWER(u.email) = LOWER(c.email))
             LIMIT 1`
          )
          .get(token)) as
          | { contact_id: string; email: string; business_id: string; owner_user_id: string }
          | undefined;
        if (!row) {
          return new NextResponse('Invalid or expired unsubscribe link.', { status: 404 });
        }
        await db
          .prepare(
            `UPDATE ceo_birthday_profiles
             SET birthday_greetings_enabled = 0, updated_at = ?
             WHERE business_id = ? AND user_id = ?`
          )
          .run(nowIso(), row.business_id, row.owner_user_id);
        optedEmail = row.email;
      }

      const html = `<!DOCTYPE html><html><body style="font-family:sans-serif;padding:40px;background:#0f172a;color:#f8fafc;">
        <div style="max-width:520px;margin:auto;background:#1e293b;padding:28px;border-radius:14px;">
          <h2>Birthday Greeting Preferences Updated</h2>
          <p><strong>${optedEmail}</strong> has been opted out of automated annual CEO birthday greetings from GNV Worldwide / Hospitality OS.</p>
          <p style="color:#94a3b8;font-size:13px;">Essential subscription billing notices, licence renewals, security alerts, and product updates remain unchanged.</p>
        </div>
      </body></html>`;

      return new NextResponse(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }

    const contact = (db.dialect === 'postgres'
      ? await db
          .prepare(`SELECT * FROM public.public_update_email_preference_by_token(?, 0, 0)`)
          .get(token)
      : await db
          .prepare(`SELECT id, email, recipient_name FROM business_email_contacts WHERE unsubscribe_token = ?`)
          .get(token)) as { id: string; email: string; recipient_name: string } | undefined;

    if (!contact) {
      return new NextResponse('Invalid or expired unsubscribe link.', { status: 404 });
    }

    if (db.dialect !== 'postgres') {
      const now = nowIso();
      await db
        .prepare(
          `UPDATE business_email_contacts
           SET allow_product_updates = 0, allow_marketing = 0, updated_at = ?
           WHERE id = ?`
        )
        .run(now, contact.id);
    }

    const html = `<!DOCTYPE html><html><body style="font-family:sans-serif;padding:40px;background:#0f172a;color:#f8fafc;">
      <div style="max-width:520px;margin:auto;background:#1e293b;padding:28px;border-radius:14px;">
        <h2>Communication Preferences Updated</h2>
        <p><strong>${contact.email}</strong> has been opted out of optional HOSPITALITY OS product announcements and promotional broadcasts.</p>
        <p style="color:#94a3b8;font-size:13px;">Essential subscription billing notices, licence renewals, and security alerts remain active to protect your business account.</p>
      </div>
    </body></html>`;

    return new NextResponse(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await parseBoundedJson<Record<string, any>>(req, 8 * 1024);
    const token = String(body.token || '');
    if (!token) return NextResponse.json({ error: 'Token required' }, { status: 400 });
    const db = await getDb();
    const allowProductUpdates = body.allowProductUpdates ? 1 : 0;
    const allowMarketing = body.allowMarketing ? 1 : 0;
    const contact = (db.dialect === 'postgres'
      ? await db
          .prepare(`SELECT * FROM public.public_update_email_preference_by_token(?, ?, ?)`)
          .get(token, allowProductUpdates, allowMarketing)
      : await db
          .prepare(`SELECT id FROM business_email_contacts WHERE unsubscribe_token = ?`)
          .get(token)) as { id: string } | undefined;
    if (!contact) return NextResponse.json({ error: 'Contact not found' }, { status: 404 });

    if (db.dialect !== 'postgres') {
      await db
        .prepare(
          `UPDATE business_email_contacts
           SET allow_product_updates = ?, allow_marketing = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(allowProductUpdates, allowMarketing, nowIso(), contact.id);
    }

    return NextResponse.json({ ok: true });
  } catch (err) {
    return handleApiError(err);
  }
}
