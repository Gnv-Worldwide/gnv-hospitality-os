import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { getDb, withPlatformAdminTransaction } from '@/lib/db/client';
import { processEmailWebhookEvent } from '@/lib/email/centre';
import { DEFAULT_WEBHOOK_MAX_BODY_BYTES, handleApiError, readBoundedRawBody } from '@/lib/utils/format';

const PLACEHOLDER_PREFIXES = ['replace-with-', 'paste-your-', 'changeme', 'example-'];
const SVIX_TOLERANCE_SECONDS = 300; // 5-minute replay window per Svix standard

function isConfiguredSecret(secret: string | undefined): secret is string {
  if (!secret) return false;
  const trimmed = secret.trim();
  if (trimmed.length < 10) return false;
  const lower = trimmed.toLowerCase();
  if (PLACEHOLDER_PREFIXES.some((p) => lower.startsWith(p)) || lower.includes('[your-')) {
    return false;
  }
  return true;
}

function decodeResendSigningKey(secret: string): Buffer | null {
  if (!isConfiguredSecret(secret)) return null;
  const trimmed = secret.trim();
  const cleanSecret = trimmed.startsWith('whsec_') ? trimmed.slice(6) : trimmed;
  if (!cleanSecret) return null;
  const keyBuf = Buffer.from(cleanSecret, 'base64');
  if (keyBuf.length < 16) return null;
  return keyBuf;
}

function timingSafeEqualUtf8(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifyResendSvixSignature(rawBody: string, req: NextRequest, keyBuf: Buffer): boolean {
  const svixId = req.headers.get('svix-id')?.trim();
  const svixTs = req.headers.get('svix-timestamp')?.trim();
  const svixSig = req.headers.get('svix-signature')?.trim();
  if (!svixId || !svixTs || !svixSig || !/^\d+$/.test(svixTs)) {
    return false;
  }

  const tsSec = Number(svixTs);
  if (!Number.isSafeInteger(tsSec)) {
    return false;
  }
  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - tsSec) > SVIX_TOLERANCE_SECONDS) {
    return false;
  }

  const signedPayload = `${svixId}.${svixTs}.${rawBody}`;
  const expected = crypto.createHmac('sha256', keyBuf).update(signedPayload).digest('base64');

  const sigTokens = svixSig
    .split(/\s+/)
    .filter((part) => part.startsWith('v1,'))
    .map((part) => part.slice(3))
    .filter(Boolean);

  return sigTokens.some((tok) => timingSafeEqualUtf8(tok, expected));
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ provider: string }> }
) {
  try {
    const { provider } = await context.params;
    const normalizedProvider = provider.trim().toLowerCase();
    const rawBody = await readBoundedRawBody(req, DEFAULT_WEBHOOK_MAX_BODY_BYTES);
    let externalEventId: string | undefined;

    if (normalizedProvider === 'resend') {
      const keyBuf = decodeResendSigningKey(process.env.RESEND_WEBHOOK_SECRET || '');
      if (!keyBuf) {
        return NextResponse.json(
          { error: 'Resend webhook signing secret is not configured.' },
          { status: 503 }
        );
      }
      if (!verifyResendSvixSignature(rawBody, req, keyBuf)) {
        return NextResponse.json({ error: 'Invalid or expired Resend webhook signature.' }, { status: 401 });
      }
      externalEventId = req.headers.get('svix-id')?.trim() || undefined;
    } else {
      const genericWebhookSecret = process.env.EMAIL_WEBHOOK_SECRET;
      if (!isConfiguredSecret(genericWebhookSecret)) {
        return NextResponse.json(
          { error: 'Email webhook signing secret is not configured.' },
          { status: 503 }
        );
      }
      const hdr = (req.headers.get('x-gnv-email-webhook-secret') || '').trim();
      if (!hdr || !timingSafeEqualUtf8(hdr, genericWebhookSecret.trim())) {
        return NextResponse.json({ error: 'Invalid email webhook secret.' }, { status: 401 });
      }
    }

    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(rawBody || '{}') as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON webhook payload.' }, { status: 400 });
    }
    const dataObj = (payload.data && typeof payload.data === 'object' ? payload.data : payload) as Record<
      string,
      unknown
    >;

    const eventType = String(payload.type || payload.event || dataObj.event || '').trim();
    if (!eventType) {
      return NextResponse.json({ error: 'Webhook event type is required.' }, { status: 400 });
    }
    const providerMessageId = String(
      dataObj.email_id || dataObj.messageId || dataObj.id || payload.messageId || ''
    ).trim();
    const toVal = Array.isArray(dataObj.to) ? dataObj.to[0] : dataObj.to || dataObj.recipient || '';
    const recipientEmail = String(toVal || '');
    const reason = String(
      (dataObj.bounce as Record<string, unknown> | undefined)?.message ||
        dataObj.reason ||
        payload.reason ||
        ''
    );

    const db = await getDb();
    const res =
      db.dialect === 'postgres'
        ? await withPlatformAdminTransaction('gnv_email_webhook', (tx) =>
            processEmailWebhookEvent(tx, {
              provider: normalizedProvider,
              eventType,
              externalEventId,
              providerMessageId,
              recipientEmail,
              reason,
              payload,
            })
          )
        : await processEmailWebhookEvent(db, {
            provider: normalizedProvider,
            eventType,
            externalEventId,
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
