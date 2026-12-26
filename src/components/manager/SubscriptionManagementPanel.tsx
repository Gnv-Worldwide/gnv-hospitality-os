'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Award,
  Building2,
  CheckCircle2,
  Circle,
  CreditCard,
  Download,
  FileText,
  Landmark,
  Lock,
  Printer,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Users,
} from 'lucide-react';
import { formatMoney } from '@/lib/utils/format';

interface SubSummary {
  subscription: {
    id: string;
    businessId: string;
    planId: string;
    planCode: string;
    planName: string;
    status: string;
    isTrial: boolean;
    trialDurationDays?: number;
    trialStartedAt?: string | null;
    trialEndsAt?: string | null;
    trialConvertedAt?: string | null;
    trialReviewStatus?: string;
    businessTimezone?: string;
    annualPrice: number;
    currency: string;
    maxStaff: number;
    maxBranches: number;
    features: string[];
    startsAt: string | null;
    expiresAt: string | null;
    remainingDays: number;
    remainingHours?: number;
    remainingMinutes?: number;
    remainingMs?: number;
    remainingLabel?: string;
    gracePeriodDays: number;
    graceEndsAt: string | null;
    suspensionReason: string;
    autoRenewConsent: boolean;
  };
  usage: {
    activeStaff: number;
    maxStaff: number;
    activeBranches: number;
    maxBranches: number;
  };
  licence: {
    id: string;
    licenceNumber: string;
    status: string;
    issuedAt: string;
    expiresAt: string | null;
    planName: string;
    authorizedStaff: number;
    authorizedBranches: number;
  } | null;
  invoices: Array<Record<string, unknown>>;
  payments: Array<Record<string, unknown>>;
  onboarding: {
    steps: Array<{ stepKey: string; title: string; tab: string; completed: boolean }>;
    completedCount: number;
    totalCount: number;
    percent: number;
  };
  notifications: Array<Record<string, unknown>>;
  platformBank: {
    companyName: string;
    bankName: string;
    accountName: string;
    accountNumber: string;
    swiftCode: string;
    instructions: string;
    supportEmail: string;
    supportPhone: string;
    defaultGraceDays: number;
  };
  platformGateways: {
    paystack: { configuredLive: boolean; mode: string; publicKey: string };
  };
  plans: Array<{
    id: string;
    code: string;
    name: string;
    description: string;
    annualPrice: number;
    effectiveAnnualPrice: number;
    currency: string;
    maxStaff: number;
    maxBranches: number;
    features: string[];
    promoLabel: string;
    promoDiscountPct: number;
  }>;
}

export function SubscriptionManagementPanel({
  initialSection = 'subscription',
  onNavigateTab,
  onStatusUpdated,
}: {
  initialSection?: 'subscription' | 'onboarding';
  onNavigateTab?: (tab: string) => void;
  onStatusUpdated?: () => void;
}) {
  const [data, setData] = useState<SubSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [selectedPlanCode, setSelectedPlanCode] = useState('');
  const [promoCode, setPromoCode] = useState('');
  const [activeInvoiceId, setActiveInvoiceId] = useState('');
  const [transferForm, setTransferForm] = useState({ senderName: '', senderBank: '', transferProofUrl: '' });
  const [pendingGatewayRef, setPendingGatewayRef] = useState<{
    paymentRef: string;
    provider: 'paystack';
    amount: number;
    authorizationUrl?: string;
    requiresExternalRedirect?: boolean;
    instructions: string;
  } | null>(null);
  const [certData, setCertData] = useState<Record<string, unknown> | null>(null);
  const [receiptInvoice, setReceiptInvoice] = useState<Record<string, unknown> | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/manager/subscription');
      const json = await res.json();
      if (!res.ok) {
        setErr(json.error || 'Could not load subscription status.');
        return;
      }
      setData(json);
      if (!selectedPlanCode && json.subscription?.planCode) {
        setSelectedPlanCode(json.subscription.planCode);
      }
      const openInv = (json.invoices || []).find(
        (i: Record<string, unknown>) => i.status === 'unpaid' || i.status === 'failed'
      );
      if (openInv && !activeInvoiceId) {
        setActiveInvoiceId(String(openInv.id));
      }
    } finally {
      setLoading(false);
    }
  }, [activeInvoiceId, selectedPlanCode]);

  const handledCallbackRef = useRef<string | null>(null);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const qs = new URLSearchParams(window.location.search);
    const returnedRef = (qs.get('paymentRef') || qs.get('trxref') || qs.get('reference') || '').trim();
    if (!returnedRef || handledCallbackRef.current === returnedRef) return;
    handledCallbackRef.current = returnedRef;

    (async () => {
      setErr('');
      const res = await fetch('/api/manager/subscription', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'verify_gateway', paymentRef: returnedRef }),
      });
      const json = await res.json().catch(() => ({}));
      const cleanUrl = new URL(window.location.href);
      cleanUrl.searchParams.delete('paymentRef');
      cleanUrl.searchParams.delete('trxref');
      cleanUrl.searchParams.delete('reference');
      window.history.replaceState({}, '', cleanUrl.pathname + cleanUrl.search);

      if (!res.ok || !json.verified) {
        if (!json.deduplicated) {
          setErr(json.message || json.error || 'Paystack subscription payment verification failed.');
        }
        await load();
        return;
      }
      setPendingGatewayRef(null);
      setActiveInvoiceId('');
      setMsg(
        `Subscription payment verified! Receipt ${json.receiptNumber} issued; licence ${json.licenceNumber || ''} is active.`
      );
      await load();
      onStatusUpdated?.();
    })();
  }, [load, onStatusUpdated]);

  const handleCreateInvoice = async (billingAction: 'renewal' | 'upgrade') => {
    setErr('');
    setMsg('');
    const res = await fetch('/api/manager/subscription', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'create_invoice',
        planCode: selectedPlanCode || data?.subscription.planCode,
        billingAction,
        promoCode: promoCode.trim() || undefined,
      }),
    });
    const json = await res.json();
    if (!res.ok) {
      setErr(json.error || 'Could not generate invoice');
      return;
    }
    setActiveInvoiceId(json.invoice.id);
    setMsg(`Generated invoice ${json.invoice.invoice_number}. Choose a GNV payment option below.`);
    await load();
  };

  const handleGatewayPay = async (provider: 'paystack') => {
    if (!activeInvoiceId) return;
    setErr('');
    setMsg('');
    const res = await fetch('/api/manager/subscription', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'initiate_gateway', invoiceId: activeInvoiceId, provider }),
    });
    const json = await res.json();
    if (!res.ok) {
      setErr(json.error || 'Failed to start subscription payment');
      return;
    }
    setPendingGatewayRef({
      paymentRef: json.payment.paymentRef,
      provider,
      amount: json.payment.amount,
      authorizationUrl: json.payment.authorizationUrl,
      requiresExternalRedirect: Boolean(json.payment.requiresExternalRedirect),
      instructions: json.payment.instructions,
    });
  };

  const handleConfirmGatewayVerification = async (simulatedSuccess: boolean) => {
    if (!pendingGatewayRef) return;
    setErr('');
    const res = await fetch('/api/manager/subscription', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'verify_gateway',
        paymentRef: pendingGatewayRef.paymentRef,
        confirmSandbox: simulatedSuccess && !pendingGatewayRef.requiresExternalRedirect,
        simulatedSuccess,
      }),
    });
    const json = await res.json();
    if (!res.ok || !json.verified) {
      setErr(json.message || json.error || 'Payment verification failed');
      setPendingGatewayRef(null);
      await load();
      return;
    }
    setPendingGatewayRef(null);
    setActiveInvoiceId('');
    setMsg(
      `Subscription payment verified! Receipt ${json.receiptNumber} issued; licence ${json.licenceNumber || ''} is active.`
    );
    await load();
    onStatusUpdated?.();
  };

  const handleSubmitBankTransfer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeInvoiceId) return;
    setErr('');
    setMsg('');
    const res = await fetch('/api/manager/subscription', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'submit_bank_transfer',
        invoiceId: activeInvoiceId,
        ...transferForm,
      }),
    });
    const json = await res.json();
    if (!res.ok) {
      setErr(json.error || 'Bank transfer submission failed');
      return;
    }
    setTransferForm({ senderName: '', senderBank: '', transferProofUrl: '' });
    setActiveInvoiceId('');
    setMsg(
      `Transfer reference ${json.transfer.paymentRef} submitted for GNV Super Admin verification. Your licence will activate once cleared.`
    );
    await load();
  };

  const handleOpenCertificate = async () => {
    const res = await fetch('/api/manager/subscription?mode=certificate');
    const json = await res.json();
    if (res.ok && json.certificate) setCertData(json.certificate);
    else setErr(json.error || 'Could not load licence certificate');
  };

  const handleToggleOnboarding = async (stepKey: string, completed: boolean) => {
    await fetch('/api/manager/subscription', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'toggle_onboarding_step', stepKey, completed }),
    });
    await load();
  };

  const handleToggleConsent = async () => {
    if (!data) return;
    await fetch('/api/manager/subscription', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'toggle_auto_renew_consent',
        consent: !data.subscription.autoRenewConsent,
      }),
    });
    await load();
  };

  if (loading && !data) {
    return (
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-8 text-center text-sm text-[var(--text-secondary)]">
        Loading GNV Subscription, Licence & Onboarding status...
      </div>
    );
  }
  if (!data) return null;

  const { subscription: sub, usage, licence, invoices, payments, onboarding, platformBank, plans } = data;
  const statusStyles: Record<string, string> = {
    active: 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30',
    expiring_soon: 'bg-amber-500/15 text-amber-400 border-amber-500/30',
    grace_period: 'bg-orange-500/15 text-orange-400 border-orange-500/30',
    pending_payment: 'bg-sky-500/15 text-sky-400 border-sky-500/30',
    expired: 'bg-rose-500/15 text-rose-400 border-rose-500/30',
    suspended: 'bg-rose-500/20 text-rose-400 border-rose-500/40',
    cancelled: 'bg-slate-500/15 text-slate-400 border-slate-500/30',
  };

  const activeInvoice = invoices.find((i) => String(i.id) === activeInvoiceId);

  return (
    <div className="space-y-6">
      {(msg || err) && (
        <div
          className={`rounded-xl border px-4 py-3 text-xs ${
            err
              ? 'border-rose-500/40 bg-rose-500/10 text-rose-300'
              : 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
          }`}
        >
          {err || msg}
        </div>
      )}

      {/* ONBOARDING CHECKLIST SECTION */}
      {(initialSection === 'onboarding' || onboarding.percent < 100) && (
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-bold flex items-center gap-2">
                <Sparkles className="w-4 h-4 text-sky-400" />
                Hospitality Property Onboarding Checklist ({onboarding.completedCount}/{onboarding.totalCount})
              </h2>
              <p className="text-xs text-[var(--text-secondary)]">
                Complete these 8 setup steps to take your property live on GNV Hospitality Management.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-sm font-bold text-sky-400">{onboarding.percent}% Ready</span>
              <div className="w-32 h-2 rounded-full bg-[var(--bg-elevated)] overflow-hidden">
                <div className="h-full bg-sky-500 transition-all" style={{ width: `${onboarding.percent}%` }} />
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
            {onboarding.steps.map((s, idx) => (
              <div
                key={s.stepKey}
                className={`rounded-xl border p-3 flex flex-col justify-between gap-2 ${
                  s.completed
                    ? 'border-emerald-500/30 bg-emerald-500/5'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)]'
                }`}
              >
                <div className="flex items-start gap-2">
                  <button
                    type="button"
                    onClick={() => handleToggleOnboarding(s.stepKey, !s.completed)}
                    className="mt-0.5 shrink-0"
                    title="Toggle completion"
                  >
                    {s.completed ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                    ) : (
                      <Circle className="w-4 h-4 text-[var(--text-secondary)]" />
                    )}
                  </button>
                  <div>
                    <div className="font-semibold">
                      {idx + 1}. {s.title}
                    </div>
                  </div>
                </div>
                {onNavigateTab && (
                  <button
                    type="button"
                    onClick={() => onNavigateTab(s.tab)}
                    className="text-left text-[11px] font-semibold text-sky-400 hover:underline"
                  >
                    Open Setup Module →
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 7-DAY FREE TRIAL BANNER */}
      {sub.isTrial && (
        <div
          className={`rounded-2xl border p-4 sm:p-5 flex flex-wrap items-center justify-between gap-4 ${
            sub.status === 'expired'
              ? 'border-rose-500/40 bg-rose-500/10'
              : sub.status === 'expiring_soon'
              ? 'border-amber-500/40 bg-amber-500/10'
              : 'border-emerald-500/40 bg-emerald-500/10'
          }`}
        >
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[11px] font-bold uppercase tracking-wider px-2.5 py-0.5 rounded-full bg-black/20 border border-white/15">
                {sub.status === 'expired'
                  ? '7-Day Free Trial Expired'
                  : sub.status === 'pending_payment'
                  ? 'Trial Pending Email Verification'
                  : '7-Day Enterprise Free Trial Active'}
              </span>
              <span className="text-xs font-bold tabular-nums">
                {sub.remainingLabel || `${sub.remainingDays} day(s) remaining`}
              </span>
            </div>
            <div className="text-xs text-[var(--text-secondary)]">
              Started:{' '}
              <span className="font-medium text-[var(--text-primary)]">
                {sub.trialStartedAt || sub.startsAt
                  ? new Intl.DateTimeFormat('en-NG', {
                      dateStyle: 'medium',
                      timeStyle: 'short',
                      timeZone: sub.businessTimezone || 'Africa/Lagos',
                    }).format(new Date(sub.trialStartedAt || sub.startsAt || ''))
                  : 'Pending Email OTP'}
              </span>{' '}
              • Expires ({sub.businessTimezone || 'Africa/Lagos'}):{' '}
              <span className="font-medium text-[var(--text-primary)]">
                {sub.trialEndsAt || sub.expiresAt
                  ? new Intl.DateTimeFormat('en-NG', {
                      dateStyle: 'medium',
                      timeStyle: 'short',
                      timeZone: sub.businessTimezone || 'Africa/Lagos',
                    }).format(new Date(sub.trialEndsAt || sub.expiresAt || ''))
                  : '—'}
              </span>
            </div>
            <p className="text-[11px] text-[var(--text-secondary)]">
              {sub.status === 'expired'
                ? 'All your business data, guest profiles, inventory, orders, and reports remain safely preserved. Select an annual plan to resume immediately.'
                : 'You have full Enterprise access during your 7-day trial. Choose Essential, Professional, or Enterprise anytime before expiry.'}
            </p>
          </div>
          <button
            type="button"
            onClick={() => document.getElementById('gnv-plan-upgrade-panel')?.scrollIntoView({ behavior: 'smooth' })}
            className="rounded-xl bg-sky-600 hover:bg-sky-500 text-white px-4 py-2 text-xs font-bold shrink-0"
          >
            Upgrade Subscription
          </button>
        </div>
      )}

      {/* SUBSCRIPTION & LICENCE OVERVIEW */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
        <div className="lg:col-span-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <div className="text-xs text-[var(--text-secondary)]">Current GNV Annual Plan</div>
              <h2 className="text-xl font-bold flex items-center gap-2 mt-0.5">
                <Award className="w-5 h-5 text-sky-400" />
                {sub.planName}
                <span
                  className={`text-[11px] px-2.5 py-0.5 rounded-full border uppercase font-semibold ${
                    statusStyles[sub.status] || statusStyles.active
                  }`}
                >
                  {sub.status.replace('_', ' ')}
                </span>
              </h2>
              <p className="text-xs text-[var(--text-secondary)] mt-1">
                Annual Rate: {formatMoney(sub.annualPrice, sub.currency)} • Separate GNV Worldwide SaaS Billing
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={handleOpenCertificate}
                className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] px-3 py-1.5 text-xs font-semibold hover:bg-[var(--bg-elevated)]"
              >
                <ShieldCheck className="w-3.5 h-3.5 text-sky-400" />
                View Licence Certificate
              </button>
              <a
                href={`mailto:${platformBank.supportEmail}?subject=${encodeURIComponent(`GNV Support: ${sub.businessId}`)}`}
                className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] px-3 py-1.5 text-xs font-medium hover:bg-[var(--bg-elevated)]"
              >
                Contact GNV Support
              </a>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
            <div className="rounded-xl bg-[var(--bg-elevated)] p-3">
              <div className="text-[var(--text-secondary)]">Software Licence</div>
              <div className="font-mono font-bold text-sky-400 mt-1">{licence?.licenceNumber || 'Pending'}</div>
            </div>
            <div className="rounded-xl bg-[var(--bg-elevated)] p-3">
              <div className="text-[var(--text-secondary)]">{sub.isTrial ? 'Trial Start Date' : 'Activation Date'}</div>
              <div className="font-semibold mt-1">
                {sub.trialStartedAt || sub.startsAt
                  ? new Intl.DateTimeFormat('en-NG', {
                      dateStyle: 'medium',
                      timeZone: sub.businessTimezone || 'Africa/Lagos',
                    }).format(new Date(sub.trialStartedAt || sub.startsAt || ''))
                  : 'Awaiting Verification'}
              </div>
            </div>
            <div className="rounded-xl bg-[var(--bg-elevated)] p-3">
              <div className="text-[var(--text-secondary)]">{sub.isTrial ? 'Trial Expiry Date' : 'Expiry Date'}</div>
              <div className="font-semibold mt-1">
                {sub.trialEndsAt || sub.expiresAt
                  ? new Intl.DateTimeFormat('en-NG', {
                      dateStyle: 'medium',
                      timeStyle: sub.isTrial ? 'short' : undefined,
                      timeZone: sub.businessTimezone || 'Africa/Lagos',
                    }).format(new Date(sub.trialEndsAt || sub.expiresAt || ''))
                  : '—'}
              </div>
            </div>
            <div className="rounded-xl bg-[var(--bg-elevated)] p-3">
              <div className="text-[var(--text-secondary)]">Remaining Time</div>
              <div className={`font-bold mt-1 ${sub.status === 'expired' ? 'text-rose-400' : 'text-emerald-400'}`}>
                {sub.isTrial ? sub.remainingLabel || `${sub.remainingDays} day(s)` : `${sub.remainingDays} day(s)`}
              </div>
            </div>
          </div>

          {/* Usage Quotas */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-1 text-xs">
            <div className="rounded-xl border border-[var(--border-subtle)] p-3 space-y-1.5">
              <div className="flex justify-between font-medium">
                <span className="flex items-center gap-1.5">
                  <Users className="w-3.5 h-3.5 text-sky-400" />
                  Staff Accounts Used
                </span>
                <span className="font-bold tabular-nums">
                  {usage.activeStaff} / {usage.maxStaff}
                </span>
              </div>
              <div className="h-2 rounded-full bg-[var(--bg-elevated)] overflow-hidden">
                <div
                  className={`h-full ${usage.activeStaff >= usage.maxStaff ? 'bg-amber-500' : 'bg-sky-500'}`}
                  style={{ width: `${Math.min(100, (usage.activeStaff / Math.max(1, usage.maxStaff)) * 100)}%` }}
                />
              </div>
            </div>

            <div className="rounded-xl border border-[var(--border-subtle)] p-3 space-y-1.5">
              <div className="flex justify-between font-medium">
                <span className="flex items-center gap-1.5">
                  <Building2 className="w-3.5 h-3.5 text-emerald-400" />
                  Active Branches Used
                </span>
                <span className="font-bold tabular-nums">
                  {usage.activeBranches} / {usage.maxBranches}
                </span>
              </div>
              <div className="h-2 rounded-full bg-[var(--bg-elevated)] overflow-hidden">
                <div
                  className={`h-full ${usage.activeBranches >= usage.maxBranches ? 'bg-amber-500' : 'bg-emerald-500'}`}
                  style={{ width: `${Math.min(100, (usage.activeBranches / Math.max(1, usage.maxBranches)) * 100)}%` }}
                />
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[var(--border-subtle)] text-xs">
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={sub.autoRenewConsent}
                onChange={handleToggleConsent}
                className="rounded border-[var(--border-subtle)]"
              />
              <span>I authorize annual renewal notices & billing reminders (7-day grace policy applies)</span>
            </label>
            <div className="text-[11px] text-[var(--text-secondary)]">
              Authorized Modules: {sub.features.length} enabled features
            </div>
          </div>
        </div>

        {/* RENEW OR CHANGE PLAN */}
        <div id="gnv-plan-upgrade-panel" className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4">
          <h3 className="text-sm font-bold flex items-center gap-2">
            <RefreshCw className="w-4 h-4 text-sky-400" />
            Renew or Upgrade Subscription
          </h3>
          <div className="space-y-2 text-xs">
            <label className="block text-[var(--text-secondary)]">Select Annual Plan</label>
            <select
              value={selectedPlanCode}
              onChange={(e) => setSelectedPlanCode(e.target.value)}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            >
              {plans.map((p) => (
                <option key={p.id} value={p.code}>
                  {p.name} — {formatMoney(p.effectiveAnnualPrice, p.currency)}/yr ({p.maxStaff} staff, {p.maxBranches} br)
                </option>
              ))}
            </select>

            <label className="block text-[var(--text-secondary)] pt-1">Promo / Introductory Code (Optional)</label>
            <input
              value={promoCode}
              onChange={(e) => setPromoCode(e.target.value)}
              placeholder="e.g. GNVWELCOME10"
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 uppercase"
            />
          </div>

          <div className="grid grid-cols-2 gap-2 pt-1">
            <button
              type="button"
              onClick={() => handleCreateInvoice('renewal')}
              className="rounded-xl bg-sky-600 hover:bg-sky-500 text-white py-2.5 px-3 text-xs font-semibold"
            >
              Renew Subscription
            </button>
            <button
              type="button"
              onClick={() => handleCreateInvoice('upgrade')}
              className="rounded-xl border border-sky-500/40 bg-sky-500/10 text-sky-400 hover:bg-sky-500/20 py-2.5 px-3 text-xs font-semibold"
            >
              Change / Upgrade Plan
            </button>
          </div>
          <p className="text-[11px] text-[var(--text-secondary)]">
            Early renewal extends cleanly from your existing expiry date — zero remaining days are lost.
          </p>
        </div>
      </div>

      {/* ACTIVE INVOICE PAYMENT PANEL */}
      {activeInvoice && (
        <div className="rounded-2xl border-2 border-sky-500/40 bg-[var(--bg-surface)] p-5 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="text-xs font-semibold uppercase tracking-wider text-sky-400">
                Pay GNV Worldwide Annual Subscription Invoice
              </div>
              <h3 className="text-lg font-bold mt-0.5">
                {String(activeInvoice.invoice_number)} — {String(activeInvoice.plan_name)} (
                {formatMoney(Number(activeInvoice.total_amount), String(activeInvoice.currency || 'NGN'))})
              </h3>
              <p className="text-xs text-[var(--text-secondary)]">
                This payment goes directly to GNV Worldwide and is isolated from your property guest/POS revenues.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setActiveInvoiceId('')}
              className="text-xs text-[var(--text-secondary)] hover:underline"
            >
              Close Checkout
            </button>
          </div>

          {pendingGatewayRef ? (
            <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 space-y-3 text-xs">
              <div className="font-bold text-amber-300">
                Complete {pendingGatewayRef.provider.toUpperCase()} Authorization ({pendingGatewayRef.paymentRef})
              </div>
              <p>{pendingGatewayRef.instructions}</p>
              <div className="flex flex-wrap gap-2">
                {pendingGatewayRef.authorizationUrl && (
                  <a
                    href={pendingGatewayRef.authorizationUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="rounded-xl bg-sky-600 hover:bg-sky-500 text-white px-4 py-2 font-semibold inline-flex items-center gap-1.5"
                  >
                    Proceed to {pendingGatewayRef.provider.toUpperCase()} Hosted Checkout
                  </a>
                )}
                <button
                  type="button"
                  onClick={() => handleConfirmGatewayVerification(true)}
                  className="rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white px-4 py-2 font-semibold"
                >
                  Verify & Confirm Paid ({formatMoney(pendingGatewayRef.amount, String(activeInvoice.currency || sub.currency))})
                </button>
                {process.env.NODE_ENV !== 'production' && !pendingGatewayRef.requiresExternalRedirect && (
                  <button
                    type="button"
                    onClick={() => handleConfirmGatewayVerification(false)}
                    className="rounded-xl border border-rose-500/40 text-rose-400 px-3 py-2 font-semibold"
                  >
                    Simulate Failed Payment
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
              {/* Online Gateways */}
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-4 space-y-3">
                <div className="text-xs font-bold flex items-center gap-2">
                  <CreditCard className="w-4 h-4 text-sky-400" />
                  Option 1: Instant Online Card / Transfer (Paystack)
                </div>
                <p className="text-xs text-[var(--text-secondary)]">
                  Verified automatically on the GNV server before activating your licence. Proceeds settle to{' '}
                  <strong>{platformBank.accountName}</strong> ({platformBank.bankName} • {platformBank.accountNumber} • SWIFT:{' '}
                  <span className="font-mono">{platformBank.swiftCode}</span>).
                </p>
                <div className="flex flex-wrap gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => handleGatewayPay('paystack')}
                    className="rounded-xl bg-sky-600 hover:bg-sky-500 text-white px-4 py-2.5 text-xs font-semibold"
                  >
                    Pay with GNV Paystack
                  </button>
                </div>
              </div>

              {/* GNV Bank Transfer */}
              <form
                onSubmit={handleSubmitBankTransfer}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-4 space-y-3 text-xs"
              >
                <div className="font-bold flex items-center gap-2">
                  <Landmark className="w-4 h-4 text-emerald-400" />
                  Option 2: Direct Bank Transfer to {platformBank.companyName}
                </div>
                <div className="rounded-lg bg-[var(--bg-surface)] p-2.5 space-y-0.5 border border-[var(--border-subtle)]">
                  <div>
                    Bank: <strong>{platformBank.bankName}</strong>
                  </div>
                  <div>
                    Account Name: <strong>{platformBank.accountName}</strong>
                  </div>
                  <div>
                    Account Number: <strong className="font-mono text-sky-400">{platformBank.accountNumber}</strong>
                  </div>
                  <div>
                    SWIFT / BIC Code: <strong className="font-mono text-emerald-400">{platformBank.swiftCode}</strong>
                  </div>
                  <div className="text-[11px] text-[var(--text-secondary)] pt-1">{platformBank.instructions}</div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <input
                    required
                    placeholder="Sender Full Name *"
                    value={transferForm.senderName}
                    onChange={(e) => setTransferForm((f) => ({ ...f, senderName: e.target.value }))}
                    className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
                  />
                  <input
                    required
                    placeholder="Sender Bank Name *"
                    value={transferForm.senderBank}
                    onChange={(e) => setTransferForm((f) => ({ ...f, senderBank: e.target.value }))}
                    className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
                  />
                </div>
                <input
                  placeholder="Transfer Reference / Proof URL (Optional)"
                  value={transferForm.transferProofUrl}
                  onChange={(e) => setTransferForm((f) => ({ ...f, transferProofUrl: e.target.value }))}
                  className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
                />
                <button
                  type="submit"
                  className="rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white px-4 py-2 font-semibold"
                >
                  Submit Transfer for GNV Super Admin Verification
                </button>
              </form>
            </div>
          )}
        </div>
      )}

      {/* INVOICES & PAYMENT HISTORY */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
          <h3 className="text-sm font-bold flex items-center gap-2">
            <FileText className="w-4 h-4 text-sky-400" />
            GNV Subscription Invoices
          </h3>
          <div className="overflow-x-auto text-xs">
            <table className="w-full text-left">
              <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                <tr>
                  <th className="py-2 pr-2">Invoice #</th>
                  <th className="py-2 pr-2">Plan</th>
                  <th className="py-2 pr-2">Amount</th>
                  <th className="py-2 pr-2">Status</th>
                  <th className="py-2">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {invoices.map((inv) => (
                  <tr key={String(inv.id)}>
                    <td className="py-2 pr-2 font-mono">{String(inv.invoice_number)}</td>
                    <td className="py-2 pr-2">{String(inv.plan_name)}</td>
                    <td className="py-2 pr-2 tabular-nums font-semibold">
                      {formatMoney(Number(inv.total_amount), String(inv.currency || 'NGN'))}
                    </td>
                    <td className="py-2 pr-2 capitalize">{String(inv.status).replace('_', ' ')}</td>
                    <td className="py-2 flex gap-2">
                      {(inv.status === 'unpaid' || inv.status === 'failed') && (
                        <button
                          type="button"
                          onClick={() => setActiveInvoiceId(String(inv.id))}
                          className="text-sky-400 font-semibold hover:underline"
                        >
                          Pay Now
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setReceiptInvoice(inv)}
                        className="text-[var(--text-secondary)] hover:text-sky-400 inline-flex items-center gap-1"
                      >
                        <Download className="w-3 h-3" />
                        {inv.status === 'paid' ? 'Receipt' : 'Invoice'}
                      </button>
                    </td>
                  </tr>
                ))}
                {invoices.length === 0 && (
                  <tr>
                    <td colSpan={5} className="py-4 text-center text-[var(--text-secondary)]">
                      No invoices recorded yet.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>

        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
          <h3 className="text-sm font-bold flex items-center gap-2">
            <Lock className="w-4 h-4 text-emerald-400" />
            Subscription Payment & Verification History
          </h3>
          <div className="overflow-x-auto text-xs">
            <table className="w-full text-left">
              <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                <tr>
                  <th className="py-2 pr-2">Ref</th>
                  <th className="py-2 pr-2">Method</th>
                  <th className="py-2 pr-2">Amount</th>
                  <th className="py-2 pr-2">Status</th>
                  <th className="py-2">Verified By</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {payments.map((p) => (
                  <tr key={String(p.id)}>
                    <td className="py-2 pr-2 font-mono">{String(p.payment_ref)}</td>
                    <td className="py-2 pr-2 capitalize">{String(p.provider).replace('_', ' ')}</td>
                    <td className="py-2 pr-2 tabular-nums font-semibold">
                      {formatMoney(Number(p.amount), String(p.currency || 'NGN'))}
                    </td>
                    <td className="py-2 pr-2 capitalize">{String(p.status).replace('_', ' ')}</td>
                    <td className="py-2 text-[var(--text-secondary)]">{String(p.verified_by_name || '—')}</td>
                  </tr>
                ))}
                {payments.length === 0 && (
                  <tr>
                    <td colSpan={5} className="py-4 text-center text-[var(--text-secondary)]">
                      No subscription payments submitted yet.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {/* PRINTABLE LICENCE CERTIFICATE MODAL */}
      {certData && (
        <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4">
          <div className="w-full max-w-xl rounded-3xl border-2 border-sky-500/40 bg-[var(--bg-surface)] p-6 space-y-4 shadow-2xl">
            <div className="flex items-start justify-between border-b border-[var(--border-subtle)] pb-3">
              <div>
                <div className="text-[11px] font-bold uppercase tracking-widest text-sky-400">
                  {String(certData.issuer)}
                </div>
                <h3 className="text-xl font-bold mt-1">Official Software Licence Certificate</h3>
              </div>
              <button
                type="button"
                onClick={() => setCertData(null)}
                className="text-xs px-2.5 py-1 rounded-lg border border-[var(--border-subtle)]"
              >
                Close
              </button>
            </div>

            <div className="grid grid-cols-2 gap-3 text-xs">
              <div>
                <span className="text-[var(--text-secondary)]">Licensed Business</span>
                <div className="font-bold text-sm">{String(certData.businessName)}</div>
              </div>
              <div>
                <span className="text-[var(--text-secondary)]">Licence Number</span>
                <div className="font-mono font-bold text-sky-400 text-sm">{String(certData.licenceNumber)}</div>
              </div>
              <div>
                <span className="text-[var(--text-secondary)]">Plan</span>
                <div className="font-semibold">{String(certData.planName)}</div>
              </div>
              <div>
                <span className="text-[var(--text-secondary)]">Status</span>
                <div className="font-semibold uppercase text-emerald-400">{String(certData.status)}</div>
              </div>
              <div>
                <span className="text-[var(--text-secondary)]">Issued / Expires</span>
                <div>
                  {String(certData.issuedAt).slice(0, 10)} → {certData.expiresAt ? String(certData.expiresAt).slice(0, 10) : 'Pending'}
                </div>
              </div>
              <div>
                <span className="text-[var(--text-secondary)]">Entitlements</span>
                <div>
                  {String(certData.authorizedStaff)} Staff • {String(certData.authorizedBranches)} Branch(es)
                </div>
              </div>
            </div>

            <div className="rounded-xl bg-[var(--bg-elevated)] p-3 text-[11px] font-mono text-[var(--text-secondary)]">
              Cryptographic Verification Digest: {String(certData.verificationDigestShort)}
            </div>

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => window.print()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-sky-600 text-white px-4 py-2 text-xs font-semibold"
              >
                <Printer className="w-3.5 h-3.5" />
                Print / Save PDF
              </button>
            </div>
          </div>
        </div>
      )}

      {/* PRINTABLE INVOICE / RECEIPT MODAL */}
      {receiptInvoice && (
        <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4">
          <div className="w-full max-w-lg rounded-3xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 space-y-4 shadow-2xl text-xs">
            <div className="flex items-start justify-between border-b border-[var(--border-subtle)] pb-3">
              <div>
                <div className="text-[11px] font-bold uppercase text-sky-400">{platformBank.companyName}</div>
                <h3 className="text-lg font-bold">
                  {receiptInvoice.status === 'paid' ? 'Official Subscription Receipt' : 'Subscription Invoice'}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setReceiptInvoice(null)}
                className="px-2.5 py-1 rounded-lg border border-[var(--border-subtle)]"
              >
                Close
              </button>
            </div>
            <div className="space-y-2">
              <div className="flex justify-between">
                <span className="text-[var(--text-secondary)]">Invoice Number</span>
                <span className="font-mono font-bold">{String(receiptInvoice.invoice_number)}</span>
              </div>
              {Boolean(receiptInvoice.receipt_number) && (
                <div className="flex justify-between">
                  <span className="text-[var(--text-secondary)]">Official Receipt #</span>
                  <span className="font-mono font-bold text-emerald-400">{String(receiptInvoice.receipt_number)}</span>
                </div>
              )}
              <div className="flex justify-between">
                <span className="text-[var(--text-secondary)]">Plan & Action</span>
                <span className="font-semibold">
                  {String(receiptInvoice.plan_name)} ({String(receiptInvoice.billing_action)})
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-[var(--text-secondary)]">Subtotal</span>
                <span>{formatMoney(Number(receiptInvoice.subtotal_amount), String(receiptInvoice.currency || 'NGN'))}</span>
              </div>
              {Number(receiptInvoice.discount_amount || 0) > 0 && (
                <div className="flex justify-between text-emerald-400">
                  <span>Promo Discount ({String(receiptInvoice.promo_code)})</span>
                  <span>-{formatMoney(Number(receiptInvoice.discount_amount), String(receiptInvoice.currency || 'NGN'))}</span>
                </div>
              )}
              <div className="flex justify-between text-sm font-bold pt-2 border-t border-[var(--border-subtle)]">
                <span>Total Amount</span>
                <span>{formatMoney(Number(receiptInvoice.total_amount), String(receiptInvoice.currency || 'NGN'))}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-[var(--text-secondary)]">Beneficiary Bank</span>
                <span className="font-medium">
                  {platformBank.bankName} • {platformBank.accountNumber} (SWIFT: {platformBank.swiftCode})
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-[var(--text-secondary)]">Status</span>
                <span className="uppercase font-bold">{String(receiptInvoice.status)}</span>
              </div>
            </div>
            <div className="flex justify-end pt-2">
              <button
                type="button"
                onClick={() => window.print()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-sky-600 text-white px-4 py-2 font-semibold"
              >
                <Printer className="w-3.5 h-3.5" />
                Print / Save PDF
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
