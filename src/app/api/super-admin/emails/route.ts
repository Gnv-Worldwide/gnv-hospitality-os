import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId, nowIso } from '@/lib/db/client';
import { PLATFORM_PERMISSIONS, requirePlatformPermission } from '@/lib/auth/platform-rbac';
import { requireSession } from '@/lib/auth/session';
import {
  cancelScheduledCampaign,
  createOrUpdateCampaign,
  duplicateCampaign,
  ensureDefaultEmailTemplates,
  executeEmailCampaign,
  getPlatformEmailSettings,
  listBusinessEmailDirectory,
  previewCampaignEmail,
  resolveCampaignAudienceContacts,
  retryFailedEmailLogs,
  sendCampaignTestEmail,
  updatePlatformEmailSettings,
} from '@/lib/email/centre';
import { getEmailProviderConfigStatus } from '@/lib/email/mailer';
import { EMAIL_CATEGORY_META, EmailCategory } from '@/lib/email/templates';
import { runScheduledMaintenance } from '@/lib/saas/maintenance';
import { handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const raw = await requireSession(req);
    const db = await getDb();
    await requirePlatformPermission(raw, PLATFORM_PERMISSIONS.PLATFORM_EMAILS_VIEW, { db });

    const { searchParams } = new URL(req.url);
    await ensureDefaultEmailTemplates(db);

    if (searchParams.get('action') === 'preview_audience') {
      const audienceType = (searchParams.get('audienceType') || 'all') as
        | 'all'
        | 'active'
        | 'expired'
        | 'expiring_soon'
        | 'plan'
        | 'selected';
      const category = (searchParams.get('category') || 'platform_updates') as EmailCategory;
      const planCode = searchParams.get('planCode') || undefined;
      const bizIdsParam = searchParams.get('businessIds') || '';
      const businessIds = bizIdsParam ? bizIdsParam.split(',').filter(Boolean) : undefined;
      const contacts = await resolveCampaignAudienceContacts(db, {
        audienceType,
        planCode,
        businessIds,
        category,
      });
      return NextResponse.json({
        recipientCount: contacts.length,
        uniqueBusinessesCount: new Set(contacts.map((c) => c.businessId)).size,
        recipients: contacts.slice(0, 100),
      });
    }

    const directory = await listBusinessEmailDirectory(db, {
      search: searchParams.get('search') || undefined,
      plan: searchParams.get('plan') || undefined,
      status: searchParams.get('status') || undefined,
      verified: (searchParams.get('verified') as 'all' | 'verified' | 'unverified') || 'all',
      regFrom: searchParams.get('regFrom') || undefined,
      regTo: searchParams.get('regTo') || undefined,
      expFrom: searchParams.get('expFrom') || undefined,
      expTo: searchParams.get('expTo') || undefined,
    });

    const campaigns = await db
      .prepare(`SELECT * FROM email_campaigns ORDER BY created_at DESC LIMIT 60`)
      .all();

    const logFilters: string[] = [];
    const logArgs: unknown[] = [];
    if (searchParams.get('campaignId')) {
      logFilters.push('l.campaign_id = ?');
      logArgs.push(searchParams.get('campaignId'));
    }
    if (searchParams.get('businessId')) {
      logFilters.push('l.business_id = ?');
      logArgs.push(searchParams.get('businessId'));
    }
    if (searchParams.get('logStatus')) {
      logFilters.push('l.status = ?');
      logArgs.push(searchParams.get('logStatus'));
    }
    const logWhere = logFilters.length > 0 ? `WHERE ${logFilters.join(' AND ')}` : '';
    const logs = await db
      .prepare(
        `SELECT l.*, b.name AS business_name, c.title AS campaign_title, c.campaign_ref
         FROM email_delivery_logs l
         LEFT JOIN businesses b ON b.id = l.business_id
         LEFT JOIN email_campaigns c ON c.id = l.campaign_id
         ${logWhere}
         ORDER BY l.created_at DESC LIMIT 150`
      )
      .all(...logArgs);

    const templates = await db
      .prepare(`SELECT * FROM email_templates ORDER BY is_system DESC, name ASC`)
      .all();

    const aggRows = (await db
      .prepare(`SELECT status, category FROM email_delivery_logs`)
      .all()) as Array<{ status: string; category: string }>;

    const bizCountRow = (await db.prepare(`SELECT COUNT(*) AS cnt FROM businesses`).get()) as { cnt: number };
    const primaryContacts = directory.filter((d) => d.isPrimary);

    const stats = {
      totalBusinesses: Number(bizCountRow?.cnt ?? 0),
      totalBusinessEmails: directory.length,
      verifiedEmailsCount: primaryContacts.filter((d) => d.emailVerified).length,
      deliveredCount: aggRows.filter((r) => r.status === 'delivered').length,
      acceptedCount: aggRows.filter((r) => r.status === 'accepted').length,
      pendingCount: aggRows.filter((r) => r.status === 'queued').length,
      failedCount: aggRows.filter((r) => r.status === 'failed').length,
      bouncedCount: aggRows.filter((r) => r.status === 'bounced' || r.status === 'suppressed').length,
      subscriptionRemindersSent: aggRows.filter(
        (r) => r.category === 'subscription' && ['accepted', 'delivered'].includes(r.status)
      ).length,
    };

    const [settings, providerStatus] = await Promise.all([
      getPlatformEmailSettings(db),
      Promise.resolve(getEmailProviderConfigStatus()),
    ]);

    return NextResponse.json({
      stats,
      directory,
      campaigns,
      logs,
      templates,
      settings,
      providerStatus,
      categories: EMAIL_CATEGORY_META,
    });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const raw = await requireSession(req);
    const db = await getDb();
    const { session: admin } = await requirePlatformPermission(
      raw,
      PLATFORM_PERMISSIONS.PLATFORM_EMAILS_MANAGE,
      { db }
    );
    const body = await req.json();
    const action = String(body.action || '');
    await ensureDefaultEmailTemplates(db);

    if (action === 'preview') {
      const rendered = await previewCampaignEmail(db, {
        category: (body.category || 'platform_updates') as EmailCategory,
        subject: String(body.subject || 'HOSPITALITY OS Communication'),
        heading: body.heading ? String(body.heading) : undefined,
        bodyHtml: String(body.bodyHtml || ''),
        imageUrl: body.imageUrl ? String(body.imageUrl) : undefined,
        ctaLabel: body.ctaLabel ? String(body.ctaLabel) : undefined,
        ctaUrl: body.ctaUrl ? String(body.ctaUrl) : undefined,
        maintenanceMeta: body.maintenanceMeta,
        sampleBusinessId: body.sampleBusinessId ? String(body.sampleBusinessId) : undefined,
      });
      return NextResponse.json({ ok: true, preview: rendered });
    }

    if (action === 'send_test') {
      const toEmail = String(body.toEmail || admin.email || '').trim().toLowerCase();
      if (!toEmail) {
        return NextResponse.json({ error: 'Test recipient email is required.' }, { status: 400 });
      }
      const res = await sendCampaignTestEmail(db, {
        toEmail,
        category: (body.category || 'platform_updates') as EmailCategory,
        subject: String(body.subject || ''),
        heading: body.heading ? String(body.heading) : undefined,
        bodyHtml: String(body.bodyHtml || ''),
        imageUrl: body.imageUrl ? String(body.imageUrl) : undefined,
        ctaLabel: body.ctaLabel ? String(body.ctaLabel) : undefined,
        ctaUrl: body.ctaUrl ? String(body.ctaUrl) : undefined,
        attachments: Array.isArray(body.attachments) ? body.attachments : undefined,
        maintenanceMeta: body.maintenanceMeta,
        actorUserId: admin.userId,
        actorName: admin.fullName,
      });
      return NextResponse.json({ ok: true, result: res });
    }

    if (action === 'save_draft' || action === 'schedule_campaign') {
      const camp = await createOrUpdateCampaign(db, {
        id: body.id ? String(body.id) : undefined,
        title: String(body.title || body.subject || 'Campaign'),
        category: (body.category || 'platform_updates') as EmailCategory,
        audienceType: body.audienceType || 'all',
        audienceFilter: body.audienceFilter || {},
        subject: String(body.subject || ''),
        heading: body.heading ? String(body.heading) : undefined,
        bodyHtml: String(body.bodyHtml || ''),
        imageUrl: body.imageUrl ? String(body.imageUrl) : undefined,
        ctaLabel: body.ctaLabel ? String(body.ctaLabel) : undefined,
        ctaUrl: body.ctaUrl ? String(body.ctaUrl) : undefined,
        attachments: Array.isArray(body.attachments) ? body.attachments : undefined,
        maintenanceMeta: body.maintenanceMeta || {},
        scheduledFor: action === 'schedule_campaign' ? String(body.scheduledFor || new Date().toISOString()) : null,
        actorUserId: admin.userId,
        actorName: admin.fullName,
      });
      return NextResponse.json({ ok: true, campaign: camp }, { status: body.id ? 200 : 201 });
    }

    if (action === 'send_now' || action === 'broadcast') {
      let campaignId = body.campaignId ? String(body.campaignId) : '';
      if (!campaignId) {
        const created = await createOrUpdateCampaign(db, {
          title: String(body.title || body.subject || 'Broadcast'),
          category: (body.category || 'platform_updates') as EmailCategory,
          audienceType: body.audienceType || 'all',
          audienceFilter: body.audienceFilter || {},
          subject: String(body.subject || ''),
          heading: body.heading ? String(body.heading) : undefined,
          bodyHtml: String(body.bodyHtml || ''),
          imageUrl: body.imageUrl ? String(body.imageUrl) : undefined,
          ctaLabel: body.ctaLabel ? String(body.ctaLabel) : undefined,
          ctaUrl: body.ctaUrl ? String(body.ctaUrl) : undefined,
          attachments: Array.isArray(body.attachments) ? body.attachments : undefined,
          maintenanceMeta: body.maintenanceMeta || {},
          scheduledFor: null,
          actorUserId: admin.userId,
          actorName: admin.fullName,
        });
        campaignId = String(created.id);
      }
      const executed = await executeEmailCampaign(db, campaignId, {
        userId: admin.userId,
        fullName: admin.fullName,
      });
      return NextResponse.json({ ok: true, campaign: executed });
    }

    if (action === 'cancel_campaign') {
      const res = await cancelScheduledCampaign(db, String(body.campaignId || ''), {
        userId: admin.userId,
        fullName: admin.fullName,
      });
      return NextResponse.json(res);
    }

    if (action === 'duplicate_campaign') {
      const dup = await duplicateCampaign(db, String(body.campaignId || ''), {
        userId: admin.userId,
        fullName: admin.fullName,
      });
      return NextResponse.json({ ok: true, campaign: dup }, { status: 201 });
    }

    if (action === 'retry_failed') {
      const res = await retryFailedEmailLogs(
        db,
        {
          campaignId: body.campaignId ? String(body.campaignId) : undefined,
          logId: body.logId ? String(body.logId) : undefined,
        },
        { userId: admin.userId, fullName: admin.fullName }
      );
      return NextResponse.json({ ok: true, ...res });
    }

    if (action === 'update_settings') {
      const next = await updatePlatformEmailSettings(db, {
        senderName: body.senderName,
        senderEmail: body.senderEmail,
        replyToEmail: body.replyToEmail,
        supportEmail: body.supportEmail,
        footerText: body.footerText,
        reminderIntervals: body.reminderIntervals,
        sendPostExpiryReminder: body.sendPostExpiryReminder,
        batchSize: body.batchSize,
        rateLimitDelayMs: body.rateLimitDelayMs,
        domainVerified: body.domainVerified,
        actorUserId: admin.userId,
        actorName: admin.fullName,
      });
      return NextResponse.json({ ok: true, settings: next });
    }

    if (action === 'save_template') {
      const now = nowIso();
      const id = body.id ? String(body.id) : newId('etpl');
      const existing = body.id
        ? await db.prepare(`SELECT id FROM email_templates WHERE id = ?`).get(id)
        : undefined;
      if (existing) {
        await db
          .prepare(
            `UPDATE email_templates
             SET name = ?, category = ?, subject_template = ?, heading_template = ?,
                 body_html_template = ?, cta_label = ?, cta_url = ?, updated_at = ?
             WHERE id = ?`
          )
          .run(
            String(body.name),
            String(body.category || 'general'),
            String(body.subjectTemplate || ''),
            String(body.headingTemplate || ''),
            String(body.bodyHtmlTemplate || ''),
            String(body.ctaLabel || ''),
            String(body.ctaUrl || ''),
            now,
            id
          );
      } else {
        const code = `tpl_${id.slice(-8)}`;
        await db
          .prepare(
            `INSERT INTO email_templates
             (id, code, name, category, subject_template, heading_template, body_html_template, cta_label, cta_url, is_system, created_by_user_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`
          )
          .run(
            id,
            code,
            String(body.name || 'Custom Template'),
            String(body.category || 'general'),
            String(body.subjectTemplate || ''),
            String(body.headingTemplate || ''),
            String(body.bodyHtmlTemplate || ''),
            String(body.ctaLabel || ''),
            String(body.ctaUrl || ''),
            admin.userId,
            now,
            now
          );
      }
      return NextResponse.json({ ok: true, id }, { status: existing ? 200 : 201 });
    }

    if (action === 'run_scheduler_now') {
      const refDate = body.referenceDate ? new Date(String(body.referenceDate)) : new Date();
      const summary = await runScheduledMaintenance(db, refDate);
      return NextResponse.json({ ok: true, summary });
    }

    return NextResponse.json({ error: 'Unsupported email centre action' }, { status: 400 });
  } catch (err) {
    return handleApiError(err);
  }
}
