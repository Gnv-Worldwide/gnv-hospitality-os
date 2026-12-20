import nodemailer from 'nodemailer';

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

export function getDefaultFromAddress(): string {
  return (
    process.env.EMAIL_FROM?.trim() ||
    (process.env.SMTP_USER?.trim() ? `GNV Hospitality Management <${process.env.SMTP_USER.trim()}>` : '') ||
    'GNV Hospitality Management <no-reply@gnvworldwide.com>'
  );
}

export function getEmailProviderConfigStatus() {
  const hasResend = Boolean(process.env.RESEND_API_KEY?.trim());
  const hasSmtp = Boolean(
    process.env.SMTP_HOST?.trim() && process.env.SMTP_USER?.trim() && process.env.SMTP_PASS?.trim()
  );
  const fromAddress = getDefaultFromAddress();
  return {
    configured: hasResend || hasSmtp,
    activeProvider: hasResend ? 'resend' : hasSmtp ? 'smtp' : 'none',
    hasResend,
    hasSmtp,
    hasWebhookSecret: Boolean(process.env.RESEND_WEBHOOK_SECRET?.trim()),
    fromAddress,
  };
}

export async function sendTransactionalEmail(input: SendEmailInput): Promise<SendEmailResult> {
  const from = input.from?.trim() || getDefaultFromAddress();
  const resendKey = process.env.RESEND_API_KEY?.trim();

  // 1. Resend HTTP API (recommended transactional provider)
  if (resendKey) {
    try {
      const payload: Record<string, unknown> = {
        from,
        to: [input.to],
        subject: input.subject,
        text: input.text,
        html: input.html,
      };
      if (input.replyTo) payload.reply_to = input.replyTo;
      if (input.headers && Object.keys(input.headers).length > 0) payload.headers = input.headers;
      if (input.attachments && input.attachments.length > 0) {
        payload.attachments = input.attachments
          .filter((a) => a.contentBase64)
          .map((a) => ({
            filename: a.filename,
            content: a.contentBase64,
          }));
      }

      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resendKey}`,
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
      // Do not fall silently through if SMTP is also absent — record clear provider failure unless SMTP succeeds
      if (!process.env.SMTP_HOST?.trim()) {
        return {
          delivered: false,
          deliveryState: 'failed',
          channel: 'failed',
          error: `Resend API ${res.status}: ${errText.slice(0, 220)}`,
        };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Resend request error';
      console.error('[Email Resend Exception]', msg);
      if (!process.env.SMTP_HOST?.trim()) {
        return {
          delivered: false,
          deliveryState: 'failed',
          channel: 'failed',
          error: msg,
        };
      }
    }
  }

  // 2. Standard SMTP (e.g., Zoho Mail smtp.zoho.com, Gmail, etc.)
  const host = process.env.SMTP_HOST?.trim();
  const user = process.env.SMTP_USER?.trim();
  const pass = process.env.SMTP_PASS?.trim();
  const port = Number(process.env.SMTP_PORT || 465);

  if (host && user && pass) {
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
        from,
        to: input.to,
        replyTo: input.replyTo,
        headers: input.headers,
        subject: input.subject,
        text: input.text,
        html: input.html,
        attachments: input.attachments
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
          `\n[DEV EMAIL FALLBACK AFTER SMTP ERROR]\nTo: ${input.to}\nFrom: ${from}\nSubject: ${input.subject}\n${input.text}\n`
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

  // 3. Safe development fallback when no email provider is configured yet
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
