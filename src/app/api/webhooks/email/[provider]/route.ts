import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { processEmailWebhookEvent } from '@/lib/email/centre';
import { handleApiError } from '@/lib/utils/format';

function verifyResendSvixSignature(rawBody: string, req: NextRequest, secret: string): boolean {
  const svixId = req.headers.get('svix-id');
  const svixTs = req.headers.get('svix-timestamp');
  const svixSig = req.headers.get('svix-signature');
  if (!svixId || !svixTs || !svixSig) return false;

  const cleanSecret = secret.startsWith('whsec_') ? secret.slice(6) : secret;
  const keyBuf = Buffer.from(cleanSecret, 'base64');
  const signedPayload = `${svixId}.${svixTs}.${rawBody}`;
  const expected = crypto.createHmac('sha256', keyBuf).update(signedPayload).digest('base64');

  const sigTokens = svixSig.split(' ').map((part) => part.split(',')[1]).filter(Boolean);
  return sigTokens.some((tok) => {
    try {
      return crypto.timingSafeEqual(Buffer.from(tok), Buffer.from(expected));
    } catch {
      return false;
    }
  });
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ provider: string }> }
) {
  try {
    const { provider } = await context.params;
    const rawBody = await req.text();

    const resendWebhookSecret = process.env.RESEND_WEBHOOK_SECRET?.trim();
    if (provider === 'resend' && resendWebhookSecret) {
      if (!verifyResendSvixSignature(rawBody, req, resendWebhookSecret)) {
        return NextResponse.json({ error: 'Invalid Resend webhook signature' }, { status: 401 });
      }
    } else if (process.env.EMAIL_WEBHOOK_SECRET?.trim()) {
      const hdr = req.headers.get('x-gnv-email-webhook-secret') || '';
      if (hdr !== process.env.EMAIL_WEBHOOK_SECRET.trim()) {
        return NextResponse.json({ error: 'Invalid email webhook secret' }, { status: 401 });
      }
    }

    const payload = JSON.parse(rawBody || '{}') as Record<string, unknown>;
    const dataObj = (payload.data && typeof payload.data === 'object' ? payload.data : payload) as Record<
      string,
      unknown
    >;

    const eventType = String(payload.type || payload.event || dataObj.event || '');
    const providerMessageId = String(
      dataObj.email_id || dataObj.messageId || dataObj.id || payload.messageId || ''
    );
    const toVal = Array.isArray(dataObj.to) ? dataObj.to[0] : dataObj.to || dataObj.recipient || '';
    const recipientEmail = String(toVal || '');
    const reason = String(
      (dataObj.bounce as Record<string, unknown> | undefined)?.message ||
        dataObj.reason ||
        payload.reason ||
        ''
    );

    const db = await getDb();
    const res = await processEmailWebhookEvent(db, {
      provider,
      eventType,
      providerMessageId,
      recipientEmail,
      reason,
      payload,
    });

    return NextResponse.json({ ok: true, ...res });
  } catch (err) {
    return handleApiError(err);
  }
}
