'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Award, Building2, Upload } from 'lucide-react';
import { BrandLogo } from '@/components/ui/BrandLogo';
import { AuthCopyrightFooter } from '@/components/ui/AuthCopyrightFooter';
import { PasswordInput } from '@/components/ui/PasswordInput';
import { OFFICIAL_HOSPITALITY_CONTACT } from '@/lib/config/brand-contact';
import { BIRTHDAY_MONTH_OPTIONS, validateCeoDateOfBirth } from '@/lib/domain/ceo-birthday-validation';
import { formatMoney } from '@/lib/utils/format';

const BUSINESS_CATEGORIES = [
  'Hotels',
  'Restaurants',
  'Bars',
  'Clubs',
  'Lounges',
  'Resorts',
  'Guest houses',
  'Event centres',
  'Hospitality businesses with multiple departments',
];

export default function RegisterBusinessPage() {
  const router = useRouter();
  const [form, setForm] = useState({
    businessName: '',
    category: 'Hotels',
    logoUrl: '',
    description: '',
    address: '',
    city: '',
    state: '',
    country: 'Nigeria',
    phone: '',
    businessEmail: '',
    website: '',
    operatingHours: '24/7',
    currency: 'NGN',
    taxRate: '7.5',
    serviceChargeRate: '5.0',
    defaultClosingTime: '00:00',
    timezone: 'Africa/Lagos',
    branchCount: '1',
    ownerName: '',
    ownerEmail: '',
    ownerPhone: '',
    ownerDobDay: '',
    ownerDobMonth: '',
    ownerDobYear: '',
    ownerPassword: '',
    startMode: 'trial' as 'trial' | 'pay_now',
    planCode: 'essential',
    promoCode: '',
  });
  const [plans, setPlans] = useState<Array<{
    id: string;
    code: string;
    name: string;
    description: string;
    annualPrice: number;
    effectiveAnnualPrice: number;
    currency: string;
    maxStaff: number;
    maxBranches: number;
    promoLabel: string;
  }>>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [idempotencyKey, setIdempotencyKey] = useState('');

  useEffect(() => {
    const newKey =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? `bizreg_${crypto.randomUUID()}`
        : `bizreg_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    setIdempotencyKey(newKey);
    fetch('/api/public/plans')
      .then((r) => r.json())
      .then((d) => {
        if (Array.isArray(d.plans)) setPlans(d.plans);
      })
      .catch(() => {});
  }, []);

  const handleLogoUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 4 * 1024 * 1024) {
      setError('Business logo must be 4 MB or smaller (PNG, JPEG, or WebP).');
      return;
    }
    const fd = new FormData();
    fd.append('file', file);
    const res = await fetch('/api/upload', { method: 'POST', body: fd });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.url) {
      setError('');
      setForm((prev) => ({ ...prev, logoUrl: data.url }));
    } else if (!res.ok) {
      setError(data.error || 'Logo upload failed (PNG, JPEG, or WebP up to 4 MB).');
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    const assembledDob =
      form.ownerDobYear && form.ownerDobMonth && form.ownerDobDay
        ? `${form.ownerDobYear}-${form.ownerDobMonth}-${form.ownerDobDay}`
        : '';
    const dobCheck = validateCeoDateOfBirth(assembledDob);
    if (!dobCheck.valid) {
      setError(dobCheck.error);
      return;
    }
    setLoading(true);
    try {
      const res = await fetch('/api/businesses/register', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(idempotencyKey ? { 'x-idempotency-key': idempotencyKey } : {}),
        },
        body: JSON.stringify({
          ...form,
          ownerDateOfBirth: dobCheck.normalizedDate,
          planCode: form.startMode === 'pay_now' ? form.planCode : '',
          activateTrial: form.startMode === 'trial',
          idempotencyKey,
          taxRate: Number(form.taxRate),
          serviceChargeRate: Number(form.serviceChargeRate),
          branchCount: Number(form.branchCount),
        }),
        signal: AbortSignal.timeout(32_000),
      });
      const isJson = (res.headers.get('content-type') || '').includes('application/json');
      const data = isJson ? await res.json().catch(() => ({})) : {};
      if (!res.ok) {
        setError(
          data.error ||
            (res.status >= 500
              ? 'Server or database connection timed out temporarily. Tap Create Business again — your request is protected against duplicates.'
              : 'Business registration failed')
        );
        return;
      }
      router.push(data.redirectTo || '/manager');
    } catch (err) {
      const isAbort = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      setError(
        isAbort
          ? 'The registration request took too long to respond. Please tap Create Business again cleanly — duplicate accounts are automatically prevented.'
          : 'Network error during registration. Check your connection and tap Create Business to retry safely.'
      );
    } finally {
      setLoading(false);
    }
  };

  const setField = (key: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => {
    if (key === 'ownerEmail' || key === 'businessName') {
      const nextKey =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? `bizreg_${crypto.randomUUID()}`
          : `bizreg_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
      setIdempotencyKey(nextKey);
    }
    setForm((prev) => ({ ...prev, [key]: e.target.value }));
  };

  return (
    <div className="min-h-screen bg-[var(--bg-app)] py-8 px-4">
      <div className="max-w-4xl mx-auto rounded-3xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 sm:p-8 space-y-6 shadow-2xl">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[var(--border-subtle)] pb-4">
          <div className="min-w-0 flex-1">
            <Link href="/" className="text-xs font-semibold text-sky-400 hover:underline">
              ← Back to HOSPITALITY OS
            </Link>
            <h1 className="text-2xl font-bold tracking-tight flex items-center gap-2 pt-1">
              <Building2 className="w-6 h-6 text-sky-400 shrink-0" />
              <span>Register Hospitality Business — HOSPITALITY OS</span>
            </h1>
            <p className="text-xs text-[var(--text-secondary)]">
              Provisions your isolated database workspace, public directory page, branches, starter departments, and CEO account.
            </p>
          </div>
          <BrandLogo variant="full" size="sm" className="shrink-0" />
        </div>

        {error && (
          <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-xs text-rose-400">
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-6 text-sm">
          <div className="space-y-4">
            <h2 className="text-xs font-bold uppercase tracking-wider text-sky-400">1. Business Identity & Profile</h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs text-[var(--text-secondary)] mb-1">Business Name *</label>
                <input
                  required
                  value={form.businessName}
                  onChange={setField('businessName')}
                  placeholder="e.g. Royal Palm Hotel & Lounge"
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-xs text-[var(--text-secondary)] mb-1">Business Category *</label>
                <select
                  value={form.category}
                  onChange={setField('category')}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                >
                  {BUSINESS_CATEGORIES.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </div>
              <div className="sm:col-span-2">
                <label className="block text-xs text-[var(--text-secondary)] mb-1">Business Description</label>
                <textarea
                  rows={2}
                  value={form.description}
                  onChange={setField('description')}
                  placeholder="Describe your hotel rooms, dining cuisine, lounge vibe, and services..."
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-xs text-[var(--text-secondary)] mb-1">Business Logo</label>
                <label className="flex items-center gap-2 rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 cursor-pointer text-xs">
                  <Upload className="w-4 h-4 text-sky-400" />
                  <span>{form.logoUrl ? 'Logo uploaded ✓' : 'Upload PNG/JPG/WebP logo (max 4 MB)'}</span>
                  <input type="file" accept="image/png,image/jpeg,image/webp" onChange={handleLogoUpload} className="hidden" />
                </label>
              </div>
              <div>
                <label className="block text-xs text-[var(--text-secondary)] mb-1">Operating Hours</label>
                <input
                  value={form.operatingHours}
                  onChange={setField('operatingHours')}
                  placeholder="e.g. 24/7 or 12:00 PM - 04:00 AM"
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
            </div>
          </div>

          <div className="space-y-4">
            <h2 className="text-xs font-bold uppercase tracking-wider text-sky-400">2. Location, Contact & Financial Rules</h2>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div className="sm:col-span-3">
                <label className="block text-xs text-[var(--text-secondary)] mb-1">Street Address *</label>
                <input
                  required
                  value={form.address}
                  onChange={setField('address')}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-xs text-[var(--text-secondary)] mb-1">City *</label>
                <input required value={form.city} onChange={setField('city')} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
              </div>
              <div>
                <label className="block text-xs text-[var(--text-secondary)] mb-1">State / Region</label>
                <input value={form.state} onChange={setField('state')} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
              </div>
              <div>
                <label className="block text-xs text-[var(--text-secondary)] mb-1">Country</label>
                <input value={form.country} onChange={setField('country')} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
              </div>
              <div>
                <label className="block text-xs text-[var(--text-secondary)] mb-1">Business Phone</label>
                <input value={form.phone} onChange={setField('phone')} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
              </div>
              <div>
                <label className="block text-xs text-[var(--text-secondary)] mb-1">Business Email</label>
                <input type="email" value={form.businessEmail} onChange={setField('businessEmail')} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
              </div>
              <div>
                <label className="block text-xs text-[var(--text-secondary)] mb-1">Website</label>
                <input value={form.website} onChange={setField('website')} placeholder="https://" className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
              </div>
              <div>
                <label className="block text-xs text-[var(--text-secondary)] mb-1">Currency</label>
                <select value={form.currency} onChange={setField('currency')} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2">
                  <option value="NGN">NGN (₦)</option>
                  <option value="USD">USD ($)</option>
                  <option value="GBP">GBP (£)</option>
                  <option value="EUR">EUR (€)</option>
                  <option value="GHS">GHS (₵)</option>
                  <option value="KES">KES (KSh)</option>
                </select>
              </div>
              <div>
                <label className="block text-xs text-[var(--text-secondary)] mb-1">Tax / VAT (%)</label>
                <input type="number" step="0.1" value={form.taxRate} onChange={setField('taxRate')} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
              </div>
              <div>
                <label className="block text-xs text-[var(--text-secondary)] mb-1">Service Charge (%)</label>
                <input type="number" step="0.1" value={form.serviceChargeRate} onChange={setField('serviceChargeRate')} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
              </div>
              <div>
                <label className="block text-xs text-[var(--text-secondary)] mb-1">Auto Shift Close Time</label>
                <input type="time" value={form.defaultClosingTime} onChange={setField('defaultClosingTime')} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
              </div>
              <div>
                <label className="block text-xs text-[var(--text-secondary)] mb-1">Timezone</label>
                <input value={form.timezone} onChange={setField('timezone')} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
              </div>
              <div>
                <label className="block text-xs text-[var(--text-secondary)] mb-1">Number of Branches</label>
                <input type="number" min="1" max="20" value={form.branchCount} onChange={setField('branchCount')} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
              </div>
            </div>
          </div>

          <div className="space-y-4">
            <h2 className="text-xs font-bold uppercase tracking-wider text-emerald-400">3. Business Owner / CEO Account</h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs text-[var(--text-secondary)] mb-1">Owner Full Name *</label>
                <input required value={form.ownerName} onChange={setField('ownerName')} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
              </div>
              <div>
                <label className="block text-xs text-[var(--text-secondary)] mb-1">Owner Email *</label>
                <input
                  type="email"
                  required
                  autoComplete="email"
                  autoCapitalize="none"
                  spellCheck={false}
                  value={form.ownerEmail}
                  onChange={setField('ownerEmail')}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-xs text-[var(--text-secondary)] mb-1">Owner Phone</label>
                <input value={form.ownerPhone} onChange={setField('ownerPhone')} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
              </div>
              <div>
                <label className="block text-xs text-[var(--text-secondary)] mb-1">CEO Password (min 6 chars) *</label>
                <PasswordInput
                  required
                  minLength={6}
                  autoComplete="new-password"
                  value={form.ownerPassword}
                  onChange={setField('ownerPassword')}
                  className="!py-2"
                />
              </div>
              <div className="sm:col-span-2">
                <label className="block text-xs text-[var(--text-secondary)] mb-1">
                  CEO Date of Birth (Day / Month / Year) *
                </label>
                <div className="grid grid-cols-3 gap-2">
                  <select
                    required
                    aria-label="CEO Birth Day"
                    value={form.ownerDobDay}
                    onChange={setField('ownerDobDay')}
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
                    required
                    aria-label="CEO Birth Month"
                    value={form.ownerDobMonth}
                    onChange={setField('ownerDobMonth')}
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
                    required
                    aria-label="CEO Birth Year"
                    value={form.ownerDobYear}
                    onChange={setField('ownerDobYear')}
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
                <p className="text-[11px] text-[var(--text-secondary)] mt-1">
                  Stored privately for CEO profile verification and automated annual GNV Worldwide / Hospitality OS birthday greetings at 7:00 AM Africa/Lagos.
                </p>
              </div>
            </div>
          </div>

          <div className="space-y-4">
            <h2 className="text-xs font-bold uppercase tracking-wider text-sky-400 flex items-center gap-1.5">
              <Award className="w-4 h-4" />
              4. Start Your 7-Day Free Trial or Select Annual Plan
            </h2>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <button
                type="button"
                onClick={() => setForm((prev) => ({ ...prev, startMode: 'trial' }))}
                className={`text-left rounded-2xl border p-4 transition space-y-1.5 ${
                  form.startMode === 'trial'
                    ? 'border-emerald-500 bg-emerald-500/15 ring-1 ring-emerald-400'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-app)] hover:border-emerald-500/40'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-bold text-sm text-emerald-300">Start Your 7-Day Free Trial – No Card Required.</span>
                  <span className="text-[10px] px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 font-bold uppercase">
                    Recommended
                  </span>
                </div>
                <p className="text-xs text-[var(--text-secondary)]">
                  Full Enterprise access (POS, Kitchen &amp; Bar, Inventory, Hotel &amp; Rooms, Accounting, Staff, QR Ordering &amp; Delivery) begins immediately after verifying your email.
                </p>
              </button>

              <button
                type="button"
                onClick={() => setForm((prev) => ({ ...prev, startMode: 'pay_now' }))}
                className={`text-left rounded-2xl border p-4 transition space-y-1.5 ${
                  form.startMode === 'pay_now'
                    ? 'border-sky-500 bg-sky-500/15 ring-1 ring-sky-400'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-app)] hover:border-sky-500/40'
                }`}
              >
                <div className="font-bold text-sm">Select Annual Plan &amp; Pay Immediately</div>
                <p className="text-xs text-[var(--text-secondary)]">
                  Skip the trial and activate an annual Essential, Professional, or Enterprise licence right away via Paystack or Bank Transfer.
                </p>
              </button>
            </div>

            {form.startMode === 'trial' ? (
              <div className="rounded-2xl border border-emerald-500/30 bg-emerald-500/5 p-4 text-xs space-y-2">
                <div className="font-bold text-emerald-300">
                  Included During Your 7-Day Free Trial (Enterprise Tier • Up to 30 Staff • 5 Branches):
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px] text-[var(--text-secondary)]">
                  <div>• POS &amp; Department Billing</div>
                  <div>• Inventory &amp; Stock Control</div>
                  <div>• Hotel Rooms &amp; Bookings</div>
                  <div>• Kitchen &amp; Bar KDS</div>
                  <div>• Staff Roles &amp; Shifts</div>
                  <div>• Accounting &amp; Closing Reports</div>
                  <div>• QR Ordering &amp; Customer Portal</div>
                  <div>• Hybrid Delivery &amp; Riders</div>
                </div>
                <div className="text-[11px] text-[var(--text-secondary)] pt-1">
                  After 7 days, choose Essential, Professional, or Enterprise cleanly—your business records remain preserved.
                </div>
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                {plans.map((p) => {
                  const selected = form.planCode === p.code;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => setForm((prev) => ({ ...prev, planCode: p.code }))}
                      className={`text-left rounded-2xl border p-4 transition flex flex-col justify-between gap-2 ${
                        selected
                          ? 'border-sky-500 bg-sky-500/15 ring-1 ring-sky-400'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-app)] hover:border-sky-500/40'
                      }`}
                    >
                      <div>
                        <div className="flex items-center justify-between gap-1">
                          <span className="font-bold text-sm">{p.name}</span>
                          {p.promoLabel && (
                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-400 font-semibold">
                              {p.promoLabel}
                            </span>
                          )}
                        </div>
                        <div className="text-base font-bold text-sky-400 mt-1">
                          {formatMoney(p.effectiveAnnualPrice, p.currency)}
                          <span className="text-[11px] font-normal text-[var(--text-secondary)]"> /year</span>
                        </div>
                        <p className="text-[11px] text-[var(--text-secondary)] mt-1.5 line-clamp-2">{p.description}</p>
                      </div>
                      <div className="text-[11px] font-medium pt-2 border-t border-[var(--border-subtle)]">
                        Up to {p.maxStaff} Staff • {p.maxBranches} Branch(es)
                      </div>
                    </button>
                  );
                })}
              </div>
            )}

            <div className="max-w-xs">
              <label className="block text-xs text-[var(--text-secondary)] mb-1">Promotional / Offer Code (Optional)</label>
              <input
                value={form.promoCode}
                onChange={setField('promoCode')}
                placeholder="e.g. GNVWELCOME10"
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 uppercase text-xs"
              />
            </div>
          </div>

          <button
            type="submit"
            disabled={loading}
            className="w-full rounded-xl bg-sky-600 hover:bg-sky-500 text-white py-3 font-bold text-sm disabled:opacity-50"
          >
            {loading
              ? 'Provisioning Multi-Tenant Workspace...'
              : form.startMode === 'trial'
              ? 'Create Business & Start Your 7-Day Free Trial – No Card Required'
              : 'Create Business & Proceed to Subscription Activation'}
          </button>

          <div className="pt-3 border-t border-[var(--border-subtle)] text-center text-[11px] text-[var(--text-secondary)] space-y-1">
            <div>
              Onboarding assistance:{' '}
              <a href={`mailto:${OFFICIAL_HOSPITALITY_CONTACT.supportEmail}`} className="text-sky-400 hover:underline">
                {OFFICIAL_HOSPITALITY_CONTACT.supportEmail}
              </a>{' '}
              • {OFFICIAL_HOSPITALITY_CONTACT.phone} •{' '}
              <a href={`mailto:${OFFICIAL_HOSPITALITY_CONTACT.generalEmail}`} className="text-sky-400 hover:underline">
                {OFFICIAL_HOSPITALITY_CONTACT.generalEmail}
              </a>
            </div>
            <div>
              By registering, you agree to our{' '}
              <Link href="/terms" className="text-sky-400 hover:underline">Terms of Service</Link> and{' '}
              <Link href="/privacy" className="text-sky-400 hover:underline">Privacy Policy</Link>.
            </div>
            <AuthCopyrightFooter compact />
          </div>
        </form>
      </div>
    </div>
  );
}
