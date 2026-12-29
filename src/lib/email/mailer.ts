import nodemailer from 'nodemailer';
import { getBrandContactConfig } from '@/lib/config/brand-contact';

export interface EmailAttachmentInput {
  filename: string;
  contentBase64?: string;
  path?: string;
  contentType?: string;
}

export interface EmailAuditContext {
  businessId?: string | null;
  subscriptionId?: string | null;
  category?: 'platform_updates' | 'maintenance' | 'announcements' | 'general' | 'subscription';
  recipientName?: string;
  actorName?: string;
  idempotencyKey?: string;
  /** Optional explicit DbClient; if omitted, uses getDb() non-blockingly outside callers' transactions. */
  db?: import('@/lib/db/client').DbClient;
}

export interface SendEmailInput {
  to: string;
  subject: string;
  text: string;
  html: string;
  from?: string;
  replyTo?: string;
  headers?: Record<string, string>;
  attachments?: EmailAttachmentInput[];
  /** Maximum transient retries (HTTP 429/5xx or network timeout) on Resend API. Defaults to 2; pass 0 for DB-backed batch queues. */
  retries?: number;
  /** Optional audit logging context into email_delivery_logs (never blocks caller or stores sensitive OTP bodies). */
  auditContext?: EmailAuditContext;
}

export interface SendEmailResult {
  /**
   * True when a real provider (Resend / SMTP) accepted the message for delivery.
   * Note: 'accepted' != final 'delivered' — final delivery/bounce is confirmed via webhooks.
   */
  delivered: boolean;
  deliveryState: 'accepted' | 'dev_console' | 'failed';
  channel: 'resend' | 'smtp' | 'dev_console' | 'failed';
  messageId?: string;
  error?: string;
}

export type EmailPurpose = 'admin' | 'general' | 'support' | 'automated';

function isLegacyRootGnvAddress(value: string): boolean {
  // Block legacy unverified root @gnvworldwide.com addresses while explicitly permitting verified @send.gnvworldwide.com
  return /@gnvworldwide\.com\b/i.test(value);
}

/**
 * Normalizes EMAIL_FROM values into valid RFC 5322 `"Display Name <email@domain>"` or `"email@domain"`.
 * Repairs missing angle brackets (e.g. `"GNV Hospitality Management no-reply@send.gnvworldwide.com"`)
 * and strips accidental outer quotes while rejecting unparseable strings.
 */
export function normalizeEmailFromHeader(raw: string | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  let cleaned = raw.trim().replace(/[\r\n]+/g, ' ').trim();
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'"))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  if (!cleaned) return null;

  const angleMatch = cleaned.match(/^([^<>]*?)\s*<\s*([^<>\s@]+@[^<>\s@]+\.[^<>\s@]+)\s*>$/);
  if (angleMatch) {
    const display = angleMatch[1].trim().replace(/^["']|["']$/g, '').trim();
    const addr = angleMatch[2].trim();
    return display ? `${display} <${addr}>` : addr;
  }

  if (/^[^<>\s@]+@[^<>\s@]+\.[^<>\s@]+$/.test(cleaned)) {
    return cleaned;
  }

  const spaceDelimitedMatch = cleaned.match(/^(.+?)\s+([^<>\s@]+@[^<>\s@]+\.[^<>\s@]+)$/);
  if (spaceDelimitedMatch) {
    const display = spaceDelimitedMatch[1].trim().replace(/^["']|["']$/g, '').trim();
    const addr = spaceDelimitedMatch[2].trim();
    return display ? `${display} <${addr}>` : addr;
  }

  return null;
}

function isHospitalityOsSender(value: string): boolean {
  const address = value.match(/<([^<>]+)>/)?.[1] || value;
  return address.trim().toLowerCase().endsWith('@hospitalityos.ng');
}

function getResendFromAddress(from: string, brand: ReturnType<typeof getBrandContactConfig>): string {
  const normalized = normalizeEmailFromHeader(from) || `${brand.brandName} <${brand.verifiedResendSenderEmail}>`;
  if (isHospitalityOsSender(normalized) && process.env.RESEND_HOSPITALITYOS_VERIFIED !== 'true') {
    return `${brand.brandName} <${brand.verifiedResendSenderEmail}>`;
  }
  return normalized;
}

export function getDefaultFromAddress(): string {
  const brand = getBrandContactConfig();
  const configuredFrom = normalizeEmailFromHeader(process.env.EMAIL_FROM);
  if (configuredFrom && !isLegacyRootGnvAddress(configuredFrom)) {
    return configuredFrom;
  }
  if (process.env.RESEND_API_KEY?.trim()) {
    return `${brand.brandName} <${brand.verifiedResendSenderEmail}>`;
  }
  // Fallback when Resend is not configured
  return `${brand.brandName} <${brand.adminEmail}>`;
}

export function getEmailIdentityForPurpose(purpose: EmailPurpose): {
  from: string;
  replyTo: string;
  purposeEmail: string;
} {
  const brand = getBrandContactConfig();
  const defaultFrom = getDefaultFromAddress();
  const hasResend = Boolean(process.env.RESEND_API_KEY?.trim());
  const hasSmtp = Boolean(
    process.env.SMTP_HOST?.trim() && process.env.SMTP_USER?.trim() && process.env.SMTP_PASS?.trim()
  );
  const usingVerifiedSendSubdomain =
    hasResend &&
    defaultFrom.toLowerCase().includes('@send.gnvworldwide.com') &&
    !shouldPreferSmtpForFrom(defaultFrom, hasSmtp, hasResend);

  if (purpose === 'admin') {
    return {
      from: usingVerifiedSendSubdomain ? defaultFrom : `${brand.brandName} Administration <${brand.adminEmail}>`,
      replyTo: brand.adminEmail,
      purposeEmail: brand.adminEmail,
    };
  }
  if (purpose === 'general') {
    return {
      from: defaultFrom,
      replyTo: brand.generalEmail,
      purposeEmail: brand.generalEmail,
    };
  }
  if (purpose === 'support') {
    return {
      from: defaultFrom,
      replyTo: brand.supportEmail,
      purposeEmail: brand.supportEmail,
    };
  }
  return {
    from: defaultFrom,
    replyTo: brand.replyToEmail,
    purposeEmail: brand.adminEmail,
  };
}

export function getEmailProviderConfigStatus() {
  const brand = getBrandContactConfig();
  const hasResend = Boolean(process.env.RESEND_API_KEY?.trim());
  const hasSmtp = Boolean(
    process.env.SMTP_HOST?.trim() && process.env.SMTP_USER?.trim() && process.env.SMTP_PASS?.trim()
  );
  const fromAddress = getDefaultFromAddress();
  const preferSmtp = shouldPreferSmtpForFrom(fromAddress, hasSmtp, hasResend);
  const resendWebhookVal = (process.env.RESEND_WEBHOOK_SECRET || '').trim();
  const hasWebhookSecret =
    resendWebhookVal.length >= 10 &&
    !resendWebhookVal.toLowerCase().startsWith('replace-with-') &&
    !resendWebhookVal.toLowerCase().includes('[your-');
  return {
    configured: hasResend || hasSmtp,
    activeProvider: preferSmtp ? 'smtp' : hasResend ? 'resend' : hasSmtp ? 'smtp' : 'none',
    hasResend,
    hasSmtp,
    hasWebhookSecret,
    fromAddress,
    replyToAddress: brand.replyToEmail,
    supportEmail: brand.supportEmail,
    adminEmail: brand.adminEmail,
    generalEmail: brand.generalEmail,
  };
}

function shouldPreferSmtpForFrom(fromAddress: string, hasSmtp: boolean, hasResend: boolean): boolean {
  if (!hasSmtp) return false;
  if (!hasResend) return true;
  if (process.env.EMAIL_PROVIDER?.trim().toLowerCase() === 'smtp') return true;
  // Verified Resend sending subdomain (@send.gnvworldwide.com) always uses Resend first when RESEND_API_KEY is configured
  if (fromAddress.toLowerCase().includes('@send.gnvworldwide.com')) {
    return false;
  }
  // Until hospitalityos.ng is independently verified in Resend, route @hospitalityos.ng via verified Zoho SMTP
  if (isHospitalityOsSender(fromAddress) && process.env.RESEND_HOSPITALITYOS_VERIFIED !== 'true') {
    return true;
  }
  return false;
}

function isRetryableResendStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

async function sendViaResend(params: {
  resendKey: string;
  from: string;
  to: string;
  replyTo?: string;
  headers?: Record<string, string>;
  subject: string;
  text: string;
  html: string;
  attachments?: EmailAttachmentInput[];
  retries?: number;
}): Promise<SendEmailResult> {
  const payload: Record<string, unknown> = {
    from: params.from,
    to: [params.to],
    subject: params.subject,
    text: params.text,
    html: params.html,
  };
  if (params.replyTo) payload.reply_to = params.replyTo;
  if (params.headers && Object.keys(params.headers).length > 0) payload.headers = params.headers;
  if (params.attachments && params.attachments.length > 0) {
    payload.attachments = params.attachments
      .filter((a) => a.contentBase64)
      .map((a) => ({
        filename: a.filename,
        content: a.contentBase64,
      }));
  }

  const maxRetries = Math.max(0, Math.min(3, params.retries ?? 2));
  let lastError = 'Resend request error';

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (attempt > 0) {
      const delayMs = 250 * 2 ** (attempt - 1);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }

    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${params.resendKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(7_000),
      });
      if (res.ok) {
        const json = (await res.json()) as { id?: string };
        return {
          delivered: true,
          deliveryState: 'accepted',
          channel: 'resend',
          messageId: json.id || `resend_${Date.now()}`,
        };
      }
      let errCode = '';
      try {
        const contentType = res.headers.get('content-type') || '';
        if (contentType.toLowerCase().includes('application/json')) {
          const errJson = (await res.json()) as { name?: unknown };
          if (typeof errJson?.name === 'string' && /^[A-Za-z0-9_]{2,48}$/.test(errJson.name)) {
            errCode = errJson.name;
          }
        }
      } catch {
        // Ignore unparseable provider bodies; never surface free-text provider error messages
      }
      lastError = errCode
        ? `Resend API rejected the message (HTTP ${res.status}, ${errCode}).`
        : `Resend API rejected the message (HTTP ${res.status}).`;
      console.error('[Email Resend Error]', { attempt: attempt + 1, status: res.status, code: errCode || undefined });
      if (!isRetryableResendStatus(res.status)) {
        return {
          delivered: false,
          deliveryState: 'failed',
          channel: 'failed',
          error: lastError,
        };
      }
    } catch (err) {
      lastError = 'Resend request failed.';
      console.error('[Email Resend Exception]', {
        attempt: attempt + 1,
        errorType: err instanceof Error ? err.name : 'UnknownError',
      });
    }
  }

  return {
    delivered: false,
    deliveryState: 'failed',
    channel: 'failed',
    error: lastError,
  };
}

async function sendViaSmtp(params: {
  from: string;
  to: string;
  replyTo?: string;
  headers?: Record<string, string>;
  subject: string;
  text: string;
  html: string;
  attachments?: EmailAttachmentInput[];
}): Promise<SendEmailResult | null> {
  const host = process.env.SMTP_HOST?.trim();
  const user = process.env.SMTP_USER?.trim();
  const pass = process.env.SMTP_PASS?.trim();
  const port = Number(process.env.SMTP_PORT || 465);
  if (!host || !user || !pass) return null;

  try {
    const transporter = nodemailer.createTransport({
      host,
      port,
      secure: port === 465,
      auth: { user, pass },
      connectionTimeout: 4000,
      greetingTimeout: 4000,
      socketTimeout: 6000,
    });
    const info = await transporter.sendMail({
      from: params.from,
      to: params.to,
      replyTo: params.replyTo,
      headers: params.headers,
      subject: params.subject,
      text: params.text,
      html: params.html,
      attachments: params.attachments
        ?.filter((a) => a.contentBase64 || a.path)
        .map((a) => ({
          filename: a.filename,
          content: a.contentBase64 ? Buffer.from(a.contentBase64, 'base64') : undefined,
          path: a.path,
          contentType: a.contentType,
        })),
    });
    return {
      delivered: true,
      deliveryState: 'accepted',
      channel: 'smtp',
      messageId: info.messageId || `smtp_${Date.now()}`,
    };
  } catch (err) {
    const errorCode =
      err && typeof err === 'object' && 'code' in err && typeof err.code === 'string' &&
      /^[A-Za-z0-9_-]{1,32}$/.test(err.code)
        ? err.code
        : undefined;
    console.error('[Email SMTP Error]', { errorCode });
    if (process.env.NODE_ENV !== 'production') {
      console.info('[DEV EMAIL FALLBACK] SMTP delivery failed; no email content was written to the console.');
    }
    return {
      delivered: false,
      deliveryState: 'failed',
      channel: 'failed',
      error: errorCode ? `SMTP delivery failed (${errorCode}).` : 'SMTP delivery failed.',
    };
  }
}

export async function recordTransactionalEmailDeliveryLog(params: {
  to: string;
  subject: string;
  result: SendEmailResult;
  context?: EmailAuditContext;
}): Promise<void> {
  try {
    const dbMod = await import('@/lib/db/client');
    const db = params.context?.db || (await dbMod.getDb());
    const now = dbMod.nowIso();
    const logId = dbMod.newId('elg');
    const status =
      params.result.deliveryState === 'accepted'
        ? 'accepted'
        : params.result.deliveryState === 'dev_console'
          ? 'queued'
          : 'failed';
    const category = params.context?.category || 'general';
    const idempotencyKey = params.context?.idempotencyKey || `tx-${logId}`;

    const runInsert = async (exec: typeof db) =>
      exec
        .prepare(
          `INSERT INTO email_delivery_logs
           (id, campaign_id, business_id, contact_id, subscription_id, reminder_interval_key, idempotency_key,
            category, recipient_email, recipient_name, subject, body_html, status, provider, provider_message_id,
            failure_reason, sent_by_name, accepted_at, failed_at, created_at, updated_at)
           VALUES (?, NULL, ?, NULL, ?, '', ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (idempotency_key) DO NOTHING`
        )
        .run(
          logId,
          params.context?.businessId ?? null,
          params.context?.subscriptionId ?? null,
          idempotencyKey,
          category,
          params.to.trim().toLowerCase(),
          params.context?.recipientName || '',
          params.subject.slice(0, 240),
          status,
          params.result.channel,
          params.result.messageId || '',
          params.result.error ? params.result.error.slice(0, 400) : '',
          params.context?.actorName || 'HOSPITALITY OS System',
          status === 'accepted' ? now : null,
          status === 'failed' ? now : null,
          now,
          now
        );

    if (!params.context?.db && params.context?.businessId && db.dialect === 'postgres') {
      await dbMod.withTenantTransaction(params.context.businessId, runInsert);
    } else if (db.dialect === 'postgres' && !db.rlsContext && !params.context?.businessId) {
      await db
        .prepare(
          `SELECT public.auth_record_system_email_delivery_log(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .get(
          logId,
          params.context?.subscriptionId ?? null,
          idempotencyKey,
          category,
          params.to.trim().toLowerCase(),
          params.context?.recipientName || '',
          params.subject.slice(0, 240),
          status,
          params.result.channel,
          params.result.messageId || '',
          params.result.error ? params.result.error.slice(0, 400) : '',
          params.context?.actorName || 'HOSPITALITY OS System',
          status === 'accepted' ? now : null,
          status === 'failed' ? now : null
        );
    } else {
      await runInsert(db);
    }
  } catch {
    // Non-blocking audit logging: never fail caller flows if log insertion cannot execute (e.g., transient pool pressure or unit mocks).
  }
}

export async function sendTransactionalEmail(input: SendEmailInput): Promise<SendEmailResult> {
  const brand = getBrandContactConfig();
  const rawFrom = input.from?.trim();
  const from = normalizeEmailFromHeader(rawFrom) || getDefaultFromAddress();
  const replyTo = input.replyTo?.trim() || brand.replyToEmail;
  const resendKey = process.env.RESEND_API_KEY?.trim() || '';
  const hasSmtp = Boolean(
    process.env.SMTP_HOST?.trim() && process.env.SMTP_USER?.trim() && process.env.SMTP_PASS?.trim()
  );
  const preferSmtp = shouldPreferSmtpForFrom(from, hasSmtp, Boolean(resendKey));
  const common = {
    from,
    to: input.to,
    replyTo,
    headers: input.headers,
    subject: input.subject,
    text: input.text,
    html: input.html,
    attachments: input.attachments,
  };
  const resendCommon = { ...common, from: getResendFromAddress(from, brand) };

  let finalResult: SendEmailResult | null = null;
  let resendFailure: SendEmailResult | null = null;

  // 1. Verified Zoho SMTP transport first when explicitly preferred or sending unverified @hospitalityos.ng
  if (preferSmtp) {
    const smtpRes = await sendViaSmtp(common);
    if (smtpRes?.delivered) {
      finalResult = smtpRes;
    } else if (resendKey) {
      const resendRes = await sendViaResend({ resendKey, ...resendCommon, retries: input.retries });
      finalResult = resendRes.delivered || !smtpRes
        ? resendRes
        : {
            ...resendRes,
            error: `${resendRes.error || 'Resend failed.'} Prior SMTP attempt: ${smtpRes.error || 'failed.'}`,
          };
    } else if (smtpRes) {
      finalResult = smtpRes;
    }
  }

  // 2. Resend HTTP API
  if (!finalResult && resendKey) {
    const resendRes = await sendViaResend({ resendKey, ...resendCommon, retries: input.retries });
    if (resendRes.delivered || !hasSmtp) {
      finalResult = resendRes;
    } else {
      resendFailure = resendRes;
    }
  }

  // 3. Standard SMTP fallback (e.g., Zoho Mail smtp.zoho.com) — swap from domain to authenticated SMTP mailbox when falling back from Resend subdomain
  if (!finalResult && hasSmtp) {
    const smtpFrom = common.from.toLowerCase().includes('@send.gnvworldwide.com')
      ? `${brand.brandName} <${process.env.SMTP_USER?.trim() || brand.adminEmail}>`
      : common.from;
    const smtpRes = await sendViaSmtp({ ...common, from: smtpFrom });
    if (smtpRes) {
      finalResult =
        !smtpRes.delivered && resendFailure?.error
          ? {
              ...smtpRes,
              error: `${resendFailure.error} SMTP fallback failed: ${smtpRes.error || 'error.'}`,
            }
          : smtpRes;
    } else if (resendFailure) {
      finalResult = resendFailure;
    }
  }

  // 4. Safe development fallback when no email provider is configured yet
  if (!finalResult) {
    if (process.env.NODE_ENV !== 'production') {
      console.info('[DEV EMAIL FALLBACK] No live email provider is configured; no email content was written to the console.');
    }
    finalResult = {
      delivered: false,
      deliveryState: 'dev_console',
      channel: 'dev_console',
      error: 'No live email provider configured (set RESEND_API_KEY or SMTP_* in .env)',
    };
  }

  if (input.auditContext) {
    await recordTransactionalEmailDeliveryLog({
      to: input.to,
      subject: input.subject,
      result: finalResult,
      context: input.auditContext,
    });
  }

  return finalResult;
}
