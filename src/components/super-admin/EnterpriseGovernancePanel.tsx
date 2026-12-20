'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { BookOpen, CheckCircle2, LifeBuoy, Megaphone, RefreshCw } from 'lucide-react';

export function EnterpriseGovernancePanel() {
  const [data, setData] = useState<{
    tickets: Array<Record<string, unknown>>;
    articles: Array<Record<string, unknown>>;
    announcements: Array<Record<string, unknown>>;
    businesses: Array<Record<string, unknown>>;
  } | null>(null);
  const [msg, setMsg] = useState('');
  const [annForm, setAnnForm] = useState({ title: '', message: '', severity: 'info', audience: 'all' });
  const [kbForm, setKbForm] = useState({ title: '', slug: '', category: 'Operations', summary: '', bodyMarkdown: '' });

  const loadData = useCallback(async () => {
    const res = await fetch('/api/super-admin/enterprise', { cache: 'no-store' });
    if (res.ok) setData(await res.json());
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  if (!data) {
    return <div className="p-6 text-xs text-[var(--text-secondary)]">Loading Support Tickets, KB &amp; Marketplace Governance...</div>;
  }

  return (
    <div className="space-y-6 text-xs">
      {msg && (
        <div className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-4 py-2.5 text-emerald-300">
          {msg}
        </div>
      )}

      {/* Marketplace Verification & Publication Controls */}
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-bold flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-400" /> Marketplace Verification &amp; Publication Directory Controls
          </h3>
          <button type="button" onClick={loadData} className="inline-flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] px-3 py-1.5">
            <RefreshCw className="w-3.5 h-3.5" /> Refresh
          </button>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
          {data.businesses.map((b) => (
            <div key={String(b.id)} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-3 flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="font-bold">{String(b.name)}</div>
                <div className="text-[11px] text-[var(--text-secondary)]">
                  Verification: <strong className="uppercase">{String(b.verification_status || 'verified')}</strong> • Published:{' '}
                  <strong>{Number(b.is_marketplace_published ?? 1) === 1 ? 'YES' : 'HIDDEN'}</strong>
                </div>
              </div>
              <button
                type="button"
                onClick={async () => {
                  const nextPub = Number(b.is_marketplace_published ?? 1) !== 1;
                  await fetch('/api/super-admin/enterprise', {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      kind: 'business_verification',
                      businessId: b.id,
                      verificationStatus: 'verified',
                      isMarketplacePublished: nextPub,
                    }),
                  });
                  setMsg(`${String(b.name)} marketplace visibility set to ${nextPub ? 'PUBLISHED' : 'HIDDEN'}.`);
                  loadData();
                }}
                className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 hover:border-sky-500"
              >
                {Number(b.is_marketplace_published ?? 1) === 1 ? 'Hide from Marketplace' : 'Publish to Marketplace'}
              </button>
            </div>
          ))}
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        {/* Support Ticket Queue */}
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
          <h3 className="text-sm font-bold flex items-center gap-2"><LifeBuoy className="w-4 h-4 text-sky-400" /> Platform Support Tickets ({data.tickets.length})</h3>
          {data.tickets.map((t) => (
            <div key={String(t.id)} className="rounded-xl bg-[var(--bg-elevated)]/40 p-3 space-y-1.5">
              <div className="flex justify-between font-semibold">
                <span className="font-mono text-sky-400">{String(t.ticket_ref)} — {String(t.subject)}</span>
                <span className="uppercase text-[10px] text-amber-300">{String(t.status)}</span>
              </div>
              <div className="text-[11px] text-[var(--text-secondary)]">
                Reporter: {String(t.reporter_name)} ({String(t.reporter_email)}) {t.business_name ? `• ${String(t.business_name)}` : ''}
              </div>
              {t.status !== 'resolved' && (
                <button
                  type="button"
                  onClick={async () => {
                    const reply = window.prompt('Resolution reply to customer/business:', 'Resolved by GNV Platform Support.');
                    if (!reply) return;
                    await fetch('/api/super-admin/enterprise', {
                      method: 'PATCH',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ kind: 'ticket_status', ticketId: t.id, status: 'resolved', replyMessage: reply, resolutionNotes: reply }),
                    });
                    setMsg(`Ticket ${String(t.ticket_ref)} resolved.`);
                    loadData();
                  }}
                  className="rounded-lg bg-emerald-600 text-white px-2.5 py-1 text-[11px] font-semibold"
                >
                  Reply &amp; Resolve
                </button>
              )}
            </div>
          ))}
          {data.tickets.length === 0 && <div className="text-[var(--text-secondary)]">No support tickets yet.</div>}
        </div>

        {/* Announcements & Knowledge Base */}
        <div className="space-y-4">
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              const res = await fetch('/api/super-admin/enterprise', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ kind: 'announcement', ...annForm }),
              });
              if (res.ok) {
                setMsg('Platform announcement published.');
                setAnnForm({ title: '', message: '', severity: 'info', audience: 'all' });
                loadData();
              }
            }}
            className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2.5"
          >
            <h3 className="font-bold text-sm flex items-center gap-2"><Megaphone className="w-4 h-4 text-amber-400" /> Publish Platform Announcement</h3>
            <input required placeholder="Announcement Title *" value={annForm.title} onChange={(e) => setAnnForm((a) => ({ ...a, title: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
            <textarea required rows={2} placeholder="Maintenance notice or release update..." value={annForm.message} onChange={(e) => setAnnForm((a) => ({ ...a, message: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
            <button type="submit" className="w-full rounded-xl bg-amber-600 text-white py-2 font-bold">Publish Announcement</button>
          </form>

          <form
            onSubmit={async (e) => {
              e.preventDefault();
              const res = await fetch('/api/super-admin/enterprise', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ kind: 'kb_article', ...kbForm }),
              });
              if (res.ok) {
                setMsg('Knowledge Base article saved.');
                setKbForm({ title: '', slug: '', category: 'Operations', summary: '', bodyMarkdown: '' });
                loadData();
              }
            }}
            className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2.5"
          >
            <h3 className="font-bold text-sm flex items-center gap-2"><BookOpen className="w-4 h-4 text-emerald-400" /> Add Knowledge Base Article</h3>
            <div className="grid grid-cols-2 gap-2">
              <input required placeholder="Article Title *" value={kbForm.title} onChange={(e) => setKbForm((k) => ({ ...k, title: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
              <input required placeholder="slug-url *" value={kbForm.slug} onChange={(e) => setKbForm((k) => ({ ...k, slug: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
            </div>
            <textarea required rows={3} placeholder="Markdown / step-by-step instructions..." value={kbForm.bodyMarkdown} onChange={(e) => setKbForm((k) => ({ ...k, bodyMarkdown: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
            <button type="submit" className="w-full rounded-xl bg-emerald-600 text-white py-2 font-bold">Publish KB Guide</button>
          </form>
        </div>
      </div>
    </div>
  );
}
