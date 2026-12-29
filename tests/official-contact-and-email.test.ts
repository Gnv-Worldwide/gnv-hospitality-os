import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `hos-official-email-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
process.env.AUTH_SECRET = 'test-official-contact-secret-key-at-least-32-chars';

import { closeDbForTest, getDb } from '@/lib/db/client';
import { getBrandContactConfig } from '@/lib/config/brand-contact';
import { getDefaultFromAddress, getEmailIdentityForPurpose, getEmailProviderConfigStatus, normalizeEmailFromHeader, sendTransactionalEmail } from '@/lib/email/mailer';
import { renderBrandedPlatformEmail } from '@/lib/email/templates';
import { buildOtpEmailContent } from '@/lib/auth/otp';
import { formatLocalDateInTimezone } from '@/lib/domain/shifts';
import {
  sendBookingConfirmationEmail,
  sendOrderConfirmationEmail,
  sendPaymentConfirmationEmail,
  sendPublicContactEmail,
  sendSupportTicketEmails,
} from '@/lib/email/transactional-notices';
import { POST as contactPost } from '@/app/api/public/contact/route';

describe('HOSPITALITY OS — Official Contacts, Email Routing & Timezone Date Handling', () => {
  const sentPayloads: Array<{
    from: string;
    to: string[];
    reply_to?: string;
    subject: string;
    text: string;
    html: string;
  }> = [];

  beforeAll(async () => {
    await getDb();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        if (init?.body) {
          sentPayloads.push(JSON.parse(String(init.body)));
        }
        return new Response(JSON.stringify({ id: `re_msg_${sentPayloads.length}` }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      })
    );
  });

  afterEach(() => {
    sentPayloads.length = 0;
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    await closeDbForTest();
    if (fs.existsSync(TEST_DB_PATH)) {
      fs.rmSync(TEST_DB_PATH, { force: true });
    }
  });

  it('exposes official HOSPITALITY OS contact config and prefers verified Resend sender when configured', async () => {
    delete process.env.EMAIL_FROM;
    delete process.env.RESEND_API_KEY;
    delete process.env.EMAIL_ADMIN;
    delete process.env.EMAIL_SUPPORT;
    delete process.env.EMAIL_GENERAL;
    delete process.env.GNV_SUPPORT_PHONE;

    const cfg = getBrandContactConfig();
    expect(cfg.brandName).toBe('HOSPITALITY OS');
    expect(cfg.parentCompany).toBe('GNV Worldwide');
    expect(cfg.generalEmail).toBe('info@hospitalityos.ng');
    expect(cfg.supportEmail).toBe('support@hospitalityos.ng');
    expect(cfg.adminEmail).toBe('admin@hospitalityos.ng');
    expect(cfg.replyToEmail).toBe('support@hospitalityos.ng');
    expect(cfg.phone).toBe('+234 9100788490');

    expect(getDefaultFromAddress()).toBe('HOSPITALITY OS <admin@hospitalityos.ng>');

    vi.stubEnv('EMAIL_FROM', 'GNV Legacy <superadmin@gnvworldwide.com>');
    expect(getDefaultFromAddress()).toBe('HOSPITALITY OS <admin@hospitalityos.ng>');

    vi.stubEnv('RESEND_API_KEY', 're_test_key');
    expect(getDefaultFromAddress()).toBe('HOSPITALITY OS <no-reply@send.gnvworldwide.com>');

    vi.stubEnv('EMAIL_FROM', 'HOSPITALITY OS <no-reply@send.gnvworldwide.com>');
    expect(getDefaultFromAddress()).toBe('HOSPITALITY OS <no-reply@send.gnvworldwide.com>');

    vi.stubEnv('EMAIL_FROM', 'HOSPITALITY OS <no-reply@hospitalityos.ng>');
    expect(getDefaultFromAddress()).toBe('HOSPITALITY OS <no-reply@hospitalityos.ng>');

    // Repairs missing angle brackets or accidental surrounding quotes cleanly
    expect(normalizeEmailFromHeader('GNV Hospitality Management no-reply@send.gnvworldwide.com')).toBe(
      'GNV Hospitality Management <no-reply@send.gnvworldwide.com>'
    );
    expect(normalizeEmailFromHeader('"GNV Hospitality Management <no-reply@send.gnvworldwide.com>"')).toBe(
      'GNV Hospitality Management <no-reply@send.gnvworldwide.com>'
    );
    vi.stubEnv('EMAIL_FROM', 'GNV Hospitality Management no-reply@send.gnvworldwide.com');
    expect(getDefaultFromAddress()).toBe('GNV Hospitality Management <no-reply@send.gnvworldwide.com>');
    await sendTransactionalEmail({ to: 'owner@venue.ng', subject: 'Format Test', text: 'Hi', html: '<p>Hi</p>' });
    expect(sentPayloads[sentPayloads.length - 1]?.from).toBe(
      'GNV Hospitality Management <no-reply@send.gnvworldwide.com>'
    );
  });

  it('assigns distinct reply-to and purpose emails for admin, general, support, and automated messages', () => {
    vi.stubEnv('RESEND_API_KEY', 're_test_key');
    vi.stubEnv('EMAIL_FROM', 'HOSPITALITY OS <no-reply@send.gnvworldwide.com>');
    const adminId = getEmailIdentityForPurpose('admin');
    const generalId = getEmailIdentityForPurpose('general');
    const supportId = getEmailIdentityForPurpose('support');
    const autoId = getEmailIdentityForPurpose('automated');

    expect(adminId.from).toBe('HOSPITALITY OS <no-reply@send.gnvworldwide.com>');
    expect(generalId.from).toBe('HOSPITALITY OS <no-reply@send.gnvworldwide.com>');
    expect(supportId.from).toBe('HOSPITALITY OS <no-reply@send.gnvworldwide.com>');
    expect(autoId.from).toBe('HOSPITALITY OS <no-reply@send.gnvworldwide.com>');
    expect(adminId.replyTo).toBe('admin@hospitalityos.ng');
    expect(generalId.replyTo).toBe('info@hospitalityos.ng');
    expect(supportId.replyTo).toBe('support@hospitalityos.ng');
    expect(autoId.replyTo).toBe('support@hospitalityos.ng');

    vi.stubEnv('SMTP_HOST', 'smtp.zoho.com');
    vi.stubEnv('SMTP_USER', 'admin@hospitalityos.ng');
    vi.stubEnv('SMTP_PASS', 'dummy-app-pass');
    // Verified send.gnvworldwide.com routes directly via Resend even when SMTP fallback exists
    expect(getEmailProviderConfigStatus().activeProvider).toBe('resend');

    vi.stubEnv('EMAIL_FROM', 'HOSPITALITY OS <no-reply@hospitalityos.ng>');
    vi.stubEnv('RESEND_HOSPITALITYOS_VERIFIED', 'false');
    expect(getEmailProviderConfigStatus().activeProvider).toBe('smtp');

    vi.stubEnv('RESEND_HOSPITALITYOS_VERIFIED', 'true');
    expect(getEmailProviderConfigStatus().activeProvider).toBe('resend');
  });

  it('retries transient Resend 429/5xx failures and logs accepted transactional dispatches cleanly', async () => {
    vi.stubEnv('RESEND_API_KEY', 're_test_retry_key');
    vi.stubEnv('EMAIL_FROM', 'HOSPITALITY OS <no-reply@send.gnvworldwide.com>');

    let attempts = 0;
    const prevFetch = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        attempts += 1;
        if (attempts === 1) {
          return new Response('Rate limited', { status: 429 });
        }
        return prevFetch(url, init);
      })
    );

    const res = await sendTransactionalEmail({
      to: 'owner@venue.ng',
      subject: 'Retry Verification',
      text: 'Hello',
      html: '<p>Hello</p>',
      retries: 2,
      auditContext: { category: 'general', recipientName: 'Owner' },
    });

    expect(attempts).toBe(2);
    expect(res.delivered).toBe(true);
    expect(res.channel).toBe('resend');

    // Restore original beforeAll mock cleanly
    vi.stubGlobal('fetch', prevFetch);
  });

  it('uses the verified Resend sender for unverified Hospitality OS domains and keeps provider errors private', async () => {
    vi.stubEnv('RESEND_API_KEY', 're_test_unverified_domain_key');
    vi.stubEnv('EMAIL_FROM', 'HOSPITALITY OS <no-reply@hospitalityos.ng>');
    vi.stubEnv('RESEND_HOSPITALITYOS_VERIFIED', 'false');
    vi.stubEnv('SMTP_HOST', '');
    vi.stubEnv('SMTP_USER', '');
    vi.stubEnv('SMTP_PASS', '');

    const privateProviderResponse = 'Rejected recipient private@example.com with internal diagnostic details';
    const successfulFetch = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        if (init?.body) {
          sentPayloads.push(JSON.parse(String(init.body)));
        }
        return new Response(privateProviderResponse, { status: 422 });
      })
    );
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const content = buildOtpEmailContent({
      fullName: 'Test Account',
      code: '482901',
      purpose: 'reset_password',
    });

    const result = await sendTransactionalEmail({
      to: 'verified-mailbox@example.net',
      ...content,
      retries: 0,
    });

    expect(result.delivered).toBe(false);
    expect(result.error).not.toContain(privateProviderResponse);
    expect(sentPayloads[0]?.from).toBe('HOSPITALITY OS <no-reply@send.gnvworldwide.com>');
    expect(sentPayloads[0]?.text).toContain('482901');
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain(privateProviderResponse);

    // Structured Resend error code name is preserved safely while message body remains redacted
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({ name: 'validation_error', message: 'secret@private-recipient.test not permitted' }),
          { status: 422, headers: { 'Content-Type': 'application/json' } }
        )
      )
    );
    const structuredErrRes = await sendTransactionalEmail({
      to: 'verified-mailbox@example.net',
      ...content,
      retries: 0,
    });
    expect(structuredErrRes.delivered).toBe(false);
    expect(structuredErrRes.error).toContain('HTTP 422, validation_error');
    expect(structuredErrRes.error).not.toContain('secret@private-recipient.test');

    consoleError.mockRestore();
    vi.stubGlobal('fetch', successfulFetch);
  });

  it('delivers branded OTP, password reset, booking, order, payment, support, and general enquiry emails with official details', async () => {
    vi.stubEnv('RESEND_API_KEY', 're_test_official_email_suite_key');
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://hospitalityos.ng');

    const otpVerify = buildOtpEmailContent({ fullName: 'Chidi Obi', code: '492817', purpose: 'verify_email' });
    await sendTransactionalEmail({ to: 'owner@venue.ng', ...otpVerify });

    const otpReset = buildOtpEmailContent({ fullName: 'Chidi Obi', code: '738291', purpose: 'reset_password' });
    await sendTransactionalEmail({ to: 'owner@venue.ng', ...otpReset });

    await sendBookingConfirmationEmail({
      to: 'guest@example.com',
      guestName: 'Amaka Nwosu',
      businessName: 'Savanna Royal Hotel',
      businessEmail: 'frontdesk@savannaroyal.ng',
      bookingRef: 'BK-2026-1001',
      checkInDate: '2026-12-22',
      checkOutDate: '2026-12-24',
      totalAmount: 180000,
      currency: 'NGN',
    });

    await sendOrderConfirmationEmail({
      to: 'guest@example.com',
      customerName: 'Amaka Nwosu',
      businessName: 'Buka Kitchen',
      orderRef: 'ORD-2026-8841',
      orderType: 'delivery',
      totalAmount: 24500,
      currency: 'NGN',
    });

    await sendPaymentConfirmationEmail({
      to: 'guest@example.com',
      customerName: 'Amaka Nwosu',
      businessName: 'Buka Kitchen',
      entityRef: 'ORD-2026-8841',
      receiptNumber: 'RCT-99210',
      amountPaid: 24500,
      currency: 'NGN',
      paymentMethod: 'paystack',
    });

    await sendSupportTicketEmails({
      ticketRef: 'SUP-5541',
      requesterName: 'Tunde Bello',
      requesterEmail: 'tunde@lounge.ng',
      category: 'technical',
      priority: 'high',
      subject: 'POS printer pairing',
      message: 'Need assistance connecting receipt printer on tablet.',
    });

    await sendPublicContactEmail({
      purpose: 'general',
      senderName: 'Ngozi Eze',
      senderEmail: 'ngozi@resort.ng',
      phone: '+2348031234567',
      subject: 'Enterprise hotel group onboarding',
      message: 'Interested in onboarding 4 properties across Enugu and Lagos.',
    });

    const platformPromo = renderBrandedPlatformEmail({
      category: 'subscription',
      subject: 'Subscription Reminder — {{business_name}}',
      bodyHtml: '<p>Renew your licence cleanly.</p>',
      tokens: { business_name: 'Victoria Crest Hotel' },
      footerText: 'GNV Worldwide • HOSPITALITY OS',
      supportEmail: 'support@hospitalityos.ng',
    });
    expect(platformPromo.html).toContain('info@hospitalityos.ng');
    expect(platformPromo.html).toContain('+234 9100788490');
    expect(platformPromo.html).toContain('https://hospitalityos.ng');

    expect(sentPayloads.length).toBe(8);
    expect(sentPayloads[0].reply_to).toBe('support@hospitalityos.ng');
    expect(sentPayloads[0].text).toContain('492817');
    expect(sentPayloads[1].text).toContain('738291');
    expect(sentPayloads[2].subject).toContain('BK-2026-1001');
    expect(sentPayloads[2].reply_to).toBe('frontdesk@savannaroyal.ng');
    expect(sentPayloads[3].subject).toContain('ORD-2026-8841');
    expect(sentPayloads[4].subject).toContain('RCT-99210');
    expect(sentPayloads[5].to).toEqual(['support@hospitalityos.ng']);
    expect(sentPayloads[6].to).toEqual(['tunde@lounge.ng']);
    expect(sentPayloads[7].to).toEqual(['info@hospitalityos.ng']);
    expect(sentPayloads[7].reply_to).toBe('ngozi@resort.ng');

    const contactRes = await contactPost(
      new NextRequest('https://hospitalityos.ng/api/public/contact', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Chief Admin Inquiry',
          email: 'director@hotel.ng',
          purpose: 'admin',
          subject: 'Governance audit request',
          message: 'Please connect us with HOSPITALITY OS administration.',
        }),
      })
    );
    expect(contactRes.status).toBe(201);
    expect(sentPayloads[8].to).toEqual(['admin@hospitalityos.ng']);
  });

  it('computes local businessDate using the branch timezone rather than raw UTC', () => {
    // 2026-12-21T23:30:00Z is still Dec 21 in America/New_York & Africa/Lagos (WAIT: Lagos +1 -> Dec 22!), while UTC is Dec 21
    const instant = new Date('2026-12-21T23:30:00Z');
    expect(formatLocalDateInTimezone('Africa/Lagos', instant)).toBe('2026-12-22');
    expect(formatLocalDateInTimezone('America/New_York', instant)).toBe('2026-12-21');
    expect(formatLocalDateInTimezone('Asia/Tokyo', instant)).toBe('2026-12-22');
  });
});
