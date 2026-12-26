'use client';

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import {
  BookOpen,
  Clock,
  Download,
  FileUp,
  LifeBuoy,
  Megaphone,
  Paperclip,
  RefreshCw,
  RotateCcw,
  Send,
} from 'lucide-react';
import { BrandLogo } from '@/components/ui/BrandLogo';
import { SiteFooter } from '@/components/public/SiteFooter';
import { OFFICIAL_HOSPITALITY_CONTACT } from '@/lib/config/brand-contact';
import { validateClientUploadFiles } from '@/lib/utils/format';

const LIFECYCLE_LABELS: Array<{ key: string; label: string }> = [
  { key: 'open', label: 'OPEN' },
  { key: 'assigned', label: 'ASSIGNED' },
  { key: 'in_progress', label: 'IN PROGRESS' },
  { key: 'waiting_business', label: 'WAITING FOR BUSINESS' },
  { key: 'escalated', label: 'ESCALATED' },
  { key: 'resolved', label: 'RESOLVED' },
  { key: 'closed', label: 'CLOSED' },
];

function createClientTxId(): string {
  return `sup_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function BusinessSupportPanel({ embedded = false }: { embedded?: boolean }) {
  const [data, setData] = useState<{
    articles: Array<Record<string, unknown>>;
    announcements: Array<Record<string, unknown>>;
    tickets: Array<Record<string, unknown>>;
    branches: Array<{ id: string; name: string; code: string; status: string }>;
    authenticated: boolean | null;
    portalPath: string;
  }>({ articles: [], announcements: [], tickets: [], branches: [], authenticated: null, portalPath: '/login' });

  const [search, setSearch] = useState('');
  const [form, setForm] = useState({
    subject: '',
    category: 'technical',
    priority: 'normal',
    severity: 'medium',
    branchId: '',
    message: '',
  });
  const [files, setFiles] = useState<File[]>([]);
  const [clientTxId, setClientTxId] = useState<string>(() => createClientTxId());

  const [replyText, setReplyText] = useState<Record<string, string>>({});
  const [replyFiles, setReplyFiles] = useState<Record<string, File | null>>({});
  const [reopenReason, setReopenReason] = useState<Record<string, string>>({});
  const [activeReopenId, setActiveReopenId] = useState<string | null>(null);
  const [loadingInitial, setLoadingInitial] = useState(true);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');

  const loadSupport = useCallback(async () => {
    try {
      const res = await fetch('/api/support', { cache: 'no-store' });
      if (res.ok) {
        const json = await res.json();
        setData({
          articles: json.articles || [],
          announcements: json.announcements || [],
          tickets: json.tickets || [],
          branches: json.branches || [],
          authenticated: typeof json.authenticated === 'boolean' ? json.authenticated : null,
          portalPath: typeof json.portalPath === 'string' ? json.portalPath : '/login',
        });
      }
    } finally {
      setLoadingInitial(false);
    }
  }, []);

  useEffect(() => {
    loadSupport();
  }, [loadSupport]);

  const filteredArticles = data.articles.filter(
    (a) =>
      !search.trim() ||
      String(a.title).toLowerCase().includes(search.toLowerCase()) ||
      String(a.summary).toLowerCase().includes(search.toLowerCase())
  );

  const handleSubmitTicket = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    setMsg('');
    const errMsg = files.length > 0 ? validateClientUploadFiles(files, { allowPdf: true }) : null;
    if (errMsg) {
      setErr(errMsg);
      return;
    }
    setBusy(true);
    try {
      const fd = new FormData();
      fd.set('subject', form.subject);
      fd.set('category', form.category);
      fd.set('priority', form.priority);
      fd.set('severity', form.severity);
      if (form.branchId) fd.set('branchId', form.branchId);
      fd.set('message', form.message);
      fd.set('clientTxId', clientTxId);
      for (const file of files) {
        fd.append('file', file);
      }

      const res = await fetch('/api/support', { method: 'POST', body: fd });
      const json = await res.json();
      if (!res.ok) {
        setErr(json.error || 'Please sign in first to submit a tracked support ticket.');
        return;
      }
      setMsg(`Ticket ${json.ticketRef} logged with ${OFFICIAL_HOSPITALITY_CONTACT.parentCompany} Support.`);
      setForm({
        subject: '',
        category: 'technical',
        priority: 'normal',
        severity: 'medium',
        branchId: data.branches.length === 1 ? data.branches[0].id : '',
        message: '',
      });
      setFiles([]);
      setClientTxId(createClientTxId());
      await loadSupport();
    } finally {
      setBusy(false);
    }
  };

  const handleReply = async (ticketId: string) => {
    const text = (replyText[ticketId] || '').trim();
    const attach = replyFiles[ticketId];
    if (!text && !attach) return;
    setErr('');
    setMsg('');
    const errMsg = attach ? validateClientUploadFiles([attach], { allowPdf: true }) : null;
    if (errMsg) {
      setErr(errMsg);
      return;
    }
    setBusy(true);
    try {
      const fd = new FormData();
      fd.set('action', 'reply');
      fd.set('ticketId', ticketId);
      fd.set('message', text);
      if (attach) fd.append('file', attach);

      const res = await fetch('/api/support', { method: 'POST', body: fd });
      const json = await res.json();
      if (!res.ok) {
        setErr(json.error || 'Failed to send reply.');
        return;
      }
      setReplyText((r) => ({ ...r, [ticketId]: '' }));
      setReplyFiles((f) => ({ ...f, [ticketId]: null }));
      setMsg('Reply sent cleanly.');
      await loadSupport();
    } finally {
      setBusy(false);
    }
  };

  const handleReopen = async (ticketId: string) => {
    const reason = (reopenReason[ticketId] || '').trim();
    if (reason.length < 5) {
      setErr('Please provide a brief reason (minimum 5 characters) to reopen the ticket.');
      return;
    }
    setErr('');
    setMsg('');
    setBusy(true);
    try {
      const res = await fetch('/api/support', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'reopen', ticketId, reason }),
      });
      const json = await res.json();
      if (!res.ok) {
        setErr(json.error || 'Ticket cannot be reopened.');
        return;
      }
      setReopenReason((r) => ({ ...r, [ticketId]: '' }));
      setActiveReopenId(null);
      setMsg('Ticket reopened and queued for support review.');
      await loadSupport();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={embedded ? 'space-y-6' : 'min-h-screen bg-[var(--bg-app)] text-[var(--text-primary)] p-4 sm:p-8 max-w-6xl mx-auto space-y-6'}>
      {!embedded && (
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] pb-4">
          <div className="flex items-center gap-3">
            <BrandLogo variant="icon" size="md" />
            <div>
              <h1 className="text-lg font-bold flex items-center gap-2">
                <LifeBuoy className="w-5 h-5 text-sky-400" /> HOSPITALITY OS Enterprise Support Desk
              </h1>
              <p className="text-xs text-[var(--text-secondary)]">
                Guides, platform notices &amp; tracked case resolution ({OFFICIAL_HOSPITALITY_CONTACT.supportEmail} •{' '}
                {OFFICIAL_HOSPITALITY_CONTACT.phone})
              </p>
            </div>
          </div>
          <div className="flex gap-2 text-xs">
            <button
              type="button"
              onClick={loadSupport}
              className="rounded-xl border border-[var(--border-subtle)] px-3 py-2 inline-flex items-center gap-1"
            >
              <RefreshCw className="w-3.5 h-3.5" /> Refresh
            </button>
            <Link href="/explore" className="rounded-xl border border-[var(--border-subtle)] px-3 py-2">
              Marketplace
            </Link>
            <Link href={data.authenticated ? data.portalPath : '/login'} className="rounded-xl bg-sky-600 text-white px-3 py-2 font-semibold">
              {data.authenticated ? 'Back to Portal' : 'Portal Login'}
            </Link>
          </div>
        </header>
      )}

      {data.announcements.length > 0 && (
        <div className="space-y-2">
          {data.announcements.map((a) => (
            <div
              key={String(a.id)}
              className="rounded-2xl border border-amber-500/35 bg-amber-500/10 p-4 text-xs flex items-start gap-2.5"
            >
              <Megaphone className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
              <div>
                <div className="font-bold text-amber-300">{String(a.title)}</div>
                <p className="text-[var(--text-secondary)] mt-0.5">{String(a.message)}</p>
              </div>
            </div>
          ))}
        </div>
      )}

      {(msg || err) && (
        <div
          className={`rounded-xl px-4 py-2.5 text-xs ${
            err
              ? 'bg-rose-500/15 border border-rose-500/40 text-rose-300'
              : 'bg-emerald-500/15 border border-emerald-500/40 text-emerald-300'
          }`}
        >
          {err || msg}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 text-xs">
        <form
          onSubmit={handleSubmitTicket}
          className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 h-fit"
        >
          <h2 className="text-sm font-bold flex items-center gap-2">
            <Send className="w-4 h-4 text-sky-400" /> Open Support Ticket
          </h2>
          <input
            required
            placeholder="Subject *"
            value={form.subject}
            onChange={(e) => setForm((f) => ({ ...f, subject: e.target.value }))}
            className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
          />
          <div className="grid grid-cols-2 gap-2">
            <select
              value={form.category}
              onChange={(e) => setForm((f) => ({ ...f, category: e.target.value }))}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
            >
              <option value="technical">Technical Issue</option>
              <option value="billing">Subscription &amp; Billing</option>
              <option value="onboarding">Account Onboarding</option>
              <option value="verification">Business Verification</option>
              <option value="operational">Operational Issue</option>
              <option value="delivery">Delivery &amp; Riders</option>
              <option value="complaint">Formal Complaint</option>
              <option value="fraud">Fraud Concern</option>
              <option value="security">Security Incident</option>
              <option value="general">General Inquiry</option>
            </select>
            <select
              value={form.priority}
              onChange={(e) => setForm((f) => ({ ...f, priority: e.target.value }))}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
            >
              <option value="low">Low Urgency</option>
              <option value="normal">Normal Urgency</option>
              <option value="high">High Urgency</option>
              <option value="urgent">Urgent</option>
            </select>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <select
              value={form.severity}
              onChange={(e) => setForm((f) => ({ ...f, severity: e.target.value }))}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
            >
              <option value="low">Low Impact</option>
              <option value="medium">Medium Impact</option>
              <option value="high">High Impact</option>
              <option value="critical">Critical Outage</option>
            </select>
            {data.branches.length > 0 && (
              <select
                value={form.branchId}
                onChange={(e) => setForm((f) => ({ ...f, branchId: e.target.value }))}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
              >
                <option value="">Account / Primary Branch</option>
                {data.branches.map((br) => (
                  <option key={br.id} value={br.id}>
                    {br.name} ({br.code})
                  </option>
                ))}
              </select>
            )}
          </div>
          <textarea
            required
            rows={4}
            placeholder="Describe the issue clearly including steps, order/invoice ref, or affected module..."
            value={form.message}
            onChange={(e) => setForm((f) => ({ ...f, message: e.target.value }))}
            className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
          />
          <label className="block rounded-xl border border-dashed border-[var(--border-subtle)] p-2.5 cursor-pointer hover:border-sky-400">
            <div className="flex items-center gap-2 text-[11px] font-medium">
              <FileUp className="w-4 h-4 text-sky-400" />
              <span>Attach screenshots or PDFs (PNG/JPG/WebP/PDF up to 4 MB total)</span>
            </div>
            <input
              type="file"
              multiple
              accept="image/png,image/jpeg,image/webp,application/pdf"
              onChange={(e) => setFiles(Array.from(e.target.files || []).slice(0, 5))}
              className="hidden"
            />
            {files.length > 0 && (
              <div className="mt-1.5 text-[10px] text-sky-300">
                Selected: {files.map((f) => f.name).join(', ')}
              </div>
            )}
          </label>
          <button
            type="submit"
            disabled={busy}
            className="w-full rounded-xl bg-sky-600 hover:bg-sky-500 text-white py-2.5 font-bold disabled:opacity-50"
          >
            Submit Ticket
          </button>
        </form>

        <div className="lg:col-span-2 space-y-6">
          <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-bold flex items-center gap-2">
                <BookOpen className="w-4 h-4 text-emerald-400" /> Knowledge Base &amp; Guides
              </h2>
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search help articles..."
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-1.5"
              />
            </div>
            <div className="space-y-3">
              {filteredArticles.map((art) => (
                <details
                  key={String(art.id)}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-3"
                >
                  <summary className="cursor-pointer font-bold flex items-center justify-between">
                    <span>{String(art.title)}</span>
                    <span className="text-[10px] uppercase text-sky-400">{String(art.category)}</span>
                  </summary>
                  <p className="text-[var(--text-secondary)] mt-2 whitespace-pre-line leading-relaxed">
                    {String(art.body_markdown)}
                  </p>
                </details>
              ))}
            </div>
          </section>

          <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
            <h2 className="text-sm font-bold">Your Support Tickets ({data.tickets.length})</h2>
            {loadingInitial ? (
              <div className="text-[var(--text-secondary)] py-3">Loading support workspace...</div>
            ) : data.tickets.length === 0 ? (
              <div className="text-[var(--text-secondary)] py-3">
                No tickets found (sign in to view, attach evidence, reply, or reopen eligible resolved requests).
              </div>
            ) : (
              <div className="space-y-4">
                {data.tickets.map((t) => {
                  const id = String(t.id);
                  const status = String(t.status || 'open');
                  const msgs = (t.messages || []) as Array<Record<string, unknown>>;
                  const attachments = (t.attachments || []) as Array<Record<string, unknown>>;
                  const events = (t.events || []) as Array<Record<string, unknown>>;
                  return (
                    <div
                      key={id}
                      className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-4 space-y-3"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div>
                          <div className="font-mono text-sky-400 font-bold">
                            {String(t.ticket_ref)} — {String(t.subject)}
                          </div>
                          <div className="text-[11px] text-[var(--text-secondary)] mt-0.5">
                            Category: {String(t.category)} • Severity: {String(t.severity || 'medium')}
                            {t.branch_name ? ` • Branch: ${String(t.branch_name)}` : ''}
                            {t.assigned_to_name ? ` • Handler: ${String(t.assigned_to_name)}` : ''}
                          </div>
                        </div>
                        <span className="rounded-full bg-emerald-500/15 text-emerald-300 px-2.5 py-0.5 uppercase text-[10px] font-bold">
                          {status.replace(/_/g, ' ')}
                        </span>
                      </div>

                      {/* Stage progress bar */}
                      <div className="flex flex-wrap gap-1.5 text-[9px]">
                        {LIFECYCLE_LABELS.map((step) => {
                          const isCurrent =
                            status === step.key || (status === 'waiting_user' && step.key === 'waiting_business');
                          return (
                            <span
                              key={step.key}
                              className={`px-2 py-0.5 rounded-full border ${
                                isCurrent
                                  ? 'border-sky-400 bg-sky-500/20 text-sky-200 font-bold'
                                  : 'border-[var(--border-subtle)] text-[var(--text-secondary)]'
                              }`}
                            >
                              {step.label}
                            </span>
                          );
                        })}
                      </div>

                      {Boolean(t.sla_due_at) && (
                        <div className="text-[10px] text-[var(--text-secondary)] flex items-center gap-1.5">
                          <Clock className="w-3 h-3 text-sky-400" />
                          Target Resolution SLA: {new Date(String(t.sla_due_at)).toLocaleString()}
                        </div>
                      )}

                      {attachments.length > 0 && (
                        <div className="flex flex-wrap gap-2">
                          {attachments.map((att) => (
                            <a
                              key={String(att.id)}
                              href={`/api/support/attachments/${String(att.id)}`}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1 text-[11px] hover:border-sky-400"
                            >
                              <Download className="w-3 h-3 text-sky-400" /> {String(att.file_name)}
                            </a>
                          ))}
                        </div>
                      )}

                      <div className="space-y-1.5 text-[11px]">
                        {msgs.map((m) => (
                          <div key={String(m.id)} className="rounded-lg bg-[var(--bg-app)] p-2.5">
                            <div className="flex justify-between text-[10px] text-[var(--text-secondary)] mb-0.5">
                              <strong>
                                {String(m.sender_name)} ({String(m.sender_role)})
                              </strong>
                              <span>{new Date(String(m.created_at)).toLocaleString()}</span>
                            </div>
                            <div>{String(m.message)}</div>
                          </div>
                        ))}
                      </div>

                      {events.length > 0 && (
                        <details className="text-[10px] text-[var(--text-secondary)]">
                          <summary className="cursor-pointer font-semibold">Case Progress History ({events.length})</summary>
                          <div className="mt-1.5 space-y-1 pl-2 border-l border-[var(--border-subtle)]">
                            {events.map((ev) => (
                              <div key={String(ev.id)}>
                                {new Date(String(ev.created_at)).toLocaleString()} — {String(ev.summary)}
                              </div>
                            ))}
                          </div>
                        </details>
                      )}

                      {status !== 'closed' && (
                        <div className="flex flex-wrap items-center gap-2 pt-1">
                          <input
                            value={replyText[id] || ''}
                            onChange={(e) => setReplyText((r) => ({ ...r, [id]: e.target.value }))}
                            placeholder="Write reply..."
                            className="flex-1 min-w-[180px] rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5"
                          />
                          <label className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-1.5 cursor-pointer inline-flex items-center gap-1">
                            <Paperclip className="w-3.5 h-3.5" />
                            <span>{replyFiles[id] ? replyFiles[id]!.name.slice(0, 14) : 'Attach'}</span>
                            <input
                              type="file"
                              accept="image/png,image/jpeg,image/webp,application/pdf"
                              onChange={(e) =>
                                setReplyFiles((f) => ({ ...f, [id]: e.target.files?.[0] || null }))
                              }
                              className="hidden"
                            />
                          </label>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => handleReply(id)}
                            className="rounded-lg bg-sky-600 text-white px-3 py-1.5 font-semibold disabled:opacity-50"
                          >
                            Reply
                          </button>
                        </div>
                      )}

                      {Boolean(t.canReopen) && (
                        <div className="pt-1">
                          {activeReopenId === id ? (
                            <div className="flex flex-wrap gap-2">
                              <input
                                value={reopenReason[id] || ''}
                                onChange={(e) => setReopenReason((r) => ({ ...r, [id]: e.target.value }))}
                                placeholder="Why are you reopening this resolved ticket?"
                                className="flex-1 rounded-lg border border-amber-500/40 bg-[var(--bg-app)] px-2.5 py-1.5"
                              />
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => handleReopen(id)}
                                className="rounded-lg bg-amber-600 text-white px-3 py-1.5 font-semibold"
                              >
                                Confirm Reopen
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setActiveReopenId(id)}
                              className="rounded-lg border border-amber-500/40 text-amber-300 px-2.5 py-1 text-[11px] inline-flex items-center gap-1"
                            >
                              <RotateCcw className="w-3 h-3" /> Reopen Resolved Ticket
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </div>

      {!embedded && <SiteFooter />}
    </div>
  );
}
