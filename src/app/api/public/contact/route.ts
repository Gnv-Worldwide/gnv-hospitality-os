import { NextRequest, NextResponse } from 'next/server';
import { sendPublicContactEmail } from '@/lib/email/transactional-notices';
import { checkRequestRateLimit } from '@/lib/utils/rate-limit';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function POST(req: NextRequest) {
  try {
    if (!(await checkRequestRateLimit(req, 'public-contact', 10, 60_000)).allowed) {
      return NextResponse.json({ error: 'Too many contact submissions. Please wait a minute.' }, { status: 429 });
    }

    const body = await parseBoundedJson<Record<string, any>>(req, 8 * 1024);
    const senderName = String(body.name || '').trim();
    const senderEmail = String(body.email || '').trim().toLowerCase();
    const phone = String(body.phone || '').trim();
    const subject = String(body.subject || '').trim();
    const message = String(body.message || '').trim();
    const rawPurpose = String(body.purpose || 'general').trim().toLowerCase();
    const purpose: 'general' | 'support' | 'admin' =
      rawPurpose === 'support' ? 'support' : rawPurpose === 'admin' ? 'admin' : 'general';

    if (!senderName || !senderEmail.includes('@') || !subject || message.length < 10) {
      return NextResponse.json(
        { error: 'Please provide your name, a valid email address, a subject, and a message (min 10 chars).' },
        { status: 400 }
      );
    }

    const result = await sendPublicContactEmail({
      purpose,
      senderName,
      senderEmail,
      phone,
      subject,
      message,
    });

    if (!result.delivered && result.deliveryState === 'failed') {
      return NextResponse.json(
        { error: result.error || 'Unable to deliver enquiry right now. Please contact +234 9100788490 directly.' },
        { status: 502 }
      );
    }

    return NextResponse.json(
      {
        ok: true,
        deliveryState: result.deliveryState,
        channel: result.channel,
        message: 'Thank you. Your message has been routed to the HOSPITALITY OS team.',
      },
      { status: 201 }
    );
  } catch (err) {
    return handleApiError(err);
  }
}
