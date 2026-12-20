import { NextRequest, NextResponse } from 'next/server';
import { getDb, nowIso } from '@/lib/db/client';
import { handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const token = new URL(req.url).searchParams.get('token') || '';
    if (!token) {
      return new NextResponse('Missing preference token.', { status: 400 });
    }
    const db = await getDb();
    const contact = (await db
      .prepare(`SELECT id, email, recipient_name FROM business_email_contacts WHERE unsubscribe_token = ?`)
      .get(token)) as { id: string; email: string; recipient_name: string } | undefined;

    if (!contact) {
      return new NextResponse('Invalid or expired unsubscribe link.', { status: 404 });
    }

    const now = nowIso();
    await db
      .prepare(
        `UPDATE business_email_contacts
         SET allow_product_updates = 0, allow_marketing = 0, updated_at = ?
         WHERE id = ?`
      )
      .run(now, contact.id);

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
    const body = await req.json();
    const token = String(body.token || '');
    if (!token) return NextResponse.json({ error: 'Token required' }, { status: 400 });
    const db = await getDb();
    const contact = (await db
      .prepare(`SELECT id FROM business_email_contacts WHERE unsubscribe_token = ?`)
      .get(token)) as { id: string } | undefined;
    if (!contact) return NextResponse.json({ error: 'Contact not found' }, { status: 404 });

    await db
      .prepare(
        `UPDATE business_email_contacts
         SET allow_product_updates = ?, allow_marketing = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(body.allowProductUpdates ? 1 : 0, body.allowMarketing ? 1 : 0, nowIso(), contact.id);

    return NextResponse.json({ ok: true });
  } catch (err) {
    return handleApiError(err);
  }
}
