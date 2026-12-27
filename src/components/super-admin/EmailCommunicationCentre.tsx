'use client';

import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Bold,
  Calendar,
  CheckCircle2,
  Copy,
  Eye,
  FileText,
  Italic,
  Link2,
  List,
  ListOrdered,
  Mail,
  Paperclip,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Settings,
  Users,
  XCircle,
} from 'lucide-react';
import { MAX_GUEST_ID_UPLOAD_BYTES, MAX_GUEST_ID_UPLOAD_LABEL, validateClientUploadFiles } from '@/lib/utils/format';

interface DirectoryEntry {
  contactId: string;
  businessId: string;
  businessName: string;
  email: string;
  isPrimary: boolean;
  emailVerified: boolean;
  accountStatus: string;
  registrationDate: string;
  subscriptionPlanCode: string;
  subscriptionPlanName: string;
  subscriptionStatus: string;
  subscriptionExpiryDate: string | null;
  allowProductUpdates: boolean;
  allowMarketing: boolean;
  suppressed: boolean;
  suppressionReason: string;
}

export function EmailCommunicationCentre() {
  const [subTab, setSubTab] = useState<'overview' | 'compose' | 'directory' | 'campaigns' | 'logs' | 'settings'>('overview');
  const [loading, setLoading] = useState(false);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');

  const [data, setData] = useState<{
    stats: Record<string, number>;
    directory: DirectoryEntry[];
    campaigns: Array<Record<string, unknown>>;
    logs: Array<Record<string, unknown>>;
    templates: Array<Record<string, unknown>>;
    settings: {
      senderName: string;
      senderEmail: string;
      replyToEmail: string;
      supportEmail: string;
      footerText: string;
      reminderIntervals: number[];
      sendPostExpiryReminder: boolean;
      batchSize: number;
      rateLimitDelayMs: number;
      domainVerified: boolean;
    };
    providerStatus: {
      configured: boolean;
      activeProvider: string;
      hasResend: boolean;
      hasSmtp: boolean;
      hasWebhookSecret: boolean;
      fromAddress: string;
    };
  } | null>(null);

  // Directory filters
  const [dirFilters, setDirFilters] = useState({
    search: '',
    plan: '',
    status: '',
    verified: 'all',
    regFrom: '',
    expTo: '',
  });
  const [selectedBizIds, setSelectedBizIds] = useState<string[]>([]);

  // Composer state
  const [compForm, setCompForm] = useState({
    id: '',
    title: '',
    category: 'platform_updates' as 'platform_updates' | 'maintenance' | 'announcements' | 'general' | 'subscription',
    audienceType: 'all' as 'all' | 'active' | 'expired' | 'expiring_soon' | 'plan' | 'selected',
    planCode: 'essential',
    subject: '',
    heading: '',
    bodyHtml: '<p>Dear <strong>{{business_name}}</strong>,</p><p>Write your message here...</p>',
    imageUrl: '',
    ctaLabel: 'Open Manager Dashboard',
    ctaUrl: '/manager',
    scheduledFor: '',
    maintDate: '',
    maintTime: '',
    maintDuration: '',
    maintAffected: '',
  });
  const [attachments, setAttachments] = useState<Array<{ filename: string; contentBase64: string; contentType: string }>>([]);
  const [testEmail, setTestEmail] = useState('');
  const [previewHtml, setPreviewHtml] = useState<{ subject: string; html: string } | null>(null);
  const [confirmBroadcast, setConfirmBroadcast] = useState<{ count: number; uniqueBusinesses: number } | null>(null);
  const [selectedCampaignLogs, setSelectedCampaignLogs] = useState<{ title: string; campaignId: string } | null>(null);

  // Settings form
  const [settingsForm, setSettingsForm] = useState({
    senderName: '',
    senderEmail: '',
    replyToEmail: '',
    supportEmail: '',
    footerText: '',
    reminderIntervalsText: '30, 14, 7, 3, 1, 0',
    sendPostExpiryReminder: true,
    batchSize: '25',
    rateLimitDelayMs: '40',
    domainVerified: false,
  });

  const loadCentre = useCallback(async () => {
    const qs = new URLSearchParams();
    if (dirFilters.search) qs.set('search', dirFilters.search);
    if (dirFilters.plan) qs.set('plan', dirFilters.plan);
    if (dirFilters.status) qs.set('status', dirFilters.status);
    if (dirFilters.verified && dirFilters.verified !== 'all') qs.set('verified', dirFilters.verified);
    if (dirFilters.regFrom) qs.set('regFrom', dirFilters.regFrom);
    if (dirFilters.expTo) qs.set('expTo', dirFilters.expTo);
    if (selectedCampaignLogs?.campaignId) qs.set('campaignId', selectedCampaignLogs.campaignId);

    const res = await fetch(`/api/super-admin/emails?${qs.toString()}`);
    if (res.ok) {
      const json = await res.json();
      setData(json);
      if (json.settings && !settingsForm.senderEmail) {
        setSettingsForm({
          senderName: json.settings.senderName || '',
          senderEmail: json.settings.senderEmail || '',
          replyToEmail: json.settings.replyToEmail || '',
          supportEmail: json.settings.supportEmail || '',
          footerText: json.settings.footerText || '',
          reminderIntervalsText: (json.settings.reminderIntervals || [30, 14, 7, 3, 1, 0]).join(', '),
          sendPostExpiryReminder: Boolean(json.settings.sendPostExpiryReminder),
          batchSize: String(json.settings.batchSize || 25),
          rateLimitDelayMs: String(json.settings.rateLimitDelayMs ?? 40),
          domainVerified: Boolean(json.settings.domainVerified),
        });
      }
    }
  }, [dirFilters, selectedCampaignLogs?.campaignId, settingsForm.senderEmail]);

  useEffect(() => {
    loadCentre();
  }, [loadCentre]);

  const applyRichTag = (snippet: string) => {
    setCompForm((f) => ({ ...f, bodyHtml: `${f.bodyHtml}${snippet}` }));
  };

  const applyTemplate = (tpl: Record<string, unknown>) => {
    setCompForm((f) => ({
      ...f,
      title: String(tpl.name || ''),
      category: String(tpl.category || 'general') as typeof f.category,
      subject: String(tpl.subject_template || ''),
      heading: String(tpl.heading_template || ''),
      bodyHtml: String(tpl.body_html_template || ''),
      ctaLabel: String(tpl.cta_label || ''),
      ctaUrl: String(tpl.cta_url || ''),
    }));
    setMsg(`Loaded template "${String(tpl.name)}".`);
  };

  const handleOpenConfirmBroadcast = async () => {
    setErr('');
    if (!compForm.subject.trim() || !compForm.bodyHtml.trim()) {
      setErr('Enter an email subject and message body first.');
      return;
    }
    const qs = new URLSearchParams({
      action: 'preview_audience',
      audienceType: compForm.audienceType,
      category: compForm.category,
      planCode: compForm.planCode,
      businessIds: selectedBizIds.join(','),
    });
    const res = await fetch(`/api/super-admin/emails?${qs.toString()}`);
    const json = await res.json();
    if (!res.ok) {
      setErr(json.error || 'Could not calculate recipient count');
      return;
    }
    setConfirmBroadcast({
      count: Number(json.recipientCount || 0),
      uniqueBusinesses: Number(json.uniqueBusinessesCount || 0),
    });
  };

  const buildComposerPayload = (action: string) => ({
    action,
    id: compForm.id || undefined,
    title: compForm.title || compForm.subject,
    category: compForm.category,
    audienceType: compForm.audienceType,
    audienceFilter: {
      planCode: compForm.audienceType === 'plan' ? compForm.planCode : undefined,
      businessIds: compForm.audienceType === 'selected' ? selectedBizIds : undefined,
    },
    subject: compForm.subject,
    heading: compForm.heading || compForm.subject,
    bodyHtml: compForm.bodyHtml,
    imageUrl: compForm.imageUrl,
    ctaLabel: compForm.ctaLabel,
    ctaUrl: compForm.ctaUrl,
    attachments,
    scheduledFor: compForm.scheduledFor ? new Date(compForm.scheduledFor).toISOString() : null,
    maintenanceMeta:
      compForm.category === 'maintenance'
        ? {
            date: compForm.maintDate,
            time: compForm.maintTime,
            duration: compForm.maintDuration,
            affectedServices: compForm.maintAffected,
          }
        : undefined,
  });

  const handleExecuteAction = async (payload: Record<string, unknown>, successText: string) => {
    setLoading(true);
    setErr('');
    setMsg('');
    try {
      const res = await fetch('/api/super-admin/emails', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (!res.ok) {
        setErr(json.error || 'Action failed');
        return null;
      }
      setMsg(successText);
      await loadCentre();
      return json;
    } finally {
      setLoading(false);
    }
  };

  if (!data) {
    return (
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 text-xs text-[var(--text-secondary)]">
        Loading GNV Central Email Communication Centre...
      </div>
    );
  }

  const s = data.stats;

  return (
    <div className="space-y-5 text-xs">
      {/* Top Action Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-bold flex items-center gap-2">
            <Mail className="w-5 h-5 text-sky-400" />
            Central Email Communication & Notification Centre
          </h2>
          <p className="text-[var(--text-secondary)]">
            Direct GNV Worldwide broadcasts, automatic business email directory, & configurable annual renewal reminders
          </p>
        </div>
        <button
          type="button"
          onClick={() => {
            setCompForm((f) => ({ ...f, audienceType: 'all', id: '' }));
            setSubTab('compose');
          }}
          className="inline-flex items-center gap-2 rounded-xl bg-sky-600 hover:bg-sky-500 text-white px-4 py-2.5 font-bold shadow"
        >
          <Send className="w-4 h-4" /> SEND EMAIL TO ALL BUSINESSES
        </button>
      </div>

      {/* Warning banner when provider or domain verification isn't complete */}
      {(!data.providerStatus.configured || !data.settings.domainVerified) && (
        <div className="rounded-2xl border border-amber-500/40 bg-amber-500/10 p-3.5 flex flex-wrap items-center justify-between gap-2 text-amber-200">
          <div className="flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
            <div>
              <strong>Email Infrastructure Notice:</strong>{' '}
              {!data.providerStatus.configured
                ? 'Live transactional provider (RESEND_API_KEY or SMTP_HOST/USER/PASS) is not set in .env — outbound attempts will log failure/dev fallback instead of claiming live delivery.'
                : 'Sending domain verification (SPF/DKIM/DMARC) is not yet marked verified in Email Settings.'}
            </div>
          </div>
          <button
            type="button"
            onClick={() => setSubTab('settings')}
            className="px-3 py-1 rounded-lg bg-amber-500/20 text-amber-200 font-semibold"
          >
            Configure Email Settings
          </button>
        </div>
      )}

      {(msg || err) && (
        <div
          className={`rounded-xl border px-4 py-2.5 flex items-center justify-between gap-2 ${
            err ? 'border-rose-500/40 bg-rose-500/10 text-rose-300' : 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
          }`}
        >
          <span>{err || msg}</span>
          <button type="button" onClick={() => { setErr(''); setMsg(''); }} className="font-bold">Dismiss</button>
        </div>
      )}

      {/* Sub-Navigation Pills */}
      <div className="flex flex-wrap gap-1.5">
        {[
          { id: 'overview', label: 'Overview & Stats' },
          { id: 'compose', label: 'Compose Broadcast' },
          { id: 'directory', label: `Business Directory (${data.directory.length})` },
          { id: 'campaigns', label: `Campaigns (${data.campaigns.length})` },
          { id: 'logs', label: `Delivery & Audit Logs (${data.logs.length})` },
          { id: 'settings', label: 'Email & Reminder Settings' },
        ].map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => setSubTab(t.id as typeof subTab)}
            className={`px-3 py-2 rounded-xl border font-semibold transition ${
              subTab === t.id
                ? 'bg-sky-600 text-white border-sky-500'
                : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* 1. OVERVIEW KPIs */}
      {subTab === 'overview' && (
        <div className="space-y-5">
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
            {[
              ['Registered Businesses', s.totalBusinesses, 'On platform', 'text-[var(--text-primary)]'],
              ['Directory Emails', s.totalBusinessEmails, `${s.verifiedEmailsCount} verified primary`, 'text-sky-400'],
              ['Delivered (Webhook)', s.deliveredCount, `${s.acceptedCount} provider accepted`, 'text-emerald-400'],
              ['Pending / Queued', s.pendingCount, `${s.subscriptionRemindersSent} expiry reminders`, 'text-amber-400'],
              ['Failed / Bounced', `${s.failedCount} / ${s.bouncedCount}`, 'Retry or suppressed', 'text-rose-400'],
            ].map(([label, val, sub, cls]) => (
              <div key={String(label)} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
                <div className="text-[11px] text-[var(--text-secondary)]">{label}</div>
                <div className={`text-xl font-bold tabular-nums mt-1 ${cls}`}>{String(val)}</div>
                <div className="text-[10px] text-[var(--text-secondary)] mt-0.5">{sub}</div>
              </div>
            ))}
          </div>

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={loading}
              onClick={() =>
                handleExecuteAction(
                  { action: 'run_scheduler_now' },
                  'Executed automated subscription reminder & scheduled email sweep.'
                )
              }
              className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white px-4 py-2 font-semibold"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              Run Expiry Reminders & Scheduled Campaigns Now
            </button>
            <button
              type="button"
              onClick={() => setSubTab('compose')}
              className="inline-flex items-center gap-1.5 rounded-xl border border-sky-500/40 text-sky-400 px-4 py-2 font-semibold"
            >
              <Send className="w-3.5 h-3.5" /> Open Broadcast Composer
            </button>
          </div>

          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
            <h3 className="text-sm font-bold">Recent Email Campaigns</h3>
            {data.campaigns.length === 0 ? (
              <p className="text-[var(--text-secondary)]">No email campaigns created yet.</p>
            ) : (
              <div className="space-y-2">
                {data.campaigns.slice(0, 6).map((c) => (
                  <div key={String(c.id)} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-3 flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="font-semibold">
                        {String(c.title)} <span className="font-mono text-sky-400">({String(c.campaign_ref)})</span>
                      </div>
                      <div className="text-[11px] text-[var(--text-secondary)]">
                        {String(c.category)} • Audience: {String(c.audience_type)} • Recipients: {String(c.total_recipients)} (Accepted: {String(c.accepted_count)}, Delivered: {String(c.delivered_count)}, Failed: {String(c.failed_count)}, Bounced: {String(c.bounced_count)})
                      </div>
                    </div>
                    <span className="px-2.5 py-0.5 rounded-full bg-sky-500/15 text-sky-400 uppercase text-[10px] font-bold">
                      {String(c.status)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* 2. COMPOSER */}
      {subTab === 'compose' && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
          <div className="lg:col-span-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-bold">Broadcast & Notification Email Composer</h3>
              <select
                defaultValue=""
                onChange={(e) => {
                  const found = data.templates.find((t) => String(t.id) === e.target.value);
                  if (found) applyTemplate(found);
                }}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-1.5"
              >
                <option value="">Load Saved / System Template...</option>
                {data.templates.map((t) => (
                  <option key={String(t.id)} value={String(t.id)}>{String(t.name)}</option>
                ))}
              </select>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-[var(--text-secondary)] mb-1">Email Category</label>
                <select
                  value={compForm.category}
                  onChange={(e) => setCompForm((f) => ({ ...f, category: e.target.value as typeof f.category }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                >
                  <option value="platform_updates">Platform Updates (Features & Upgrades)</option>
                  <option value="maintenance">Maintenance Notification</option>
                  <option value="announcements">Important Announcements & Policy</option>
                  <option value="general">General Business Communication</option>
                  <option value="subscription">Subscription Notification</option>
                </select>
              </div>
              <div>
                <label className="block text-[var(--text-secondary)] mb-1">Target Business Audience</label>
                <select
                  value={compForm.audienceType}
                  onChange={(e) => setCompForm((f) => ({ ...f, audienceType: e.target.value as typeof f.audienceType }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                >
                  <option value="all">All Registered Businesses</option>
                  <option value="active">Active Subscribers Only</option>
                  <option value="expired">Expired / Grace Subscriptions</option>
                  <option value="expiring_soon">Approaching Expiry (≤30 days)</option>
                  <option value="plan">Specific Subscription Plan</option>
                  <option value="selected">Selected Businesses ({selectedBizIds.length} chosen in Directory)</option>
                </select>
              </div>
            </div>

            {compForm.audienceType === 'plan' && (
              <select
                value={compForm.planCode}
                onChange={(e) => setCompForm((f) => ({ ...f, planCode: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              >
                <option value="essential">Essential Plan</option>
                <option value="professional">Professional Plan</option>
                <option value="enterprise">Enterprise Plan</option>
                <option value="custom_enterprise">Custom Enterprise Plan</option>
              </select>
            )}

            {compForm.category === 'maintenance' && (
              <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-3 grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <input
                  placeholder="Maintenance Date (e.g. Sunday, 10 Jan 2027)"
                  value={compForm.maintDate}
                  onChange={(e) => setCompForm((f) => ({ ...f, maintDate: e.target.value }))}
                  className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5"
                />
                <input
                  placeholder="Time Window (e.g. 02:00 AM - 03:30 AM WAT)"
                  value={compForm.maintTime}
                  onChange={(e) => setCompForm((f) => ({ ...f, maintTime: e.target.value }))}
                  className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5"
                />
                <input
                  placeholder="Expected Duration (e.g. 90 minutes)"
                  value={compForm.maintDuration}
                  onChange={(e) => setCompForm((f) => ({ ...f, maintDuration: e.target.value }))}
                  className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5"
                />
                <input
                  placeholder="Affected Services (e.g. Online Bookings & Reports)"
                  value={compForm.maintAffected}
                  onChange={(e) => setCompForm((f) => ({ ...f, maintAffected: e.target.value }))}
                  className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5"
                />
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <input
                placeholder="Campaign Name (internal tracking)"
                value={compForm.title}
                onChange={(e) => setCompForm((f) => ({ ...f, title: e.target.value }))}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
              <input
                required
                placeholder="Email Subject * (supports {{business_name}})"
                value={compForm.subject}
                onChange={(e) => setCompForm((f) => ({ ...f, subject: e.target.value }))}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
            </div>

            <input
              placeholder="Email Heading (displayed prominently at top)"
              value={compForm.heading}
              onChange={(e) => setCompForm((f) => ({ ...f, heading: e.target.value }))}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />

            {/* Rich-Text Formatting & Personalization Toolbar */}
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-1.5 p-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60">
                <button type="button" onClick={() => applyRichTag('<strong>Bold text</strong>')} className="p-1.5 rounded-lg hover:bg-[var(--bg-surface)]" title="Bold"><Bold className="w-3.5 h-3.5" /></button>
                <button type="button" onClick={() => applyRichTag('<em>Italic text</em>')} className="p-1.5 rounded-lg hover:bg-[var(--bg-surface)]" title="Italic"><Italic className="w-3.5 h-3.5" /></button>
                <button type="button" onClick={() => applyRichTag('<ul><li>Item 1</li><li>Item 2</li></ul>')} className="p-1.5 rounded-lg hover:bg-[var(--bg-surface)]" title="Bulleted list"><List className="w-3.5 h-3.5" /></button>
                <button type="button" onClick={() => applyRichTag('<ol><li>Step 1</li><li>Step 2</li></ol>')} className="p-1.5 rounded-lg hover:bg-[var(--bg-surface)]" title="Numbered list"><ListOrdered className="w-3.5 h-3.5" /></button>
                <button type="button" onClick={() => applyRichTag('<a href="https://hospitalityos.ng">Read more</a>')} className="p-1.5 rounded-lg hover:bg-[var(--bg-surface)]" title="Insert link"><Link2 className="w-3.5 h-3.5" /></button>
                <span className="text-[var(--text-secondary)] px-1">| Tokens:</span>
                {['{{business_name}}', '{{plan_name}}', '{{expiry_date}}', '{{days_remaining}}'].map((tok) => (
                  <button
                    key={tok}
                    type="button"
                    onClick={() => applyRichTag(` ${tok} `)}
                    className="px-2 py-0.5 rounded-md bg-sky-500/15 text-sky-400 font-mono text-[10px]"
                  >
                    {tok}
                  </button>
                ))}
              </div>
              <textarea
                rows={8}
                value={compForm.bodyHtml}
                onChange={(e) => setCompForm((f) => ({ ...f, bodyHtml: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2.5 font-mono text-xs"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <input
                placeholder="Banner / Logo Image URL (optional)"
                value={compForm.imageUrl}
                onChange={(e) => setCompForm((f) => ({ ...f, imageUrl: e.target.value }))}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
              <input
                placeholder="Button Label (e.g. Open Dashboard)"
                value={compForm.ctaLabel}
                onChange={(e) => setCompForm((f) => ({ ...f, ctaLabel: e.target.value }))}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
              <input
                placeholder="Button URL (e.g. /manager)"
                value={compForm.ctaUrl}
                onChange={(e) => setCompForm((f) => ({ ...f, ctaUrl: e.target.value }))}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <label className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-[var(--border-subtle)] cursor-pointer hover:bg-[var(--bg-elevated)]">
                <Paperclip className="w-3.5 h-3.5 text-sky-400" />
                <span>Attach PNG, JPG, WebP, or PDF (max {MAX_GUEST_ID_UPLOAD_LABEL} total)</span>
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/webp,application/pdf"
                  className="hidden"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = '';
                    if (!file) return;
                    if (attachments.length >= 5) {
                      setErr('Maximum of 5 attachments per email campaign.');
                      return;
                    }
                    const existingBytes = attachments.reduce(
                      (sum, att) => sum + Math.floor((att.contentBase64.length * 3) / 4),
                      0
                    );
                    const fileErr = validateClientUploadFiles([file], {
                      allowPdf: true,
                      maxSingleBytes: MAX_GUEST_ID_UPLOAD_BYTES,
                    });
                    if (fileErr) {
                      setErr(fileErr);
                      return;
                    }
                    if (existingBytes + file.size > MAX_GUEST_ID_UPLOAD_BYTES) {
                      setErr(`Combined email attachments cannot exceed ${MAX_GUEST_ID_UPLOAD_LABEL}.`);
                      return;
                    }
                    const reader = new FileReader();
                    reader.onload = () => {
                      const b64 = String(reader.result || '').split(',')[1] || '';
                      if (b64) {
                        setErr('');
                        setAttachments((prev) => [
                          ...prev,
                          { filename: file.name, contentBase64: b64, contentType: file.type || 'application/octet-stream' },
                        ]);
                      }
                    };
                    reader.readAsDataURL(file);
                  }}
                />
              </label>
              {attachments.map((att, idx) => (
                <span key={`${att.filename}-${idx}`} className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-[var(--bg-elevated)] text-[11px]">
                  <span>{att.filename}</span>
                  <button
                    type="button"
                    aria-label={`Remove ${att.filename}`}
                    onClick={() => setAttachments((prev) => prev.filter((_, i) => i !== idx))}
                    className="text-[var(--text-secondary)] hover:text-rose-400"
                  >
                    <XCircle className="w-3 h-3" />
                  </button>
                </span>
              ))}
            </div>
          </div>

          {/* Right Action Controls */}
          <div className="space-y-4">
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3">
              <h4 className="text-sm font-bold">Preview, Test & Send</h4>
              <button
                type="button"
                onClick={async () => {
                  const res = await handleExecuteAction(buildComposerPayload('preview'), 'Rendered email preview.');
                  if (res?.preview) setPreviewHtml(res.preview);
                }}
                className="w-full inline-flex items-center justify-center gap-1.5 rounded-xl border border-[var(--border-subtle)] py-2 font-semibold"
              >
                <Eye className="w-4 h-4 text-sky-400" /> Preview Branded Email
              </button>

              <div className="flex gap-2">
                <input
                  type="email"
                  placeholder="App Owner test email"
                  value={testEmail}
                  onChange={(e) => setTestEmail(e.target.value)}
                  className="flex-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
                <button
                  type="button"
                  disabled={loading}
                  onClick={() =>
                    handleExecuteAction(
                      { ...buildComposerPayload('send_test'), toEmail: testEmail },
                      'Test email dispatched to App Owner address.'
                    )
                  }
                  className="px-3 py-2 rounded-xl border border-sky-500/40 text-sky-400 font-semibold"
                >
                  Send Test
                </button>
              </div>

              <button
                type="button"
                disabled={loading}
                onClick={() =>
                  handleExecuteAction(buildComposerPayload('save_draft'), 'Campaign saved as draft.')
                }
                className="w-full rounded-xl border border-[var(--border-subtle)] py-2 font-semibold"
              >
                Save Draft
              </button>

              <div className="pt-2 border-t border-[var(--border-subtle)] space-y-2">
                <label className="block text-[var(--text-secondary)]">Schedule Future Broadcast (optional)</label>
                <input
                  type="datetime-local"
                  value={compForm.scheduledFor}
                  onChange={(e) => setCompForm((f) => ({ ...f, scheduledFor: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
                <button
                  type="button"
                  disabled={loading || !compForm.scheduledFor}
                  onClick={() =>
                    handleExecuteAction(
                      buildComposerPayload('schedule_campaign'),
                      'Campaign scheduled for automated backend delivery.'
                    )
                  }
                  className="w-full inline-flex items-center justify-center gap-1.5 rounded-xl bg-amber-600 text-white py-2 font-semibold disabled:opacity-40"
                >
                  <Calendar className="w-4 h-4" /> Schedule Campaign
                </button>
              </div>

              <button
                type="button"
                disabled={loading}
                onClick={handleOpenConfirmBroadcast}
                className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-sky-600 hover:bg-sky-500 text-white py-3 text-sm font-bold shadow"
              >
                <Send className="w-4 h-4" /> Review Recipients & Broadcast Now
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 3. AUTOMATIC BUSINESS EMAIL DIRECTORY */}
      {subTab === 'directory' && (
        <div className="space-y-4">
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2.5">
            <div className="relative lg:col-span-2">
              <Search className="w-3.5 h-3.5 absolute left-3 top-2.5 text-[var(--text-secondary)]" />
              <input
                placeholder="Search business name or email..."
                value={dirFilters.search}
                onChange={(e) => setDirFilters((f) => ({ ...f, search: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] pl-8 pr-3 py-2"
              />
            </div>
            <select
              value={dirFilters.plan}
              onChange={(e) => setDirFilters((f) => ({ ...f, plan: e.target.value }))}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
            >
              <option value="">All Plans</option>
              <option value="essential">Essential</option>
              <option value="professional">Professional</option>
              <option value="enterprise">Enterprise</option>
              <option value="custom_enterprise">Custom Enterprise</option>
            </select>
            <select
              value={dirFilters.status}
              onChange={(e) => setDirFilters((f) => ({ ...f, status: e.target.value }))}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
            >
              <option value="">All Sub Statuses</option>
              <option value="active">Active</option>
              <option value="expiring_soon">Expiring Soon</option>
              <option value="grace_period">Grace Period</option>
              <option value="expired">Expired</option>
              <option value="pending_payment">Pending Payment</option>
            </select>
            <select
              value={dirFilters.verified}
              onChange={(e) => setDirFilters((f) => ({ ...f, verified: e.target.value }))}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
            >
              <option value="all">Verified & Unverified</option>
              <option value="verified">Verified Only</option>
              <option value="unverified">Unverified Only</option>
            </select>
            <button
              type="button"
              disabled={selectedBizIds.length === 0}
              onClick={() => {
                setCompForm((f) => ({ ...f, audienceType: 'selected' }));
                setSubTab('compose');
              }}
              className="rounded-xl bg-sky-600 text-white px-3 py-2 font-semibold disabled:opacity-40"
            >
              Email Selected ({selectedBizIds.length})
            </button>
          </div>

          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 sm:p-5 space-y-2">
            <div className="md:hidden space-y-2">
              {data.directory.map((d) => (
                <div key={d.contactId} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-3 space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label className="flex items-center gap-2 font-bold">
                      <input
                        type="checkbox"
                        checked={selectedBizIds.includes(d.businessId)}
                        onChange={(e) =>
                          setSelectedBizIds((prev) =>
                            e.target.checked ? Array.from(new Set([...prev, d.businessId])) : prev.filter((x) => x !== d.businessId)
                          )
                        }
                      />
                      <span>{d.businessName}</span>
                    </label>
                    <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${d.emailVerified ? 'bg-emerald-500/15 text-emerald-400' : 'bg-amber-500/15 text-amber-400'}`}>
                      {d.emailVerified ? 'Verified' : 'Unverified'}
                    </span>
                  </div>
                  <div className="text-sky-400 font-mono text-[11px]">{d.email}</div>
                  <div className="text-[10px] text-[var(--text-secondary)]">
                    {d.subscriptionPlanName} ({d.subscriptionStatus}) • Exp: {d.subscriptionExpiryDate ? d.subscriptionExpiryDate.slice(0, 10) : '—'}
                  </div>
                </div>
              ))}
            </div>
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-left">
                <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                  <tr>
                    <th className="py-2 pr-3">Select</th>
                    <th className="py-2 pr-3">Business Name</th>
                    <th className="py-2 pr-3">Email Address</th>
                    <th className="py-2 pr-3">Verification</th>
                    <th className="py-2 pr-3">Plan / Status</th>
                    <th className="py-2 pr-3">Registered</th>
                    <th className="py-2">Expiry Date</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {data.directory.map((d) => (
                    <tr key={d.contactId}>
                      <td className="py-2 pr-3">
                        <input
                          type="checkbox"
                          checked={selectedBizIds.includes(d.businessId)}
                          onChange={(e) =>
                            setSelectedBizIds((prev) =>
                              e.target.checked ? Array.from(new Set([...prev, d.businessId])) : prev.filter((x) => x !== d.businessId)
                            )
                          }
                        />
                      </td>
                      <td className="py-2 pr-3 font-semibold">{d.businessName}</td>
                      <td className="py-2 pr-3 font-mono text-sky-400">
                        {d.email}
                        {!d.isPrimary && <span className="ml-1.5 text-[10px] text-[var(--text-secondary)]">(Extra)</span>}
                      </td>
                      <td className="py-2 pr-3">
                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${d.emailVerified ? 'bg-emerald-500/15 text-emerald-400' : 'bg-amber-500/15 text-amber-400'}`}>
                          {d.emailVerified ? 'Verified' : 'Unverified'}
                        </span>
                      </td>
                      <td className="py-2 pr-3 uppercase text-[11px]">{d.subscriptionPlanName} • {d.subscriptionStatus}</td>
                      <td className="py-2 pr-3 text-[var(--text-secondary)]">{d.registrationDate.slice(0, 10)}</td>
                      <td className="py-2 text-[var(--text-secondary)]">{d.subscriptionExpiryDate ? d.subscriptionExpiryDate.slice(0, 10) : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* 4. CAMPAIGNS */}
      {subTab === 'campaigns' && (
        <div className="space-y-3">
          {data.campaigns.map((c) => (
            <div key={String(c.id)} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 flex flex-wrap items-center justify-between gap-3">
              <div className="space-y-1">
                <div className="font-bold text-sm">
                  {String(c.title)} <span className="font-mono text-xs text-sky-400">{String(c.campaign_ref)}</span>
                </div>
                <div className="text-[11px] text-[var(--text-secondary)]">
                  Category: {String(c.category)} • Audience: {String(c.audience_type)} • Total: {String(c.total_recipients)} • Accepted: {String(c.accepted_count)} • Delivered: {String(c.delivered_count)} • Failed: {String(c.failed_count)} • Bounced: {String(c.bounced_count)}
                </div>
                {c.scheduled_for ? (
                  <div className="text-[11px] text-amber-400">Scheduled: {new Date(String(c.scheduled_for)).toLocaleString()}</div>
                ) : null}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="px-2.5 py-1 rounded-full bg-[var(--bg-elevated)] uppercase font-bold text-[10px]">
                  {String(c.status)}
                </span>
                {(c.status === 'draft' || c.status === 'scheduled') && (
                  <>
                    <button
                      type="button"
                      onClick={() => handleExecuteAction({ action: 'send_now', campaignId: c.id }, 'Executed campaign.')}
                      className="px-2.5 py-1 rounded-lg bg-sky-600 text-white font-semibold"
                    >
                      Send Now
                    </button>
                    <button
                      type="button"
                      onClick={() => handleExecuteAction({ action: 'cancel_campaign', campaignId: c.id }, 'Campaign cancelled.')}
                      className="px-2.5 py-1 rounded-lg border border-rose-500/40 text-rose-400"
                    >
                      Cancel
                    </button>
                  </>
                )}
                {Number(c.failed_count || 0) > 0 && (
                  <button
                    type="button"
                    onClick={() => handleExecuteAction({ action: 'retry_failed', campaignId: c.id }, 'Retried failed recipients.')}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-amber-600 text-white font-semibold"
                  >
                    <RotateCcw className="w-3 h-3" /> Retry Failed
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => handleExecuteAction({ action: 'duplicate_campaign', campaignId: c.id }, 'Campaign duplicated into a new draft.')}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-[var(--border-subtle)]"
                >
                  <Copy className="w-3 h-3" /> Duplicate
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setSelectedCampaignLogs({ title: String(c.title), campaignId: String(c.id) });
                    setSubTab('logs');
                  }}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-[var(--border-subtle)]"
                >
                  <FileText className="w-3 h-3" /> Recipients
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* 5. DELIVERY & AUDIT LOGS */}
      {subTab === 'logs' && (
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 sm:p-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-bold">
              {selectedCampaignLogs ? `Recipients for: ${selectedCampaignLogs.title}` : 'Email Delivery & Audit History'}
            </h3>
            {selectedCampaignLogs && (
              <button type="button" onClick={() => setSelectedCampaignLogs(null)} className="text-sky-400 underline">
                Show All Email Logs
              </button>
            )}
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left">
              <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                <tr>
                  <th className="py-2 pr-3">Recipient / Business</th>
                  <th className="py-2 pr-3">Category / Subject</th>
                  <th className="py-2 pr-3">Status</th>
                  <th className="py-2 pr-3">Failure / Retries</th>
                  <th className="py-2">Time / Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {data.logs.map((l) => (
                  <tr key={String(l.id)}>
                    <td className="py-2 pr-3">
                      <div className="font-semibold">{String(l.business_name || l.recipient_name || 'Platform')}</div>
                      <div className="font-mono text-[10px] text-sky-400">{String(l.recipient_email)}</div>
                    </td>
                    <td className="py-2 pr-3">
                      <div className="font-medium">{String(l.subject)}</div>
                      <div className="text-[10px] text-[var(--text-secondary)]">
                        {String(l.category)} {l.campaign_ref ? `• ${String(l.campaign_ref)}` : ''} {l.reminder_interval_key ? `• Reminder ${String(l.reminder_interval_key)}` : ''}
                      </div>
                    </td>
                    <td className="py-2 pr-3">
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                          l.status === 'delivered'
                            ? 'bg-emerald-500/15 text-emerald-400'
                            : l.status === 'accepted'
                              ? 'bg-sky-500/15 text-sky-400'
                              : l.status === 'bounced' || l.status === 'failed'
                                ? 'bg-rose-500/15 text-rose-400'
                                : 'bg-amber-500/15 text-amber-400'
                        }`}
                      >
                        {String(l.status)}
                      </span>
                    </td>
                    <td className="py-2 pr-3 text-[11px] text-[var(--text-secondary)]">
                      {l.failure_reason ? String(l.failure_reason).slice(0, 60) : '—'} (Retries: {String(l.retry_count)})
                    </td>
                    <td className="py-2">
                      <div className="text-[10px] text-[var(--text-secondary)]">{new Date(String(l.created_at)).toLocaleString()}</div>
                      {l.status === 'failed' && Number(l.retry_count || 0) < Number(l.max_retries || 3) && (
                        <button
                          type="button"
                          onClick={() => handleExecuteAction({ action: 'retry_failed', logId: l.id }, 'Retried failed delivery.')}
                          className="text-sky-400 hover:underline font-semibold"
                        >
                          Retry Send
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* 6. SETTINGS */}
      {subTab === 'settings' && (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            const reminderIntervals = settingsForm.reminderIntervalsText
              .split(',')
              .map((s) => Number.parseInt(s.trim(), 10))
              .filter((n) => Number.isFinite(n) && n >= 0);
            await handleExecuteAction(
              {
                action: 'update_settings',
                senderName: settingsForm.senderName,
                senderEmail: settingsForm.senderEmail,
                replyToEmail: settingsForm.replyToEmail,
                supportEmail: settingsForm.supportEmail,
                footerText: settingsForm.footerText,
                reminderIntervals,
                sendPostExpiryReminder: settingsForm.sendPostExpiryReminder,
                batchSize: Number(settingsForm.batchSize || 25),
                rateLimitDelayMs: Number(settingsForm.rateLimitDelayMs || 40),
                domainVerified: settingsForm.domainVerified,
              },
              'Saved Super Admin Email & Subscription Reminder settings.'
            );
          }}
          className="max-w-3xl rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4"
        >
          <h3 className="text-sm font-bold flex items-center gap-2">
            <Settings className="w-4 h-4 text-sky-400" /> Email Delivery & Subscription Reminder Configuration
          </h3>
          <div className="rounded-xl bg-[var(--bg-elevated)] p-3 text-[11px] space-y-1">
            <div>Provider Active: <strong className="uppercase text-sky-400">{data.providerStatus.activeProvider}</strong> • Env From: <span className="font-mono">{data.providerStatus.fromAddress}</span></div>
            <div>Webhook Secret Configured: <strong>{data.providerStatus.hasWebhookSecret ? 'Yes (Svix Verified)' : 'No (Set RESEND_WEBHOOK_SECRET)'}</strong></div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-[var(--text-secondary)] mb-1">Sender Display Name</label>
              <input value={settingsForm.senderName} onChange={(e) => setSettingsForm((s) => ({ ...s, senderName: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
            </div>
            <div>
              <label className="block text-[var(--text-secondary)] mb-1">Verified Sender Email</label>
              <input type="email" value={settingsForm.senderEmail} onChange={(e) => setSettingsForm((s) => ({ ...s, senderEmail: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
            </div>
            <div>
              <label className="block text-[var(--text-secondary)] mb-1">Reply-To Email</label>
              <input type="email" value={settingsForm.replyToEmail} onChange={(e) => setSettingsForm((s) => ({ ...s, replyToEmail: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
            </div>
            <div>
              <label className="block text-[var(--text-secondary)] mb-1">Support Contact Email</label>
              <input type="email" value={settingsForm.supportEmail} onChange={(e) => setSettingsForm((s) => ({ ...s, supportEmail: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
            </div>
            <div className="sm:col-span-2">
              <label className="block text-[var(--text-secondary)] mb-1">Reminder Schedule (Days Before Expiry, comma-separated)</label>
              <input value={settingsForm.reminderIntervalsText} onChange={(e) => setSettingsForm((s) => ({ ...s, reminderIntervalsText: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 font-mono" />
            </div>
            <div>
              <label className="block text-[var(--text-secondary)] mb-1">Batch Size (per chunk)</label>
              <input type="number" min="1" max="200" value={settingsForm.batchSize} onChange={(e) => setSettingsForm((s) => ({ ...s, batchSize: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
            </div>
            <div>
              <label className="block text-[var(--text-secondary)] mb-1">Rate Delay (ms per email)</label>
              <input type="number" min="0" max="2000" value={settingsForm.rateLimitDelayMs} onChange={(e) => setSettingsForm((s) => ({ ...s, rateLimitDelayMs: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
            </div>
            <div className="sm:col-span-2">
              <label className="block text-[var(--text-secondary)] mb-1">Branded Email Footer</label>
              <input value={settingsForm.footerText} onChange={(e) => setSettingsForm((s) => ({ ...s, footerText: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
            </div>
          </div>

          <div className="flex flex-col gap-2">
            <label className="flex items-center gap-2 cursor-pointer">
              <input type="checkbox" checked={settingsForm.sendPostExpiryReminder} onChange={(e) => setSettingsForm((s) => ({ ...s, sendPostExpiryReminder: e.target.checked }))} />
              <span>Send Post-Expiry Renewal Email after subscription expires</span>
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input type="checkbox" checked={settingsForm.domainVerified} onChange={(e) => setSettingsForm((s) => ({ ...s, domainVerified: e.target.checked }))} />
              <span>Confirm SPF / DKIM / DMARC DNS records are verified on sending domain</span>
            </label>
          </div>

          <button type="submit" disabled={loading} className="rounded-xl bg-sky-600 text-white px-5 py-2.5 font-semibold">
            Save Email Settings
          </button>
        </form>
      )}

      {/* Live Preview Modal */}
      {previewHtml && (
        <div className="fixed inset-0 z-50 bg-black/70 p-4 flex items-center justify-center" onClick={() => setPreviewHtml(null)}>
          <div className="w-full max-w-2xl max-h-[85vh] rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden flex flex-col" onClick={(e) => e.stopPropagation()}>
            <div className="p-4 border-b border-[var(--border-subtle)] flex items-center justify-between">
              <div className="font-bold truncate pr-2">Preview: {previewHtml.subject}</div>
              <button type="button" onClick={() => setPreviewHtml(null)} className="px-3 py-1 rounded-lg border border-[var(--border-subtle)]">Close</button>
            </div>
            <iframe title="Email preview" srcDoc={previewHtml.html} className="w-full h-[520px] bg-white" />
          </div>
        </div>
      )}

      {/* Broadcast Confirmation Modal */}
      {confirmBroadcast && (
        <div className="fixed inset-0 z-50 bg-black/70 p-4 flex items-center justify-center" onClick={() => setConfirmBroadcast(null)}>
          <div className="w-full max-w-md rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 space-y-4" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-base font-bold flex items-center gap-2">
              <Users className="w-5 h-5 text-sky-400" /> Confirm Bulk Email Broadcast
            </h3>
            <p className="text-[var(--text-secondary)]">
              You are about to send an individualized email for <strong>{compForm.subject}</strong> to{' '}
              <strong className="text-[var(--text-primary)]">{confirmBroadcast.count} recipient(s)</strong> across{' '}
              <strong className="text-[var(--text-primary)]">{confirmBroadcast.uniqueBusinesses} registered business(es)</strong>. Recipients will not see each other&apos;s email addresses.
            </p>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setConfirmBroadcast(null)} className="px-4 py-2 rounded-xl border border-[var(--border-subtle)]">
                Cancel
              </button>
              <button
                type="button"
                disabled={loading}
                onClick={async () => {
                  const res = await handleExecuteAction(
                    buildComposerPayload('send_now'),
                    `Broadcast executed to ${confirmBroadcast.count} recipient(s).`
                  );
                  setConfirmBroadcast(null);
                  if (res) setSubTab('campaigns');
                }}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-sky-600 text-white font-bold"
              >
                <CheckCircle2 className="w-4 h-4" /> Confirm & Broadcast
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
