import nodemailer from 'nodemailer';
import { getBrandContactConfig } from '@/lib/config/brand-contact';

export interface EmailAttachmentInput {
  filename: string;
  contentBase64?: string;
  path?: string;
  contentType?: string;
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

export function getDefaultFromAddress(): string {
  const brand = getBrandContactConfig();
  const configuredFrom = process.env.EMAIL_FROM?.trim();
  if (configuredFrom && !configuredFrom.toLowerCase().includes('gnvworldwide.com')) {
    return configuredFrom;
  }
  // Use verified admin sender by default until no-reply@hospitalityos.ng is verified on the active provider
  return `${brand.brandName} <${brand.adminEmail}>`;
}

export function getEmailIdentityForPurpose(purpose: EmailPurpose): {
  from: string;
  replyTo: string;
  purposeEmail: string;
} {
  const brand = getBrandContactConfig();
  const defaultFrom = getDefaultFromAddress();
  if (purpose === 'admin') {
    return {
      from: `${brand.brandName} Administration <${brand.adminEmail}>`,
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
  return {
    configured: hasResend || hasSmtp,
    activeProvider: preferSmtp ? 'smtp' : hasResend ? 'resend' : hasSmtp ? 'smtp' : 'none',
    hasResend,
    hasSmtp,
    hasWebhookSecret: Boolean(process.env.RESEND_WEBHOOK_SECRET?.trim()),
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
  // Until hospitalityos.ng is independently verified in Resend, route @hospitalityos.ng directly via verified Zoho SMTP
  if (
    fromAddress.toLowerCase().includes('@hospitalityos.ng') &&
    process.env.RESEND_HOSPITALITYOS_VERIFIED !== 'true'
  ) {
    return true;
  }
  return false;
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
}): Promise<SendEmailResult> {
  try {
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
    const errText = await res.text();
    console.error('[Email Resend Error]', res.status, errText);
    return {
      delivered: false,
      deliveryState: 'failed',
      channel: 'failed',
      error: `Resend API ${res.status}: ${errText.slice(0, 220)}`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Resend request error';
    console.error('[Email Resend Exception]', msg);
    return {
      delivered: false,
      deliveryState: 'failed',
      channel: 'failed',
      error: msg,
    };
  }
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
    const msg = err instanceof Error ? err.message : 'SMTP delivery failed';
    console.error('[Email SMTP Error]', msg);
    if (process.env.NODE_ENV !== 'production') {
      console.info(
        `\n[DEV EMAIL FALLBACK AFTER SMTP ERROR]\nTo: ${params.to}\nFrom: ${params.from}\nSubject: ${params.subject}\n${params.text}\n`
      );
    }
    return {
      delivered: false,
      deliveryState: 'failed',
      channel: 'failed',
      error: msg,
    };
  }
}

export async function sendTransactionalEmail(input: SendEmailInput): Promise<SendEmailResult> {
  const brand = getBrandContactConfig();
  const from = input.from?.trim() || getDefaultFromAddress();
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

  // 1. Verified Zoho SMTP transport first when sending @hospitalityos.ng before Resend domain verification
  if (preferSmtp) {
    const smtpRes = await sendViaSmtp(common);
    if (smtpRes?.delivered) return smtpRes;
    if (resendKey && process.env.RESEND_HOSPITALITYOS_VERIFIED === 'true') {
      return sendViaResend({ resendKey, ...common });
    }
    if (smtpRes) return smtpRes;
  }

  // 2. Resend HTTP API
  if (resendKey) {
    const resendRes = await sendViaResend({ resendKey, ...common });
    if (resendRes.delivered) return resendRes;
    if (!hasSmtp) return resendRes;
  }

  // 3. Standard SMTP fallback (e.g., Zoho Mail smtp.zoho.com)
  if (hasSmtp) {
    const smtpRes = await sendViaSmtp(common);
    if (smtpRes) return smtpRes;
  }

  // 4. Safe development fallback when no email provider is configured yet
  if (process.env.NODE_ENV !== 'production') {
    console.info(
      `\n[DEV EMAIL FALLBACK — Configure RESEND_API_KEY or SMTP_* in .env]\nTo: ${input.to}\nFrom: ${from}\nSubject: ${input.subject}\n${input.text}\n`
    );
  }
  return {
    delivered: false,
    deliveryState: 'dev_console',
    channel: 'dev_console',
    error: 'No live email provider configured (set RESEND_API_KEY or SMTP_* in .env)',
  };
}
