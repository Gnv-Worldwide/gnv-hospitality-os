'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { Cake, CheckCircle2, Lock, Save } from 'lucide-react';
import { BIRTHDAY_MONTH_OPTIONS, validateCeoDateOfBirth } from '@/lib/domain/ceo-birthday-validation';

interface CeoProfilePayload {
  profile: {
    userId: string;
    businessId: string;
    businessName: string;
    fullName: string;
    email: string;
    phone: string;
    dateOfBirth: string | null;
    needsDateOfBirth: boolean;
    birthdayGreetingsEnabled: boolean;
    emailVerified: boolean;
    communicationPreferences?: {
      birthdayGreetingsEnabled: boolean;
      marketingOptOut: boolean;
      contactSuppressed: boolean;
      effectiveDeliveryEnabled: boolean;
    };
  };
  latestGreeting: {
    celebration_year: number;
    celebration_date: string;
    status: string;
    sent_at: string | null;
  } | null;
}

export function CeoProfileCard({ onSaved }: { onSaved?: () => void }) {
  const [data, setData] = useState<CeoProfilePayload | null>(null);
  const [day, setDay] = useState('');
  const [month, setMonth] = useState('');
  const [year, setYear] = useState('');
  const [greetingsEnabled, setGreetingsEnabled] = useState(true);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/ceo/profile');
      if (!res.ok) return;
      const json = (await res.json()) as CeoProfilePayload;
      setData(json);
      setGreetingsEnabled(Boolean(json.profile?.birthdayGreetingsEnabled));
      const dob = String(json.profile?.dateOfBirth || '').trim();
      const m = dob.match(/^(\d{4})-(\d{2})-(\d{2})$/);
      if (m) {
        setYear(m[1]);
        setMonth(m[2]);
        setDay(m[3]);
      } else {
        setYear('');
        setMonth('');
        setDay('');
      }
    } catch {
      // Ignore transient network errors on settings load
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg('');
    setErr('');

    const payload: Record<string, unknown> = {
      birthdayGreetingsEnabled: greetingsEnabled,
    };

    if (day || month || year) {
      const assembled = day && month && year ? `${year}-${month}-${day}` : '';
      const dobCheck = validateCeoDateOfBirth(assembled);
      if (!dobCheck.valid) {
        setErr(dobCheck.error);
        return;
      }
      payload.dateOfBirth = dobCheck.normalizedDate;
    }

    setSaving(true);
    try {
      const res = await fetch('/api/ceo/profile', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setErr(json.error || 'Could not update CEO profile.');
        return;
      }
      setMsg('CEO profile and birthday greeting preferences saved.');
      await load();
      onSaved?.();
    } catch {
      setErr('Network error while saving CEO profile.');
    } finally {
      setSaving(false);
    }
  };

  if (!data) {
    return null;
  }

  const comm = data.profile.communicationPreferences;
  const blockedByMarketingOrSuppression = Boolean(comm && (comm.marketingOptOut || comm.contactSuppressed));

  return (
    <form
      onSubmit={handleSave}
      className="max-w-3xl rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4 text-xs"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-bold flex items-center gap-2">
            <Cake className="w-4 h-4 text-emerald-400" />
            CEO Profile &amp; Birthday Greeting Preferences
          </h3>
          <p className="text-[11px] text-[var(--text-secondary)]">
            Stored in a dedicated owner-restricted CEO profile table (inaccessible to ordinary staff). Automated greetings send at 7:00 AM Africa/Lagos on your birthday.
          </p>
        </div>
        <span className="inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full bg-slate-800 border border-[var(--border-subtle)] text-[var(--text-secondary)]">
          <Lock className="w-3 h-3" /> Private to Owner / CEO
        </span>
      </div>

      {data.profile.needsDateOfBirth && (
        <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-amber-200">
          Your CEO Date of Birth has not been set yet. Add your birth day, month, and year below to receive personalized annual birthday wishes from GNV Worldwide.
        </div>
      )}

      {blockedByMarketingOrSuppression && (
        <div className="rounded-xl border border-sky-500/40 bg-sky-500/10 px-3 py-2 text-sky-200">
          <strong>Delivery Paused by Communication Preferences:</strong>{' '}
          {comm?.contactSuppressed
            ? 'Your primary business email is currently suppressed due to a bounce/complaint.'
            : 'General promotional/marketing emails are opted out in Communication Preferences below.'}{' '}
          Birthday greetings respect this preference and will not be sent unless promotional/marketing delivery is active.
        </div>
      )}

      {(msg || err) && (
        <div
          className={`rounded-xl px-3 py-2 border ${
            err
              ? 'border-rose-500/30 bg-rose-500/10 text-rose-300'
              : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
          }`}
        >
          {err || msg}
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label className="block text-[11px] text-[var(--text-secondary)] mb-1">CEO Full Name</label>
          <input
            readOnly
            value={data.profile.fullName}
            className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)]/60 px-3 py-2 opacity-80"
          />
        </div>
        <div>
          <label className="block text-[11px] text-[var(--text-secondary)] mb-1">Verified CEO Email</label>
          <input
            readOnly
            value={data.profile.email}
            className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)]/60 px-3 py-2 opacity-80"
          />
        </div>
      </div>

      <div>
        <label className="block text-[11px] text-[var(--text-secondary)] mb-1">
          CEO Date of Birth (Day / Month / Year)
        </label>
        <div className="grid grid-cols-3 gap-2">
          <select
            aria-label="CEO Profile Birth Day"
            value={day}
            onChange={(e) => setDay(e.target.value)}
            className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
          >
            <option value="">Day</option>
            {Array.from({ length: 31 }, (_, i) => {
              const d = String(i + 1).padStart(2, '0');
              return (
                <option key={d} value={d}>
                  {i + 1}
                </option>
              );
            })}
          </select>
          <select
            aria-label="CEO Profile Birth Month"
            value={month}
            onChange={(e) => setMonth(e.target.value)}
            className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
          >
            <option value="">Month</option>
            {BIRTHDAY_MONTH_OPTIONS.map((m) => (
              <option key={m.value} value={m.value}>
                {m.label}
              </option>
            ))}
          </select>
          <select
            aria-label="CEO Profile Birth Year"
            value={year}
            onChange={(e) => setYear(e.target.value)}
            className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
          >
            <option value="">Year</option>
            {Array.from({ length: new Date().getFullYear() - 1900 }, (_, i) => {
              const y = String(new Date().getFullYear() - i);
              return (
                <option key={y} value={y}>
                  {y}
                </option>
              );
            })}
          </select>
        </div>
      </div>

      <div className="space-y-1">
        <label className="flex items-center gap-2 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={greetingsEnabled}
            onChange={(e) => setGreetingsEnabled(e.target.checked)}
            className="rounded border-[var(--border-subtle)]"
          />
          <span className="font-medium">
            Receive personalized annual GNV Worldwide / Hospitality OS birthday greetings at 7:00 AM Africa/Lagos
          </span>
        </label>
        <p className="text-[11px] text-[var(--text-secondary)] pl-5">
          Independent birthday opt-out (turning this off or clicking Unsubscribe in a birthday email pauses only birthday wishes; general marketing opt-outs or email suppressions below also pause birthday emails).
        </p>
      </div>

      {data.latestGreeting && (
        <div className="flex items-center gap-2 text-[11px] text-[var(--text-secondary)]">
          <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
          <span>
            Latest birthday greeting record ({data.latestGreeting.celebration_date}):{' '}
            <strong className="capitalize text-[var(--text-primary)]">{data.latestGreeting.status}</strong>
          </span>
        </div>
      )}

      <div className="flex justify-end">
        <button
          type="submit"
          disabled={saving}
          className="inline-flex items-center gap-1.5 rounded-xl bg-sky-600 hover:bg-sky-500 text-white px-4 py-2 font-semibold disabled:opacity-50"
        >
          <Save className="w-3.5 h-3.5" />
          {saving ? 'Saving...' : 'Save CEO Profile'}
        </button>
      </div>
    </form>
  );
}
