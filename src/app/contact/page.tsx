'use client';

import React, { useState } from 'react';
import Link from 'next/link';
import { Mail, MessageSquare, Phone, Send, ShieldCheck } from 'lucide-react';
import { BrandLogo } from '@/components/ui/BrandLogo';
import { SiteFooter } from '@/components/public/SiteFooter';
import { OFFICIAL_HOSPITALITY_CONTACT } from '@/lib/config/brand-contact';

export default function ContactPage() {
  const [form, setForm] = useState({
    name: '',
    email: '',
    phone: '',
    purpose: 'general' as 'general' | 'support' | 'admin',
    subject: '',
    message: '',
  });
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; msg: string } | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/public/contact', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(form),
      });
      const json = await res.json();
      if (!res.ok) {
        setFeedback({ ok: false, msg: json.error || 'Could not send enquiry. Please email or call us directly.' });
        return;
      }
      setFeedback({ ok: true, msg: json.message || 'Your message has been delivered to our team.' });
      setForm({ name: '', email: '', phone: '', purpose: 'general', subject: '', message: '' });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-[var(--bg-app)] text-[var(--text-primary)] flex flex-col">
      <header className="border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 sm:px-6 h-16 flex items-center justify-between gap-3">
        <Link href="/" className="min-w-0">
          <BrandLogo variant="compact" size="sm" subtitle="Contact & Official Channels" />
        </Link>
        <div className="flex items-center gap-2 text-xs">
          <Link href="/support" className="px-3 py-1.5 rounded-lg border border-[var(--border-subtle)]">
            Support Tickets
          </Link>
          <Link href="/login" className="px-3 py-1.5 rounded-lg bg-sky-600 text-white font-semibold">
            Sign In
          </Link>
        </div>
      </header>

      <main className="flex-1 max-w-6xl w-full mx-auto px-4 sm:px-6 py-8 space-y-8">
        <div className="space-y-2">
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight">Contact {OFFICIAL_HOSPITALITY_CONTACT.brandName}</h1>
          <p className="text-sm text-[var(--text-secondary)]">
            Operated by {OFFICIAL_HOSPITALITY_CONTACT.parentCompany} • Official Website:{' '}
            <a href={OFFICIAL_HOSPITALITY_CONTACT.officialWebsite} className="text-sky-400 hover:underline">
              {OFFICIAL_HOSPITALITY_CONTACT.officialWebsite}
            </a>
          </p>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div className="space-y-4">
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 text-xs">
              <div className="font-bold text-sm flex items-center gap-2">
                <Mail className="w-4 h-4 text-sky-400" /> Official Email Channels
              </div>
              <div>
                <div className="text-[var(--text-secondary)]">General Enquiries</div>
                <a href={`mailto:${OFFICIAL_HOSPITALITY_CONTACT.generalEmail}`} className="font-semibold text-sky-400 hover:underline">
                  {OFFICIAL_HOSPITALITY_CONTACT.generalEmail}
                </a>
              </div>
              <div>
                <div className="text-[var(--text-secondary)]">Customer Support (Reply-To)</div>
                <a href={`mailto:${OFFICIAL_HOSPITALITY_CONTACT.supportEmail}`} className="font-semibold text-sky-400 hover:underline">
                  {OFFICIAL_HOSPITALITY_CONTACT.supportEmail}
                </a>
              </div>
              <div>
                <div className="text-[var(--text-secondary)]">Platform Administration</div>
                <a href={`mailto:${OFFICIAL_HOSPITALITY_CONTACT.adminEmail}`} className="font-semibold text-sky-400 hover:underline">
                  {OFFICIAL_HOSPITALITY_CONTACT.adminEmail}
                </a>
              </div>
              <div className="pt-2 border-t border-[var(--border-subtle)]">
                <div className="text-[var(--text-secondary)] flex items-center gap-1.5">
                  <Phone className="w-3.5 h-3.5 text-emerald-400" /> Telephone / WhatsApp
                </div>
                <a href={OFFICIAL_HOSPITALITY_CONTACT.telHref} className="font-bold text-sm text-emerald-400 hover:underline">
                  {OFFICIAL_HOSPITALITY_CONTACT.phone}
                </a>
                <div className="mt-1">
                  <a
                    href={OFFICIAL_HOSPITALITY_CONTACT.whatsappHref}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 text-[11px] text-emerald-400 hover:underline"
                  >
                    <MessageSquare className="w-3.5 h-3.5" /> Message on WhatsApp
                  </a>
                </div>
              </div>
            </div>

            <div className="rounded-2xl border border-emerald-500/30 bg-emerald-500/10 p-4 text-xs space-y-1">
              <div className="font-bold flex items-center gap-1.5 text-emerald-300">
                <ShieldCheck className="w-4 h-4" /> Registered Businesses
              </div>
              <p className="text-[var(--text-secondary)]">
                Already signed in as a hotel, restaurant, bar, or customer? Use the{' '}
                <Link href="/support" className="text-sky-400 font-semibold hover:underline">
                  Tracked Support Ticket Portal
                </Link>{' '}
                for SLA tracking.
              </p>
            </div>
          </div>

          <form
            onSubmit={handleSubmit}
            className="lg:col-span-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 space-y-4 text-xs sm:text-sm"
          >
            <h2 className="text-base font-bold flex items-center gap-2">
              <Send className="w-4 h-4 text-sky-400" /> Send Direct Message
            </h2>

            {feedback && (
              <div
                className={`rounded-xl px-4 py-2.5 text-xs ${
                  feedback.ok
                    ? 'bg-emerald-500/15 border border-emerald-500/40 text-emerald-300'
                    : 'bg-rose-500/15 border border-rose-500/40 text-rose-300'
                }`}
              >
                {feedback.msg}
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs text-[var(--text-secondary)] mb-1">Full Name *</label>
                <input
                  required
                  value={form.name}
                  onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2.5"
                />
              </div>
              <div>
                <label className="block text-xs text-[var(--text-secondary)] mb-1">Email Address *</label>
                <input
                  type="email"
                  required
                  value={form.email}
                  onChange={(e) => setForm((f) => ({ ...f, email: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2.5"
                />
              </div>
              <div>
                <label className="block text-xs text-[var(--text-secondary)] mb-1">Telephone / WhatsApp</label>
                <input
                  type="tel"
                  value={form.phone}
                  onChange={(e) => setForm((f) => ({ ...f, phone: e.target.value }))}
                  placeholder="+234 ..."
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2.5"
                />
              </div>
              <div>
                <label className="block text-xs text-[var(--text-secondary)] mb-1">Department / Routing</label>
                <select
                  value={form.purpose}
                  onChange={(e) => setForm((f) => ({ ...f, purpose: e.target.value as 'general' | 'support' | 'admin' }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2.5"
                >
                  <option value="general">General Enquiries (info@hospitalityos.ng)</option>
                  <option value="support">Customer Support (support@hospitalityos.ng)</option>
                  <option value="admin">Platform Administration (admin@hospitalityos.ng)</option>
                </select>
              </div>
            </div>

            <div>
              <label className="block text-xs text-[var(--text-secondary)] mb-1">Subject *</label>
              <input
                required
                value={form.subject}
                onChange={(e) => setForm((f) => ({ ...f, subject: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2.5"
              />
            </div>

            <div>
              <label className="block text-xs text-[var(--text-secondary)] mb-1">Message *</label>
              <textarea
                required
                minLength={10}
                rows={5}
                value={form.message}
                onChange={(e) => setForm((f) => ({ ...f, message: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2.5"
              />
            </div>

            <button
              type="submit"
              disabled={submitting}
              className="rounded-xl bg-sky-600 hover:bg-sky-500 text-white px-5 py-2.5 text-sm font-semibold disabled:opacity-50"
            >
              {submitting ? 'Sending...' : 'Send Enquiry'}
            </button>
          </form>
        </div>
      </main>

      <SiteFooter />
    </div>
  );
}
