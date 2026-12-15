'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  Award,
  BarChart3,
  Building2,
  CheckCircle2,
  CreditCard,
  Download,
  FileText,
  Landmark,
  Layers,
  Play,
  RefreshCw,
  Search,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Tag,
  XCircle,
} from 'lucide-react';
import { PortalShell, NavItem } from '@/components/ui/PortalShell';
import { HorizontalBarChart } from '@/components/ui/Charts';
import { formatMoney } from '@/lib/utils/format';

export default function GnvSuperAdminPage() {
  const router = useRouter();
  const [activeTab, setActiveTab] = useState('overview');
  const [data, setData] = useState<Record<string, unknown> | null>(null);
  const [adminUser, setAdminUser] = useState<{ fullName: string; platformRole?: string } | null>(null);
  const [filters, setFilters] = useState({ search: '', plan: '', status: '', paymentMethod: '', dateFrom: '', dateTo: '' });
  const [selectedBizId, setSelectedBizId] = useState<string | null>(null);
  const [bizDetail, setBizDetail] = useState<Record<string, unknown> | null>(null);
  const [actionForm, setActionForm] = useState({
    action: 'extend',
    planCode: 'professional',
    extendDays: '365',
    reason: '',
  });
  const [planForm, setPlanForm] = useState({
    id: '',
    code: '',
    name: '',
    description: '',
    annualPrice: '250000',
    maxStaff: '3',
    maxBranches: '1',
    featuresText: '',
    promoDiscountPct: '0',
    promoLabel: '',
  });
  const [promoForm, setPromoForm] = useState({
    code: '',
    title: '',
    discountType: 'percentage',
    discountValue: '10',
    applicablePlanCode: '',
    maxRedemptions: '100',
  });
  const [bankForm, setBankForm] = useState({
    companyName: '',
    bankName: '',
    accountName: '',
    accountNumber: '',
    instructions: '',
    supportEmail: '',
    supportPhone: '',
    defaultGraceDays: '7',
  });
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');

  const loadAll = useCallback(async () => {
    const meRes = await fetch('/api/auth/me');
    const meJson = await meRes.json();
    if (!meJson.user) {
      router.push('/login?next=/super-admin');
      return;
    }
    if (meJson.user.portalType !== 'platform_admin') {
      router.push(meJson.user.portalType === 'customer' ? '/customer' : '/manager');
      return;
    }
    setAdminUser({ fullName: meJson.user.fullName, platformRole: meJson.user.platformRole });

    const qs = new URLSearchParams();
    if (filters.search) qs.set('search', filters.search);
    if (filters.plan) qs.set('plan', filters.plan);
    if (filters.status) qs.set('status', filters.status);
    if (filters.paymentMethod) qs.set('paymentMethod', filters.paymentMethod);
    if (filters.dateFrom) qs.set('dateFrom', filters.dateFrom);
    if (filters.dateTo) qs.set('dateTo', filters.dateTo);

    const res = await fetch(`/api/super-admin/overview?${qs.toString()}`);
    if (res.ok) {
      const json = await res.json();
      setData(json);
      if (json.platformBank) {
        setBankForm({
          companyName: json.platformBank.companyName || '',
          bankName: json.platformBank.bankName || '',
          accountName: json.platformBank.accountName || '',
          accountNumber: json.platformBank.accountNumber || '',
          instructions: json.platformBank.instructions || '',
          supportEmail: json.platformBank.supportEmail || '',
          supportPhone: json.platformBank.supportPhone || '',
          defaultGraceDays: String(json.platformBank.defaultGraceDays ?? 7),
        });
      }
    }
  }, [filters, router]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const loadBizDetail = async (id: string) => {
    setSelectedBizId(id);
    const res = await fetch(`/api/super-admin/businesses/${id}`);
    if (res.ok) {
      setBizDetail(await res.json());
    }
  };

  const handleBusinessAction = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedBizId) return;
    setErr('');
    setMsg('');
    const res = await fetch(`/api/super-admin/businesses/${selectedBizId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: actionForm.action,
        planCode: actionForm.planCode,
        extendDays: Number(actionForm.extendDays),
        reason: actionForm.reason,
      }),
    });
    const json = await res.json();
    if (!res.ok) {
      setErr(json.error || 'Action failed');
      return;
    }
    setActionForm((f) => ({ ...f, reason: '' }));
    setMsg(`Business subscription updated (${actionForm.action}).`);
    await Promise.all([loadBizDetail(selectedBizId), loadAll()]);
  };

  const handleReviewTransfer = async (paymentId: string, decision: 'approve' | 'reject') => {
    setErr('');
    setMsg('');
    const notes =
      decision === 'reject'
        ? window.prompt('Enter rejection reason to notify the business:') || 'Transfer unconfirmed'
        : 'Verified in GNV bank statement';
    const res = await fetch('/api/super-admin/payments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'review_transfer', paymentId, decision, notes }),
    });
    const json = await res.json();
    if (!res.ok) {
      setErr(json.error || 'Transfer review failed');
      return;
    }
    setMsg(
      decision === 'approve'
        ? `Transfer verified! Licence ${json.licenceNumber || ''} activated and receipt ${json.receiptNumber || ''} issued.`
        : 'Bank transfer rejected and business notified.'
    );
    await loadAll();
  };

  const handleSavePlan = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    setMsg('');
    const res = await fetch('/api/super-admin/plans', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: planForm.id || undefined,
        code: planForm.code,
        name: planForm.name,
        description: planForm.description,
        annualPrice: Number(planForm.annualPrice),
        maxStaff: Number(planForm.maxStaff),
        maxBranches: Number(planForm.maxBranches),
        features: planForm.featuresText
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        promoDiscountPct: Number(planForm.promoDiscountPct || 0),
        promoLabel: planForm.promoLabel,
        isCustom: planForm.code === 'custom_enterprise',
      }),
    });
    const json = await res.json();
    if (!res.ok) {
      setErr(json.error || 'Failed to save subscription plan');
      return;
    }
    setMsg(`Subscription plan "${json.plan.name}" saved.`);
    setPlanForm({
      id: '',
      code: '',
      name: '',
      description: '',
      annualPrice: '250000',
      maxStaff: '3',
      maxBranches: '1',
      featuresText: '',
      promoDiscountPct: '0',
      promoLabel: '',
    });
    await loadAll();
  };

  const handleCreatePromo = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    setMsg('');
    const res = await fetch('/api/super-admin/plans', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'promo', ...promoForm }),
    });
    const json = await res.json();
    if (!res.ok) {
      setErr(json.error || 'Failed to create promo');
      return;
    }
    setMsg(`Promo offer "${json.promo.code}" created.`);
    setPromoForm({
      code: '',
      title: '',
      discountType: 'percentage',
      discountValue: '10',
      applicablePlanCode: '',
      maxRedemptions: '100',
    });
    await loadAll();
  };

  const handleSaveBankSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    setMsg('');
    const res = await fetch('/api/super-admin/payments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'update_platform_bank',
        ...bankForm,
        defaultGraceDays: Number(bankForm.defaultGraceDays || 7),
      }),
    });
    if (!res.ok) {
      setErr('Failed to update GNV bank settings');
      return;
    }
    setMsg('GNV Worldwide platform bank transfer & billing settings updated.');
    await loadAll();
  };

  const handleRunMaintenanceSweep = async () => {
    setErr('');
    setMsg('');
    const res = await fetch('/api/cron/subscriptions', { method: 'POST' });
    const json = await res.json();
    if (!res.ok) {
      setErr(json.error || 'Maintenance sweep failed');
      return;
    }
    setMsg(
      `Subscription lifecycle sweep completed: ${json.lifecycle.checked} checked, ${json.lifecycle.reminders30d} (30d), ${json.lifecycle.reminders14d} (14d), ${json.lifecycle.reminders7d} (7d), ${json.lifecycle.movedToGrace} grace, ${json.lifecycle.movedToExpired} expired.`
    );
    await loadAll();
  };

  if (!data) {
    return (
      <div className="min-h-screen bg-[var(--bg-app)] flex items-center justify-center text-sm text-[var(--text-secondary)]">
        Loading GNV Worldwide Super Admin Portal...
      </div>
    );
  }

  const kpis = data.kpis as Record<string, number>;
  const businesses = (data.businesses || []) as Array<Record<string, unknown>>;
  const payments = (data.payments || []) as Array<Record<string, unknown>>;
  const pendingTransfers = (data.pendingTransfers || []) as Array<Record<string, unknown>>;
  const outstandingInvoices = (data.outstandingInvoices || []) as Array<Record<string, unknown>>;
  const plans = (data.plans || []) as Array<Record<string, unknown>>;
  const promos = (data.promos || []) as Array<Record<string, unknown>>;
  const auditLogs = (data.auditLogs || []) as Array<Record<string, unknown>>;
  const revenueByPlan = (data.revenueByPlan || []) as Array<{ planName: string; total: number }>;
  const monthlyRevenue = (data.monthlyRevenue || []) as Array<{ month: string; total: number }>;

  const navItems: NavItem[] = [
    { id: 'overview', label: 'Overview & Revenue', icon: <BarChart3 className="w-4 h-4" /> },
    { id: 'businesses', label: 'Hospitality Businesses', icon: <Building2 className="w-4 h-4" />, badge: kpis.totalBusinesses },
    { id: 'transfers', label: 'Payments & Transfers', icon: <CreditCard className="w-4 h-4" />, badge: kpis.pendingTransfersCount },
    { id: 'plans', label: 'Plans & Promo Offers', icon: <Layers className="w-4 h-4" /> },
    { id: 'licences', label: 'GNV Licences', icon: <Award className="w-4 h-4" /> },
    { id: 'settings', label: 'GNV Settings & Audit', icon: <Settings className="w-4 h-4" /> },
  ];

  return (
    <PortalShell
      portalTitle="GNV Worldwide • Platform Admin"
      subtitle="SaaS Licensing, Annual Subscriptions & Tenant Governance"
      userName={adminUser?.fullName || 'GNV Super Admin'}
      userRoleLabel={adminUser?.platformRole === 'super_admin' ? 'GNV Super Admin' : 'GNV Support Admin'}
      navItems={navItems}
      activeTab={activeTab}
      onSelectTab={setActiveTab}
    >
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

        {/* OVERVIEW & REVENUE */}
        {activeTab === 'overview' && (
          <div className="space-y-6">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="text-xs text-[var(--text-secondary)]">
                Platform subscription revenue is 100% isolated from hotel & restaurant guest transactions.
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={handleRunMaintenanceSweep}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-sky-500/40 bg-sky-500/10 text-sky-400 px-3 py-1.5 text-xs font-semibold"
                >
                  <Play className="w-3.5 h-3.5" />
                  Run Renewal & Expiry Sweep
                </button>
                <a
                  href="/api/super-admin/overview?format=csv"
                  className="inline-flex items-center gap-1.5 rounded-xl bg-sky-600 text-white px-3 py-1.5 text-xs font-semibold"
                >
                  <Download className="w-3.5 h-3.5" />
                  Export Revenue CSV
                </a>
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-4">
              {[
                ['Registered Businesses', kpis.totalBusinesses, 'Multi-tenant workspaces', 'text-[var(--text-primary)]'],
                ['Active Subscriptions', kpis.activeSubscriptions, `${kpis.approachingExpiryCount} expiring <=30d`, 'text-emerald-400'],
                ['Awaiting Verification', kpis.pendingVerificationCount, `${kpis.pendingTransfersCount} bank transfer(s)`, 'text-sky-400'],
                ['Expired / Suspended', `${kpis.expiredSubscriptions} / ${kpis.suspendedBusinesses}`, `${kpis.outstandingInvoicesCount} open invoice(s)`, 'text-rose-400'],
                ['Net Subscription Revenue', formatMoney(kpis.netRevenue, 'NGN'), `Gross: ${formatMoney(kpis.grossRevenue, 'NGN')} • Refunds: ${formatMoney(kpis.refundedAmount, 'NGN')}`, 'text-emerald-400'],
              ].map(([label, val, sub, cls]) => (
                <div key={String(label)} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
                  <div className="text-[11px] text-[var(--text-secondary)]">{label}</div>
                  <div className={`text-xl font-bold tabular-nums mt-1 ${cls}`}>{String(val)}</div>
                  <div className="text-[11px] text-[var(--text-secondary)] mt-0.5">{sub}</div>
                </div>
              ))}
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
              <HorizontalBarChart
                title="Verified Subscription Revenue by Plan"
                subtitle="New subscriptions vs annual renewals"
                data={revenueByPlan.map((r) => ({ id: r.planName, label: r.planName, value: r.total }))}
                formatValue={(v) => formatMoney(v, 'NGN')}
              />
              <HorizontalBarChart
                title="Monthly Subscription Revenue Collection"
                subtitle={`New: ${formatMoney(kpis.newSubscriptionRevenue, 'NGN')} • Renewals: ${formatMoney(kpis.renewalRevenue, 'NGN')}`}
                accentClass="bg-emerald-500"
                data={monthlyRevenue.map((m) => ({ id: m.month, label: m.month, value: m.total }))}
                formatValue={(v) => formatMoney(v, 'NGN')}
              />
            </div>

            {outstandingInvoices.length > 0 && (
              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 text-xs">
                <h3 className="text-sm font-bold flex items-center gap-2">
                  <FileText className="w-4 h-4 text-amber-400" />
                  Outstanding / Pending Subscription Invoices ({outstandingInvoices.length})
                </h3>
                <div className="overflow-x-auto">
                  <table className="w-full text-left">
                    <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                      <tr>
                        <th className="py-2 pr-3">Invoice #</th>
                        <th className="py-2 pr-3">Business</th>
                        <th className="py-2 pr-3">Plan</th>
                        <th className="py-2 pr-3">Amount</th>
                        <th className="py-2">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--border-subtle)]">
                      {outstandingInvoices.map((inv) => (
                        <tr key={String(inv.id)}>
                          <td className="py-2 pr-3 font-mono">{String(inv.invoice_number)}</td>
                          <td className="py-2 pr-3 font-medium">{String(inv.business_name)}</td>
                          <td className="py-2 pr-3">{String(inv.plan_name)}</td>
                          <td className="py-2 pr-3 tabular-nums font-bold">
                            {formatMoney(Number(inv.total_amount), String(inv.currency || 'NGN'))}
                          </td>
                          <td className="py-2 uppercase text-amber-400 font-semibold">{String(inv.status)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        )}

        {/* REGISTERED BUSINESSES DIRECTORY & MANAGEMENT */}
        {activeTab === 'businesses' && (
          <div className="space-y-5">
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 grid grid-cols-1 sm:grid-cols-4 gap-3 text-xs">
              <div className="relative sm:col-span-2">
                <Search className="w-4 h-4 text-[var(--text-secondary)] absolute left-3 top-2.5" />
                <input
                  value={filters.search}
                  onChange={(e) => setFilters((f) => ({ ...f, search: e.target.value }))}
                  placeholder="Search business name, email, phone, or GNV-HM licence..."
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] pl-9 pr-3 py-2"
                />
              </div>
              <select
                value={filters.plan}
                onChange={(e) => setFilters((f) => ({ ...f, plan: e.target.value }))}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              >
                <option value="">All Plans</option>
                {plans.map((p) => (
                  <option key={String(p.id)} value={String(p.code)}>
                    {String(p.name)}
                  </option>
                ))}
              </select>
              <select
                value={filters.status}
                onChange={(e) => setFilters((f) => ({ ...f, status: e.target.value }))}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              >
                <option value="">All Statuses</option>
                <option value="active">Active</option>
                <option value="expiring_soon">Expiring Soon</option>
                <option value="pending_payment">Pending Payment</option>
                <option value="grace_period">Grace Period</option>
                <option value="expired">Expired</option>
                <option value="suspended">Suspended</option>
              </select>
            </div>

            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 overflow-x-auto text-xs">
              <table className="w-full text-left">
                <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                  <tr>
                    <th className="py-2 pr-3">Business</th>
                    <th className="py-2 pr-3">Licence #</th>
                    <th className="py-2 pr-3">Plan</th>
                    <th className="py-2 pr-3">Status</th>
                    <th className="py-2 pr-3">Usage</th>
                    <th className="py-2 pr-3">Expires</th>
                    <th className="py-2 pr-3">Paid</th>
                    <th className="py-2">Manage</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {businesses.map((b) => (
                    <tr key={String(b.id)}>
                      <td className="py-2.5 pr-3">
                        <div className="font-semibold">{String(b.name)}</div>
                        <div className="text-[11px] text-[var(--text-secondary)]">
                          {String(b.category)} • {String(b.business_email || '—')}
                        </div>
                      </td>
                      <td className="py-2.5 pr-3 font-mono text-sky-400">{String(b.licence_number || 'Pending')}</td>
                      <td className="py-2.5 pr-3">{String(b.plan_name || '—')}</td>
                      <td className="py-2.5 pr-3 uppercase font-semibold">{String(b.subscription_status || b.business_status)}</td>
                      <td className="py-2.5 pr-3 tabular-nums">
                        {String(b.staff_count)}/{String(b.max_staff)} staff • {String(b.branch_count)}/{String(b.max_branches)} br
                      </td>
                      <td className="py-2.5 pr-3">{b.expires_at ? String(b.expires_at).slice(0, 10) : '—'}</td>
                      <td className="py-2.5 pr-3 tabular-nums font-semibold">
                        {formatMoney(Number(b.total_paid_subscription || 0), 'NGN')}
                      </td>
                      <td className="py-2.5">
                        <button
                          type="button"
                          onClick={() => loadBizDetail(String(b.id))}
                          className="rounded-lg bg-sky-600/20 text-sky-400 border border-sky-500/30 px-2.5 py-1 font-semibold hover:bg-sky-600 hover:text-white"
                        >
                          Manage
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {bizDetail && (
              <div className="rounded-2xl border-2 border-sky-500/40 bg-[var(--bg-surface)] p-5 space-y-5 text-xs">
                <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[var(--border-subtle)] pb-3">
                  <div>
                    <div className="text-[11px] uppercase text-sky-400 font-bold">Business Governance Console</div>
                    <h3 className="text-lg font-bold">
                      {String((bizDetail.business as Record<string, unknown>).name)} (
                      {String((bizDetail.licence as Record<string, unknown>)?.licence_number || 'No Licence')})
                    </h3>
                    <div className="text-[var(--text-secondary)]">
                      Licence Server Integrity:{' '}
                      {(bizDetail.licenceVerification as Record<string, unknown>)?.valid ? (
                        <span className="text-emerald-400 font-bold">VERIFIED VALID</span>
                      ) : (
                        <span className="text-rose-400 font-bold">
                          RESTRICTED ({String((bizDetail.licenceVerification as Record<string, unknown>)?.reason || '')})
                        </span>
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedBizId(null);
                      setBizDetail(null);
                    }}
                    className="px-3 py-1 rounded-lg border border-[var(--border-subtle)]"
                  >
                    Close
                  </button>
                </div>

                <form onSubmit={handleBusinessAction} className="grid grid-cols-1 sm:grid-cols-5 gap-3 items-end">
                  <div>
                    <label className="block text-[var(--text-secondary)] mb-1">Admin Action</label>
                    <select
                      value={actionForm.action}
                      onChange={(e) => setActionForm((f) => ({ ...f, action: e.target.value }))}
                      className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
                    >
                      <option value="activate">Activate Subscription</option>
                      <option value="reactivate">Reactivate Subscription</option>
                      <option value="extend">Extend Subscription (Days)</option>
                      <option value="change_plan">Change Plan</option>
                      <option value="suspend">Suspend Business</option>
                      <option value="cancel">Cancel Subscription</option>
                    </select>
                  </div>

                  {actionForm.action === 'change_plan' && (
                    <div>
                      <label className="block text-[var(--text-secondary)] mb-1">Target Plan</label>
                      <select
                        value={actionForm.planCode}
                        onChange={(e) => setActionForm((f) => ({ ...f, planCode: e.target.value }))}
                        className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
                      >
                        {plans.map((p) => (
                          <option key={String(p.id)} value={String(p.code)}>
                            {String(p.name)}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}

                  {actionForm.action === 'extend' && (
                    <div>
                      <label className="block text-[var(--text-secondary)] mb-1">Extension Days</label>
                      <input
                        type="number"
                        min="1"
                        max="730"
                        value={actionForm.extendDays}
                        onChange={(e) => setActionForm((f) => ({ ...f, extendDays: e.target.value }))}
                        className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
                      />
                    </div>
                  )}

                  <div className="sm:col-span-2">
                    <label className="block text-[var(--text-secondary)] mb-1">Recorded Reason *</label>
                    <input
                      required
                      placeholder="Mandatory audit reason (e.g. Verified corporate agreement)"
                      value={actionForm.reason}
                      onChange={(e) => setActionForm((f) => ({ ...f, reason: e.target.value }))}
                      className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
                    />
                  </div>

                  <button
                    type="submit"
                    className="rounded-xl bg-sky-600 hover:bg-sky-500 text-white py-2 px-4 font-semibold"
                  >
                    Apply & Audit
                  </button>
                </form>
              </div>
            )}
          </div>
        )}

        {/* BANK TRANSFERS & SUBSCRIPTION PAYMENTS */}
        {activeTab === 'transfers' && (
          <div className="space-y-6 text-xs">
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
              <h3 className="text-sm font-bold flex items-center gap-2">
                <Landmark className="w-4 h-4 text-amber-400" />
                Pending Bank Transfer Verification Queue ({pendingTransfers.length})
              </h3>
              {pendingTransfers.length === 0 ? (
                <div className="py-6 text-center text-[var(--text-secondary)]">
                  No bank transfers awaiting Super Admin verification.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left">
                    <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                      <tr>
                        <th className="py-2 pr-3">Payment Ref</th>
                        <th className="py-2 pr-3">Business</th>
                        <th className="py-2 pr-3">Plan / Invoice</th>
                        <th className="py-2 pr-3">Sender & Bank</th>
                        <th className="py-2 pr-3">Amount</th>
                        <th className="py-2">Verification Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--border-subtle)]">
                      {pendingTransfers.map((t) => (
                        <tr key={String(t.id)}>
                          <td className="py-2.5 pr-3 font-mono font-bold text-sky-400">{String(t.payment_ref)}</td>
                          <td className="py-2.5 pr-3 font-semibold">{String(t.business_name)}</td>
                          <td className="py-2.5 pr-3">
                            {String(t.plan_name)} ({String(t.invoice_number)})
                          </td>
                          <td className="py-2.5 pr-3">
                            {String(t.transfer_sender_name)} • {String(t.transfer_bank_name)}
                          </td>
                          <td className="py-2.5 pr-3 tabular-nums font-bold">
                            {formatMoney(Number(t.amount), String(t.currency || 'NGN'))}
                          </td>
                          <td className="py-2.5 flex gap-2">
                            <button
                              type="button"
                              onClick={() => handleReviewTransfer(String(t.id), 'approve')}
                              className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 text-white px-2.5 py-1 font-semibold"
                            >
                              <CheckCircle2 className="w-3.5 h-3.5" />
                              Verify & Activate
                            </button>
                            <button
                              type="button"
                              onClick={() => handleReviewTransfer(String(t.id), 'reject')}
                              className="inline-flex items-center gap-1 rounded-lg border border-rose-500/40 text-rose-400 px-2.5 py-1 font-semibold"
                            >
                              <XCircle className="w-3.5 h-3.5" />
                              Reject
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 overflow-x-auto">
              <h3 className="text-sm font-bold">All GNV Subscription Transactions</h3>
              <table className="w-full text-left">
                <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                  <tr>
                    <th className="py-2 pr-3">Ref</th>
                    <th className="py-2 pr-3">Business</th>
                    <th className="py-2 pr-3">Plan</th>
                    <th className="py-2 pr-3">Method</th>
                    <th className="py-2 pr-3">Amount</th>
                    <th className="py-2 pr-3">Status</th>
                    <th className="py-2">Verified By</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {payments.map((p) => (
                    <tr key={String(p.id)}>
                      <td className="py-2 pr-3 font-mono">{String(p.payment_ref)}</td>
                      <td className="py-2 pr-3">{String(p.business_name)}</td>
                      <td className="py-2 pr-3">{String(p.plan_name)}</td>
                      <td className="py-2 pr-3 capitalize">{String(p.provider).replace('_', ' ')}</td>
                      <td className="py-2 pr-3 tabular-nums font-bold">
                        {formatMoney(Number(p.amount), String(p.currency || 'NGN'))}
                      </td>
                      <td className="py-2 pr-3 uppercase font-semibold">{String(p.status)}</td>
                      <td className="py-2">{String(p.verified_by_name || '—')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* PLANS & PROMOTIONS */}
        {activeTab === 'plans' && (
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 text-xs">
            <div className="lg:col-span-2 space-y-4">
              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
                <h3 className="text-sm font-bold">Configurable Subscription Plans</h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {plans.map((p) => (
                    <div key={String(p.id)} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-4 space-y-2">
                      <div className="flex justify-between items-start">
                        <div>
                          <div className="font-bold text-sm">{String(p.name)}</div>
                          <div className="font-mono text-[11px] text-[var(--text-secondary)]">{String(p.code)}</div>
                        </div>
                        <button
                          type="button"
                          onClick={() =>
                            setPlanForm({
                              id: String(p.id),
                              code: String(p.code),
                              name: String(p.name),
                              description: String(p.description || ''),
                              annualPrice: String(p.annualPrice),
                              maxStaff: String(p.maxStaff),
                              maxBranches: String(p.maxBranches),
                              featuresText: ((p.features as string[]) || []).join(', '),
                              promoDiscountPct: String(p.promoDiscountPct || 0),
                              promoLabel: String(p.promoLabel || ''),
                            })
                          }
                          className="text-sky-400 font-semibold hover:underline"
                        >
                          Edit Plan
                        </button>
                      </div>
                      <div className="text-base font-bold text-sky-400">
                        {formatMoney(Number(p.annualPrice), String(p.currency || 'NGN'))}/yr
                      </div>
                      <div>
                        Max Staff: <strong>{String(p.maxStaff)}</strong> • Max Branches:{' '}
                        <strong>{String(p.maxBranches)}</strong>
                      </div>
                      <div className="text-[11px] text-[var(--text-secondary)]">
                        {((p.features as string[]) || []).length} feature entitlements •{' '}
                        {p.isArchived ? 'ARCHIVED' : p.isActive ? 'ACTIVE' : 'INACTIVE'}
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
                <h3 className="text-sm font-bold flex items-center gap-2">
                  <Tag className="w-4 h-4 text-emerald-400" />
                  Promotional Offers & Introductory Codes
                </h3>
                <div className="space-y-2">
                  {promos.map((pr) => (
                    <div key={String(pr.id)} className="flex justify-between items-center rounded-xl bg-[var(--bg-elevated)] p-3">
                      <div>
                        <span className="font-mono font-bold text-emerald-400">{String(pr.code)}</span> — {String(pr.title)} (
                        {pr.discount_type === 'percentage' ? `${pr.discount_value}% off` : formatMoney(Number(pr.discount_value), 'NGN')})
                      </div>
                      <span className="text-[var(--text-secondary)]">
                        Used: {String(pr.redemptions_count)}/{String(pr.max_redemptions || '∞')}
                      </span>
                    </div>
                  ))}
                  {promos.length === 0 && <div className="text-[var(--text-secondary)]">No promotional codes configured yet.</div>}
                </div>
              </div>
            </div>

            <div className="space-y-4">
              <form onSubmit={handleSavePlan} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
                <h3 className="text-sm font-bold">{planForm.id ? `Edit Plan: ${planForm.name}` : 'Create / Update Plan'}</h3>
                <input required placeholder="Plan Code (e.g. hospitality_plus)" value={planForm.code} onChange={(e) => setPlanForm((f) => ({ ...f, code: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
                <input required placeholder="Display Name" value={planForm.name} onChange={(e) => setPlanForm((f) => ({ ...f, name: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
                <input type="number" required placeholder="Annual Price (NGN)" value={planForm.annualPrice} onChange={(e) => setPlanForm((f) => ({ ...f, annualPrice: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
                <div className="grid grid-cols-2 gap-2">
                  <input type="number" min="1" required placeholder="Max Staff" value={planForm.maxStaff} onChange={(e) => setPlanForm((f) => ({ ...f, maxStaff: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
                  <input type="number" min="1" required placeholder="Max Branches" value={planForm.maxBranches} onChange={(e) => setPlanForm((f) => ({ ...f, maxBranches: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
                </div>
                <textarea rows={2} placeholder="Comma-separated feature keys" value={planForm.featuresText} onChange={(e) => setPlanForm((f) => ({ ...f, featuresText: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
                <div className="grid grid-cols-2 gap-2">
                  <input type="number" min="0" max="90" placeholder="Promo %" value={planForm.promoDiscountPct} onChange={(e) => setPlanForm((f) => ({ ...f, promoDiscountPct: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
                  <input placeholder="Promo Label" value={planForm.promoLabel} onChange={(e) => setPlanForm((f) => ({ ...f, promoLabel: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
                </div>
                <button type="submit" className="w-full rounded-xl bg-sky-600 text-white py-2 font-semibold">
                  Save Plan Configuration
                </button>
              </form>

              <form onSubmit={handleCreatePromo} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
                <h3 className="text-sm font-bold">Create Promo Code</h3>
                <input required placeholder="Code (e.g. GNVLAUNCH20)" value={promoForm.code} onChange={(e) => setPromoForm((f) => ({ ...f, code: e.target.value.toUpperCase() }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 uppercase" />
                <input required placeholder="Offer Title" value={promoForm.title} onChange={(e) => setPromoForm((f) => ({ ...f, title: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
                <div className="grid grid-cols-2 gap-2">
                  <select value={promoForm.discountType} onChange={(e) => setPromoForm((f) => ({ ...f, discountType: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2">
                    <option value="percentage">Percentage (%)</option>
                    <option value="fixed">Fixed Amount</option>
                  </select>
                  <input type="number" min="1" required value={promoForm.discountValue} onChange={(e) => setPromoForm((f) => ({ ...f, discountValue: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
                </div>
                <button type="submit" className="w-full rounded-xl bg-emerald-600 text-white py-2 font-semibold">
                  Create Promo Code
                </button>
              </form>
            </div>
          </div>
        )}

        {/* LICENCES REGISTRY */}
        {activeTab === 'licences' && (
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 overflow-x-auto text-xs space-y-3">
            <h3 className="text-sm font-bold flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-sky-400" />
              GNV Software Licence Registry
            </h3>
            <table className="w-full text-left">
              <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                <tr>
                  <th className="py-2 pr-3">Licence Number</th>
                  <th className="py-2 pr-3">Business</th>
                  <th className="py-2 pr-3">Plan</th>
                  <th className="py-2 pr-3">Staff / Branch Cap</th>
                  <th className="py-2 pr-3">Expiry Date</th>
                  <th className="py-2">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {businesses.map((b) => (
                  <tr key={String(b.id)}>
                    <td className="py-2 pr-3 font-mono font-bold text-sky-400">{String(b.licence_number || 'Pending')}</td>
                    <td className="py-2 pr-3 font-semibold">{String(b.name)}</td>
                    <td className="py-2 pr-3">{String(b.plan_name)}</td>
                    <td className="py-2 pr-3">
                      {String(b.max_staff)} staff • {String(b.max_branches)} branch(es)
                    </td>
                    <td className="py-2 pr-3">{b.expires_at ? String(b.expires_at).slice(0, 10) : '—'}</td>
                    <td className="py-2 uppercase font-semibold">{String(b.licence_status || 'pending')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/* PLATFORM SETTINGS & AUDIT LOGS */}
        {activeTab === 'settings' && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 text-xs">
            <form onSubmit={handleSaveBankSettings} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 h-fit">
              <h3 className="text-sm font-bold flex items-center gap-2">
                <Landmark className="w-4 h-4 text-sky-400" />
                GNV Worldwide Bank Account (For SaaS Subscription Transfers)
              </h3>
              <p className="text-[var(--text-secondary)]">
                Shown to hospitality businesses paying annual GNV subscription invoices via Bank Transfer. Separate from business customer payments.
              </p>
              <input placeholder="Company Name" value={bankForm.companyName} onChange={(e) => setBankForm((f) => ({ ...f, companyName: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
              <input required placeholder="Bank Name" value={bankForm.bankName} onChange={(e) => setBankForm((f) => ({ ...f, bankName: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
              <div className="grid grid-cols-2 gap-2">
                <input required placeholder="Account Name" value={bankForm.accountName} onChange={(e) => setBankForm((f) => ({ ...f, accountName: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
                <input required placeholder="Account Number" value={bankForm.accountNumber} onChange={(e) => setBankForm((f) => ({ ...f, accountNumber: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
              </div>
              <textarea rows={2} placeholder="Transfer instructions" value={bankForm.instructions} onChange={(e) => setBankForm((f) => ({ ...f, instructions: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
              <div className="grid grid-cols-3 gap-2">
                <input placeholder="Billing Support Email" value={bankForm.supportEmail} onChange={(e) => setBankForm((f) => ({ ...f, supportEmail: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
                <input placeholder="Support Phone" value={bankForm.supportPhone} onChange={(e) => setBankForm((f) => ({ ...f, supportPhone: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
                <input type="number" min="0" max="30" placeholder="Grace Days" value={bankForm.defaultGraceDays} onChange={(e) => setBankForm((f) => ({ ...f, defaultGraceDays: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
              </div>
              <button type="submit" className="w-full rounded-xl bg-sky-600 text-white py-2.5 font-semibold">
                Save GNV Billing Configuration
              </button>
            </form>

            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
              <h3 className="text-sm font-bold flex items-center gap-2">
                <ShieldAlert className="w-4 h-4 text-emerald-400" />
                GNV Administrative Audit Logs
              </h3>
              <div className="space-y-2 max-h-[420px] overflow-y-auto pr-1">
                {auditLogs.map((a) => (
                  <div key={String(a.id)} className="rounded-xl bg-[var(--bg-elevated)] p-3 space-y-1">
                    <div className="flex justify-between font-semibold">
                      <span className="text-sky-400">{String(a.action)}</span>
                      <span className="text-[var(--text-secondary)]">{String(a.created_at).slice(0, 19)}</span>
                    </div>
                    <div className="text-[11px] text-[var(--text-secondary)]">
                      Actor: {String(a.actor_name)} • Entity: {String(a.entity_type)} ({String(a.entity_id)})
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>
    </PortalShell>
  );
}
