import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId, nowIso, withPlatformAdminTransaction } from '@/lib/db/client';
import {
  assertBusinessInSpecialistScope,
  buildSqlBusinessScopeFilter,
  getSpecialistScopedBusinessIds,
  PLATFORM_PERMISSIONS,
  requirePlatformPermission,
} from '@/lib/auth/platform-rbac';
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
import { handleApiError, MAX_GUEST_ID_JSON_REQUEST_BYTES, parseBoundedJson } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const raw = await requireSession(req);
    const db = await getDb();
    const { session: admin, authority } = await requirePlatformPermission(
      raw,
      PLATFORM_PERMISSIONS.PLATFORM_EMAILS_VIEW,
      { db }
    );

    const { searchParams } = new URL(req.url);
    const allowedBusinessIds = getSpecialistScopedBusinessIds(authority);

    const runRead = async (exec: typeof db) => {
      await ensureDefaultEmailTemplates(exec);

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
        const requestedIds = bizIdsParam ? bizIdsParam.split(',').filter(Boolean) : undefined;
        const scopedBusinessIds = allowedBusinessIds
          ? requestedIds
            ? requestedIds.filter((id) => allowedBusinessIds.includes(id))
            : allowedBusinessIds
          : requestedIds;
        const contacts = await resolveCampaignAudienceContacts(exec, {
          audienceType: allowedBusinessIds && audienceType === 'all' ? 'selected' : audienceType,
          planCode,
          businessIds: scopedBusinessIds,
          category,
        });
        const filteredContacts = allowedBusinessIds
          ? contacts.filter((c) => allowedBusinessIds.includes(c.businessId))
          : contacts;
        return {
          recipientCount: filteredContacts.length,
          uniqueBusinessesCount: new Set(filteredContacts.map((c) => c.businessId)).size,
          recipients: filteredContacts.slice(0, 100),
        };
      }

      const directoryAll = await listBusinessEmailDirectory(exec, {
        search: searchParams.get('search') || undefined,
        plan: searchParams.get('plan') || undefined,
        status: searchParams.get('status') || undefined,
        verified: (searchParams.get('verified') as 'all' | 'verified' | 'unverified') || 'all',
        regFrom: searchParams.get('regFrom') || undefined,
        regTo: searchParams.get('regTo') || undefined,
        expFrom: searchParams.get('expFrom') || undefined,
        expTo: searchParams.get('expTo') || undefined,
      });
      const directory = allowedBusinessIds
        ? directoryAll.filter((d) => allowedBusinessIds.includes(d.businessId))
        : directoryAll;

      const campaigns = await exec
        .prepare(`SELECT * FROM email_campaigns ORDER BY created_at DESC LIMIT 60`)
        .all();

      const logFilters: string[] = [];
      const logArgs: unknown[] = [];
      const fLogBiz = buildSqlBusinessScopeFilter('l.business_id', allowedBusinessIds);
      if (fLogBiz.clause) {
        logFilters.push(fLogBiz.clause.replace(/^\s*AND\s+/, ''));
        logArgs.push(...fLogBiz.args);
      }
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
      const logs = await exec
        .prepare(
          `SELECT l.*, b.name AS business_name, c.title AS campaign_title, c.campaign_ref
           FROM email_delivery_logs l
           LEFT JOIN businesses b ON b.id = l.business_id
           LEFT JOIN email_campaigns c ON c.id = l.campaign_id
           ${logWhere}
           ORDER BY l.created_at DESC LIMIT 150`
        )
        .all(...logArgs);

      const templates = await exec
        .prepare(`SELECT * FROM email_templates ORDER BY is_system DESC, name ASC`)
        .all();

      const aggFilter = buildSqlBusinessScopeFilter('business_id', allowedBusinessIds);
      const aggWhere = aggFilter.clause ? `WHERE ${aggFilter.clause.replace(/^\s*AND\s+/, '')}` : '';
      const aggRows = (await exec
        .prepare(
          `SELECT status, category, COUNT(*) AS cnt
           FROM email_delivery_logs
           ${aggWhere}
           GROUP BY status, category`
        )
        .all(...aggFilter.args)) as Array<{ status: string; category: string; cnt: number }>;

      const bizScopeFilter = buildSqlBusinessScopeFilter('id', allowedBusinessIds);
      const bizWhere = bizScopeFilter.clause ? `WHERE ${bizScopeFilter.clause.replace(/^\s*AND\s+/, '')}` : '';
      const bizCountRow = (await exec
        .prepare(`SELECT COUNT(*) AS cnt FROM businesses ${bizWhere}`)
        .get(...bizScopeFilter.args)) as { cnt: number };
      const primaryContacts = directory.filter((d) => d.isPrimary);

      const sumBy = (pred: (r: { status: string; category: string; cnt: number }) => boolean) =>
        aggRows.reduce((acc, r) => (pred(r) ? acc + Number(r.cnt || 0) : acc), 0);

      const stats = {
        totalBusinesses: Number(bizCountRow?.cnt ?? 0),
        totalBusinessEmails: directory.length,
        verifiedEmailsCount: primaryContacts.filter((d) => d.emailVerified).length,
        deliveredCount: sumBy((r) => r.status === 'delivered'),
        acceptedCount: sumBy((r) => r.status === 'accepted'),
        pendingCount: sumBy((r) => r.status === 'queued'),
        failedCount: sumBy((r) => r.status === 'failed'),
        bouncedCount: sumBy((r) => r.status === 'bounced' || r.status === 'suppressed'),
        subscriptionRemindersSent: sumBy(
          (r) => r.category === 'subscription' && ['accepted', 'delivered'].includes(r.status)
        ),
      };

      const [settings, providerStatus] = await Promise.all([
        getPlatformEmailSettings(exec),
        Promise.resolve(getEmailProviderConfigStatus()),
      ]);

      return {
        stats,
        directory,
        campaigns,
        logs,
        templates,
        settings,
        providerStatus,
        categories: EMAIL_CATEGORY_META,
      };
    };

    const payload =
      db.dialect === 'postgres' ? await withPlatformAdminTransaction(admin.userId, runRead) : await runRead(db);

    return NextResponse.json(payload);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const raw = await requireSession(req);
    const db = await getDb();
    const { session: admin, authority } = await requirePlatformPermission(
      raw,
      PLATFORM_PERMISSIONS.PLATFORM_EMAILS_MANAGE,
      { db }
    );
    const allowedBusinessIds = getSpecialistScopedBusinessIds(authority);
    const body = await parseBoundedJson<Record<string, any>>(req, MAX_GUEST_ID_JSON_REQUEST_BYTES);
    const action = String(body.action || '');

    const assertFilterWithinScope = (filterJsonOrObj: unknown) => {
      if (!allowedBusinessIds) return;
      let parsed: Record<string, unknown> = {};
      if (typeof filterJsonOrObj === 'string') {
        try {
          parsed = JSON.parse(filterJsonOrObj) as Record<string, unknown>;
        } catch {
          parsed = {};
        }
      } else if (filterJsonOrObj && typeof filterJsonOrObj === 'object') {
        parsed = filterJsonOrObj as Record<string, unknown>;
      }
      const targetIds = Array.isArray(parsed.businessIds)
        ? parsed.businessIds.map((v) => String(v || '').trim()).filter(Boolean)
        : [];
      if (targetIds.length === 0) {
        assertBusinessInSpecialistScope(authority, null, 'send platform-wide or unscoped email campaigns');
      }
      for (const bid of targetIds) {
        assertBusinessInSpecialistScope(authority, bid, 'target emails for an unassigned business');
      }
    };

    const runAction = async (exec: typeof db) => {
      await ensureDefaultEmailTemplates(exec);

      if (allowedBusinessIds) {
        if (action === 'update_settings' || action === 'save_template' || action === 'run_scheduler_now') {
          assertBusinessInSpecialistScope(authority, null, 'modify global platform email settings or templates');
        }
        if (action === 'preview' && body.sampleBusinessId) {
          assertBusinessInSpecialistScope(authority, String(body.sampleBusinessId), 'preview emails for an unassigned business');
        }
        if (action === 'send_test' && (body.sampleBusinessId || body.businessId)) {
          assertBusinessInSpecialistScope(
            authority,
            String(body.sampleBusinessId || body.businessId),
            'send test emails for an unassigned business'
          );
        }
        if (action === 'save_draft' || action === 'schedule_campaign' || action === 'send_now' || action === 'broadcast') {
          const existingCampaignId = body.campaignId ? String(body.campaignId) : body.id ? String(body.id) : '';
          if (existingCampaignId) {
            const campRow = (await exec
              .prepare(`SELECT audience_type, audience_filter_json FROM email_campaigns WHERE id = ? LIMIT 1`)
              .get(existingCampaignId)) as { audience_type?: string; audience_filter_json?: string } | undefined;
            if (!campRow) {
              return { status: 404 as const, body: { error: 'Campaign not found.' } };
            }
            assertFilterWithinScope(campRow.audience_filter_json || '{}');
          } else {
            const explicitFilter =
              body.audienceFilter && typeof body.audienceFilter === 'object'
                ? body.audienceFilter
                : body.businessId
                ? { businessIds: [String(body.businessId)] }
                : {};
            assertFilterWithinScope(explicitFilter);
          }
        }
        if (action === 'cancel_campaign' || action === 'duplicate_campaign') {
          const campRow = (await exec
            .prepare(`SELECT audience_filter_json FROM email_campaigns WHERE id = ? LIMIT 1`)
            .get(String(body.campaignId || ''))) as { audience_filter_json?: string } | undefined;
          if (!campRow) {
            return { status: 404 as const, body: { error: 'Campaign not found.' } };
          }
          assertFilterWithinScope(campRow.audience_filter_json || '{}');
        }
        if (action === 'retry_failed') {
          if (body.logId) {
            const logRow = (await exec
              .prepare(`SELECT business_id FROM email_delivery_logs WHERE id = ? LIMIT 1`)
              .get(String(body.logId))) as { business_id?: string | null } | undefined;
            if (!logRow) {
              return { status: 404 as const, body: { error: 'Email delivery log not found.' } };
            }
            assertBusinessInSpecialistScope(authority, logRow.business_id || null, 'retry emails for an unassigned business');
          } else if (body.campaignId) {
            const campRow = (await exec
              .prepare(`SELECT audience_filter_json FROM email_campaigns WHERE id = ? LIMIT 1`)
              .get(String(body.campaignId))) as { audience_filter_json?: string } | undefined;
            if (!campRow) {
              return { status: 404 as const, body: { error: 'Campaign not found.' } };
            }
            assertFilterWithinScope(campRow.audience_filter_json || '{}');
          } else {
            assertBusinessInSpecialistScope(authority, null, 'retry failed emails across all businesses');
          }
        }
      }

      if (action === 'preview') {
        const rendered = await previewCampaignEmail(exec, {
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
        return { status: 200 as const, body: { ok: true, preview: rendered } };
      }

      if (action === 'send_test') {
        const toEmail = String(body.toEmail || admin.email || '').trim().toLowerCase();
        if (!toEmail) {
          return { status: 400 as const, body: { error: 'Test recipient email is required.' } };
        }
        const res = await sendCampaignTestEmail(exec, {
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
        return { status: 200 as const, body: { ok: true, result: res } };
      }

      if (action === 'save_draft' || action === 'schedule_campaign') {
        const camp = await createOrUpdateCampaign(exec, {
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
        return { status: (body.id ? 200 : 201) as 200 | 201, body: { ok: true, campaign: camp } };
      }

      if (action === 'send_now' || action === 'broadcast') {
        let campaignId = body.campaignId ? String(body.campaignId) : '';
        if (!campaignId) {
          const created = await createOrUpdateCampaign(exec, {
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
        const executed = await executeEmailCampaign(exec, campaignId, {
          userId: admin.userId,
          fullName: admin.fullName,
        });
        return { status: 200 as const, body: { ok: true, campaign: executed } };
      }

      if (action === 'cancel_campaign') {
        const res = await cancelScheduledCampaign(exec, String(body.campaignId || ''), {
          userId: admin.userId,
          fullName: admin.fullName,
        });
        return { status: 200 as const, body: res };
      }

      if (action === 'duplicate_campaign') {
        const dup = await duplicateCampaign(exec, String(body.campaignId || ''), {
          userId: admin.userId,
          fullName: admin.fullName,
        });
        return { status: 201 as const, body: { ok: true, campaign: dup } };
      }

      if (action === 'retry_failed') {
        const res = await retryFailedEmailLogs(
          exec,
          {
            campaignId: body.campaignId ? String(body.campaignId) : undefined,
            logId: body.logId ? String(body.logId) : undefined,
          },
          { userId: admin.userId, fullName: admin.fullName }
        );
        return { status: 200 as const, body: { ok: true, ...res } };
      }

      if (action === 'update_settings') {
        const next = await updatePlatformEmailSettings(exec, {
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
        return { status: 200 as const, body: { ok: true, settings: next } };
      }

      if (action === 'save_template') {
        const now = nowIso();
        const id = body.id ? String(body.id) : newId('etpl');
        const existing = body.id
          ? await exec.prepare(`SELECT id FROM email_templates WHERE id = ?`).get(id)
          : undefined;
        if (existing) {
          await exec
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
          await exec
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
        return { status: (existing ? 200 : 201) as 200 | 201, body: { ok: true, id } };
      }

      if (action === 'run_scheduler_now') {
        const refDate = body.referenceDate ? new Date(String(body.referenceDate)) : new Date();
        const summary = await runScheduledMaintenance(exec, refDate);
        return { status: 200 as const, body: { ok: true, summary } };
      }

      return { status: 400 as const, body: { error: 'Unsupported email centre action' } };
    };

    const outcome =
      db.dialect === 'postgres' ? await withPlatformAdminTransaction(admin.userId, runAction) : await runAction(db);

    return NextResponse.json(outcome.body, { status: outcome.status });
  } catch (err) {
    return handleApiError(err);
  }
}
