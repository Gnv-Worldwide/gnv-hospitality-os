import { getBrandContactConfig } from '@/lib/config/brand-contact';
import { getEmailIdentityForPurpose, sendTransactionalEmail, type SendEmailResult } from './mailer';
import { escapeHtml, renderBrandedPlatformEmail } from './templates';
import { formatMoney } from '@/lib/utils/format';

function buildPortalLink(path: string): string {
  const brand = getBrandContactConfig();
  return `${brand.websiteUrl}${path.startsWith('/') ? path : `/${path}`}`;
}

export async function sendBookingConfirmationEmail(params: {
  to: string;
  guestName: string;
  businessName: string;
  businessEmail?: string;
  bookingRef: string;
  roomLabel?: string;
  checkInDate: string;
  checkOutDate: string;
  totalAmount: number;
  currency?: string;
}): Promise<SendEmailResult | null> {
  if (!params.to || !params.to.includes('@')) return null;
  const brand = getBrandContactConfig();
  const identity = getEmailIdentityForPurpose('automated');
  const rendered = renderBrandedPlatformEmail({
    category: 'general',
    subject: `Booking Confirmation ${params.bookingRef} — ${params.businessName}`,
    heading: `Hotel Reservation Received (${params.bookingRef})`,
    bodyHtml: `
      <p>Hello <strong>${escapeHtml(params.guestName)}</strong>,</p>
      <p>Your reservation with <strong>${escapeHtml(params.businessName)}</strong> has been recorded on <strong>${escapeHtml(brand.brandName)}</strong>.</p>
      <ul>
        <li><strong>Booking Reference:</strong> ${escapeHtml(params.bookingRef)}</li>
        ${params.roomLabel ? `<li><strong>Room:</strong> ${escapeHtml(params.roomLabel)}</li>` : ''}
        <li><strong>Check-In:</strong> ${escapeHtml(params.checkInDate)}</li>
        <li><strong>Check-Out:</strong> ${escapeHtml(params.checkOutDate)}</li>
        <li><strong>Total:</strong> ${escapeHtml(formatMoney(params.totalAmount, params.currency || 'NGN'))}</li>
      </ul>
      <p>You can inspect your booking details, folio balance, and check-in status anytime from your Customer Portal.</p>
    `,
    ctaLabel: 'View My Bookings',
    ctaUrl: buildPortalLink('/customer?tab=bookings'),
    tokens: { business_name: params.businessName },
    footerText: `${brand.parentCompany} • ${brand.brandName} • ${brand.websiteUrl} • ${brand.phone}`,
    supportEmail: params.businessEmail || brand.supportEmail,
  });

  try {
    return await sendTransactionalEmail({
      from: identity.from,
      to: params.to,
      replyTo: params.businessEmail?.includes('@') ? params.businessEmail : brand.supportEmail,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
      auditContext: {
        category: 'general',
        recipientName: params.guestName,
        actorName: `Booking Confirmation (${params.businessName})`,
      },
    });
  } catch {
    return null;
  }
}

export async function sendOrderConfirmationEmail(params: {
  to: string;
  customerName: string;
  businessName: string;
  businessEmail?: string;
  orderRef: string;
  orderType: string;
  totalAmount: number;
  currency?: string;
}): Promise<SendEmailResult | null> {
  if (!params.to || !params.to.includes('@')) return null;
  const brand = getBrandContactConfig();
  const identity = getEmailIdentityForPurpose('automated');
  const rendered = renderBrandedPlatformEmail({
    category: 'general',
    subject: `Order Confirmation ${params.orderRef} — ${params.businessName}`,
    heading: `Order Submitted (${params.orderRef})`,
    bodyHtml: `
      <p>Hello <strong>${escapeHtml(params.customerName)}</strong>,</p>
      <p>Your <strong>${escapeHtml(params.orderType.replace(/_/g, ' '))}</strong> order with <strong>${escapeHtml(params.businessName)}</strong> has been routed to their service department.</p>
      <ul>
        <li><strong>Order Reference:</strong> ${escapeHtml(params.orderRef)}</li>
        <li><strong>Total:</strong> ${escapeHtml(formatMoney(params.totalAmount, params.currency || 'NGN'))}</li>
      </ul>
      <p>Preparation ETA will be confirmed as soon as the department accepts your order.</p>
    `,
    ctaLabel: 'Track My Order',
    ctaUrl: buildPortalLink('/customer?tab=orders'),
    tokens: { business_name: params.businessName },
    footerText: `${brand.parentCompany} • ${brand.brandName} • ${brand.websiteUrl} • ${brand.phone}`,
    supportEmail: params.businessEmail || brand.supportEmail,
  });

  try {
    return await sendTransactionalEmail({
      from: identity.from,
      to: params.to,
      replyTo: params.businessEmail?.includes('@') ? params.businessEmail : brand.supportEmail,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
      auditContext: {
        category: 'general',
        recipientName: params.customerName,
        actorName: `Order Confirmation (${params.businessName})`,
      },
    });
  } catch {
    return null;
  }
}

export async function sendPaymentConfirmationEmail(params: {
  to: string;
  customerName: string;
  businessName: string;
  businessEmail?: string;
  entityRef: string;
  receiptNumber: string;
  amountPaid: number;
  currency?: string;
  paymentMethod: string;
}): Promise<SendEmailResult | null> {
  if (!params.to || !params.to.includes('@')) return null;
  const brand = getBrandContactConfig();
  const identity = getEmailIdentityForPurpose('automated');
  const rendered = renderBrandedPlatformEmail({
    category: 'general',
    subject: `Payment Receipt ${params.receiptNumber} (${params.entityRef}) — ${params.businessName}`,
    heading: `Payment Verified: ${params.receiptNumber}`,
    bodyHtml: `
      <p>Hello <strong>${escapeHtml(params.customerName)}</strong>,</p>
      <p>We have confirmed your payment to <strong>${escapeHtml(params.businessName)}</strong>.</p>
      <ul>
        <li><strong>Receipt Number:</strong> ${escapeHtml(params.receiptNumber)}</li>
        <li><strong>Reference:</strong> ${escapeHtml(params.entityRef)}</li>
        <li><strong>Amount Paid:</strong> ${escapeHtml(formatMoney(params.amountPaid, params.currency || 'NGN'))}</li>
        <li><strong>Channel:</strong> ${escapeHtml(params.paymentMethod.toUpperCase())}</li>
      </ul>
    `,
    ctaLabel: 'View Receipt & Orders',
    ctaUrl: buildPortalLink('/customer?tab=orders'),
    tokens: { business_name: params.businessName },
    footerText: `${brand.parentCompany} • ${brand.brandName} • ${brand.websiteUrl} • ${brand.phone}`,
    supportEmail: params.businessEmail || brand.supportEmail,
  });

  try {
    return await sendTransactionalEmail({
      from: identity.from,
      to: params.to,
      replyTo: params.businessEmail?.includes('@') ? params.businessEmail : brand.supportEmail,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
      auditContext: {
        category: 'general',
        recipientName: params.customerName,
        actorName: `Payment Receipt (${params.businessName})`,
      },
    });
  } catch {
    return null;
  }
}

export async function sendSupportTicketEmails(params: {
  ticketRef: string;
  requesterName: string;
  requesterEmail: string;
  category: string;
  priority: string;
  subject: string;
  message: string;
}): Promise<{ userResult: SendEmailResult | null; supportTeamResult: SendEmailResult | null }> {
  const brand = getBrandContactConfig();
  const supportIdentity = getEmailIdentityForPurpose('support');
  let userResult: SendEmailResult | null = null;
  let supportTeamResult: SendEmailResult | null = null;

  try {
    const teamRendered = renderBrandedPlatformEmail({
      category: 'general',
      subject: `[Ticket ${params.ticketRef}] ${params.subject}`,
      heading: `New Support Ticket ${params.ticketRef}`,
      bodyHtml: `
        <p><strong>Requester:</strong> ${escapeHtml(params.requesterName)} (${escapeHtml(params.requesterEmail)})</p>
        <p><strong>Category:</strong> ${escapeHtml(params.category)} • <strong>Priority:</strong> ${escapeHtml(params.priority)}</p>
        <p style="white-space:pre-wrap;">${escapeHtml(params.message)}</p>
      `,
      ctaLabel: 'Open Super Admin Support Queue',
      ctaUrl: buildPortalLink('/super-admin'),
      tokens: {},
      footerText: `${brand.parentCompany} • ${brand.brandName} • ${brand.websiteUrl}`,
      supportEmail: brand.supportEmail,
    });
    supportTeamResult = await sendTransactionalEmail({
      from: supportIdentity.from,
      to: brand.supportEmail,
      replyTo: params.requesterEmail || brand.supportEmail,
      subject: teamRendered.subject,
      text: teamRendered.text,
      html: teamRendered.html,
      auditContext: {
        category: 'general',
        recipientName: 'HOSPITALITY OS Support',
        actorName: `Support Ticket (${params.ticketRef})`,
      },
    });
  } catch {
    supportTeamResult = null;
  }

  if (params.requesterEmail && params.requesterEmail.includes('@')) {
    try {
      const userRendered = renderBrandedPlatformEmail({
        category: 'general',
        subject: `Support Ticket Received (${params.ticketRef}) — HOSPITALITY OS`,
        heading: `We Received Your Request (${params.ticketRef})`,
        bodyHtml: `
          <p>Hello <strong>${escapeHtml(params.requesterName)}</strong>,</p>
          <p>Your support ticket <strong>${escapeHtml(params.ticketRef)}</strong> has been logged with our team. You can reply directly to this email (${escapeHtml(brand.supportEmail)}) or call/WhatsApp <strong>${escapeHtml(brand.phone)}</strong>.</p>
          <p><strong>Subject:</strong> ${escapeHtml(params.subject)}</p>
        `,
        ctaLabel: 'View Support Portal',
        ctaUrl: buildPortalLink('/support'),
        tokens: {},
        footerText: `${brand.parentCompany} • ${brand.brandName} • ${brand.websiteUrl} • ${brand.phone}`,
        supportEmail: brand.supportEmail,
      });
      userResult = await sendTransactionalEmail({
        from: supportIdentity.from,
        to: params.requesterEmail,
        replyTo: brand.supportEmail,
        subject: userRendered.subject,
        text: userRendered.text,
        html: userRendered.html,
        auditContext: {
          category: 'general',
          recipientName: params.requesterName,
          actorName: `Support Ticket Auto-Reply (${params.ticketRef})`,
        },
      });
    } catch {
      userResult = null;
    }
  }

  return { userResult, supportTeamResult };
}

export async function sendPublicContactEmail(params: {
  purpose: 'general' | 'support' | 'admin';
  senderName: string;
  senderEmail: string;
  phone?: string;
  subject: string;
  message: string;
}): Promise<SendEmailResult> {
  const brand = getBrandContactConfig();
  const identity = getEmailIdentityForPurpose(params.purpose);
  const recipient =
    params.purpose === 'admin'
      ? brand.adminEmail
      : params.purpose === 'support'
        ? brand.supportEmail
        : brand.generalEmail;

  const rendered = renderBrandedPlatformEmail({
    category: 'general',
    subject: `[${params.purpose.toUpperCase()} Enquiry] ${params.subject}`,
    heading: `Website Enquiry (${params.purpose.toUpperCase()})`,
    bodyHtml: `
      <p><strong>Name:</strong> ${escapeHtml(params.senderName)}</p>
      <p><strong>Email:</strong> ${escapeHtml(params.senderEmail)}</p>
      ${params.phone ? `<p><strong>Telephone / WhatsApp:</strong> ${escapeHtml(params.phone)}</p>` : ''}
      <p style="white-space:pre-wrap;">${escapeHtml(params.message)}</p>
    `,
    ctaLabel: 'Open HOSPITALITY OS',
    ctaUrl: brand.websiteUrl,
    tokens: {},
    footerText: `${brand.parentCompany} • ${brand.brandName} • ${brand.websiteUrl} • ${brand.phone}`,
    supportEmail: brand.supportEmail,
  });

  return sendTransactionalEmail({
    from: identity.from,
    to: recipient,
    replyTo: params.senderEmail,
    subject: rendered.subject,
    text: rendered.text,
    html: rendered.html,
    auditContext: {
      category: 'general',
      recipientName: params.senderName,
      actorName: `Public Contact (${params.purpose})`,
    },
  });
}
