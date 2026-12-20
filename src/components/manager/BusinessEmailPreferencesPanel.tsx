'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { Bell, Lock, MailPlus, Trash2 } from 'lucide-react';

interface ContactRow {
  id: string;
  email: string;
  recipient_name: string;
  is_primary: number;
  email_verified: number;
  allow_essential_notices: number;
  allow_security_notices: number;
  allow_product_updates: number;
  allow_marketing: number;
}

export function BusinessEmailPreferencesPanel() {
  const [contacts, setContacts] = useState<ContactRow[]>([]);
  const [newEmail, setNewEmail] = useState('');
  const [newName, setNewName] = useState('');
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');

  const loadPrefs = useCallback(async () => {
    try {
      const res = await fetch('/api/manager/email-preferences');
      if (res.ok) {
        const json = await res.json();
        setContacts(json.contacts || []);
      }
    } catch {
      // ignore offline
    }
  }, []);

  useEffect(() => {
    loadPrefs();
  }, [loadPrefs]);

  const handleToggleOptional = async (c: ContactRow, field: 'allow_product_updates' | 'allow_marketing') => {
    setMsg('');
    setErr('');
    const nextUpdates = field === 'allow_product_updates' ? !Boolean(c.allow_product_updates) : Boolean(c.allow_product_updates);
    const nextMkt = field === 'allow_marketing' ? !Boolean(c.allow_marketing) : Boolean(c.allow_marketing);
    const res = await fetch('/api/manager/email-preferences', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'update_preferences',
        contactId: c.id,
        allowProductUpdates: nextUpdates,
        allowMarketing: nextMkt,
      }),
    });
    if (res.ok) {
      setMsg('Email communication preferences updated.');
      loadPrefs();
    }
  };

  const handleAddRecipient = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg('');
    setErr('');
    const res = await fetch('/api/manager/email-preferences', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'add_recipient', email: newEmail, recipientName: newName }),
    });
    const json = await res.json();
    if (!res.ok) {
      setErr(json.error || 'Could not add notification recipient');
      return;
    }
    setNewEmail('');
    setNewName('');
    setMsg('Added notification recipient.');
    loadPrefs();
  };

  return (
    <div className="max-w-3xl rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4 text-xs">
      <div>
        <h3 className="text-sm font-bold flex items-center gap-2">
          <Bell className="w-4 h-4 text-sky-400" />
          GNV Communication & Notification Preferences
        </h3>
        <p className="text-[11px] text-[var(--text-secondary)]">
          Manage optional feature announcements while keeping mandatory subscription renewals, maintenance alerts, and security notices active.
        </p>
      </div>

      {(msg || err) && (
        <div className={`rounded-xl px-3 py-2 border ${err ? 'border-rose-500/30 bg-rose-500/10 text-rose-300' : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'}`}>
          {err || msg}
        </div>
      )}

      <div className="space-y-2.5">
        {contacts.map((c) => (
          <div key={c.id} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-3.5 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="font-semibold">
                  {c.email}{' '}
                  {c.is_primary === 1 && (
                    <span className="ml-1.5 px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-400 text-[10px] font-bold">
                      Primary Business Email
                    </span>
                  )}
                </div>
                <div className="text-[10px] text-[var(--text-secondary)]">{c.recipient_name}</div>
              </div>
              {c.is_primary === 0 && (
                <button
                  type="button"
                  onClick={async () => {
                    await fetch('/api/manager/email-preferences', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ action: 'remove_recipient', contactId: c.id }),
                    });
                    loadPrefs();
                  }}
                  className="inline-flex items-center gap-1 text-rose-400 hover:underline"
                >
                  <Trash2 className="w-3.5 h-3.5" /> Remove
                </button>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px]">
              <div className="flex items-center gap-1.5 text-[var(--text-secondary)]">
                <Lock className="w-3 h-3 text-emerald-400" /> Essential Billing & Subscription Notices: <strong className="text-emerald-400">Always On</strong>
              </div>
              <div className="flex items-center gap-1.5 text-[var(--text-secondary)]">
                <Lock className="w-3 h-3 text-emerald-400" /> Security & Maintenance Alerts: <strong className="text-emerald-400">Always On</strong>
              </div>
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={Boolean(c.allow_product_updates)}
                  onChange={() => handleToggleOptional(c, 'allow_product_updates')}
                />
                <span>Optional Platform Feature Updates</span>
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={Boolean(c.allow_marketing)}
                  onChange={() => handleToggleOptional(c, 'allow_marketing')}
                />
                <span>General Announcements & Promotions</span>
              </label>
            </div>
          </div>
        ))}
      </div>

      <form onSubmit={handleAddRecipient} className="pt-2 border-t border-[var(--border-subtle)] grid grid-cols-1 sm:grid-cols-3 gap-2">
        <input
          placeholder="Recipient Role / Name (e.g. Finance Lead)"
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
          className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
        />
        <input
          type="email"
          required
          placeholder="Additional Notification Email *"
          value={newEmail}
          onChange={(e) => setNewEmail(e.target.value)}
          className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
        />
        <button type="submit" className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-sky-600 text-white px-3 py-2 font-semibold">
          <MailPlus className="w-3.5 h-3.5" /> Add Recipient
        </button>
      </form>
    </div>
  );
}
