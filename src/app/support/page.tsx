'use client';

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { BookOpen, LifeBuoy, Megaphone, Send } from 'lucide-react';
import { BrandLogo } from '@/components/ui/BrandLogo';
import { SiteFooter } from '@/components/public/SiteFooter';
import { OFFICIAL_HOSPITALITY_CONTACT } from '@/lib/config/brand-contact';

export default function SupportPortalPage() {
  const [data, setData] = useState<{
    articles: Array<Record<string, unknown>>;
    announcements: Array<Record<string, unknown>>;
    tickets: Array<Record<string, unknown>>;
  }>({ articles: [], announcements: [], tickets: [] });
  const [search, setSearch] = useState('');
  const [form, setForm] = useState({ subject: '', category: 'technical', priority: 'normal', message: '' });
  const [replyText, setReplyText] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');

  const loadSupport = useCallback(async () => {
    const res = await fetch('/api/support', { cache: 'no-store' });
    if (res.ok) {
      setData(await res.json());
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

  return (
    <div className="min-h-screen bg-[var(--bg-app)] text-[var(--text-primary)] p-4 sm:p-8 max-w-6xl mx-auto space-y-6">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] pb-4">
        <div className="flex items-center gap-3">
          <BrandLogo size="md" />
          <div>
            <h1 className="text-lg font-bold flex items-center gap-2">
              <LifeBuoy className="w-5 h-5 text-sky-400" /> HOSPITALITY OS Support &amp; Knowledge Base
            </h1>
            <p className="text-xs text-[var(--text-secondary)]">
              Guides, platform announcements &amp; direct {OFFICIAL_HOSPITALITY_CONTACT.parentCompany} support ({OFFICIAL_HOSPITALITY_CONTACT.supportEmail} • {OFFICIAL_HOSPITALITY_CONTACT.phone})
            </p>
          </div>
        </div>
        <div className="flex gap-2 text-xs">
          <Link href="/explore" className="rounded-xl border border-[var(--border-subtle)] px-3 py-2">
            Marketplace
          </Link>
          <Link href="/login" className="rounded-xl bg-sky-600 text-white px-3 py-2 font-semibold">
            Portal Login
          </Link>
        </div>
      </header>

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
        {/* Ticket Submission */}
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            setErr('');
            setMsg('');
            const res = await fetch('/api/support', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(form),
            });
            const json = await res.json();
            if (!res.ok) {
              setErr(json.error || 'Please sign in first to submit a tracked support ticket.');
              return;
            }
            setMsg(`Ticket ${json.ticketRef} created! GNV Support has received your request.`);
            setForm({ subject: '', category: 'technical', priority: 'normal', message: '' });
            loadSupport();
          }}
          className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 h-fit"
        >
          <h2 className="text-sm font-bold flex items-center gap-2">
            <Send className="w-4 h-4 text-sky-400" /> Open Support Ticket
          </h2>
          <input required placeholder="Subject *" value={form.subject} onChange={(e) => setForm((f) => ({ ...f, subject: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
          <div className="grid grid-cols-2 gap-2">
            <select value={form.category} onChange={(e) => setForm((f) => ({ ...f, category: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2">
              <option value="technical">Technical Issue</option>
              <option value="billing">Subscription &amp; Billing</option>
              <option value="delivery">Delivery &amp; Riders</option>
              <option value="onboarding">Account Onboarding</option>
            </select>
            <select value={form.priority} onChange={(e) => setForm((f) => ({ ...f, priority: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2">
              <option value="normal">Normal Priority</option>
              <option value="high">High Priority</option>
              <option value="urgent">Urgent</option>
            </select>
          </div>
          <textarea required rows={4} placeholder="Describe the issue clearly..." value={form.message} onChange={(e) => setForm((f) => ({ ...f, message: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
          <button type="submit" className="w-full rounded-xl bg-sky-600 hover:bg-sky-500 text-white py-2.5 font-bold">
            Submit Ticket
          </button>
        </form>

        {/* Knowledge Base + My Tickets */}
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
                <details key={String(art.id)} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-3">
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
            {data.tickets.length === 0 ? (
              <div className="text-[var(--text-secondary)] py-3">
                No tickets found (sign in to view and reply to your support requests).
              </div>
            ) : (
              <div className="space-y-3">
                {data.tickets.map((t) => {
                  const id = String(t.id);
                  const msgs = (t.messages || []) as Array<Record<string, unknown>>;
                  return (
                    <div key={id} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-3.5 space-y-2">
                      <div className="flex justify-between font-semibold">
                        <span className="font-mono text-sky-400">{String(t.ticket_ref)} — {String(t.subject)}</span>
                        <span className="uppercase text-[10px] text-emerald-400">{String(t.status)}</span>
                      </div>
                      <div className="space-y-1 text-[11px]">
                        {msgs.map((m) => (
                          <div key={String(m.id)} className="rounded-lg bg-[var(--bg-app)] p-2">
                            <strong>{String(m.sender_name)} ({String(m.sender_role)}):</strong> {String(m.message)}
                          </div>
                        ))}
                      </div>
                      <div className="flex gap-2">
                        <input
                          value={replyText[id] || ''}
                          onChange={(e) => setReplyText((r) => ({ ...r, [id]: e.target.value }))}
                          placeholder="Write reply..."
                          className="flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5"
                        />
                        <button
                          type="button"
                          onClick={async () => {
                            if (!replyText[id]?.trim()) return;
                            await fetch('/api/support', {
                              method: 'POST',
                              headers: { 'Content-Type': 'application/json' },
                              body: JSON.stringify({ action: 'reply', ticketId: id, message: replyText[id] }),
                            });
                            setReplyText((r) => ({ ...r, [id]: '' }));
                            loadSupport();
                          }}
                          className="rounded-lg bg-sky-600 text-white px-3 py-1.5 font-semibold"
                        >
                          Reply
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </div>
      <SiteFooter />
    </div>
  );
}
