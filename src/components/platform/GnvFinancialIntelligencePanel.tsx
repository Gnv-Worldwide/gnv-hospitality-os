'use client';

import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  Award,
  CheckCircle2,
  CreditCard,
  Download,
  FileSpreadsheet,
  FileText,
  RefreshCw,
  Scale,
  TrendingUp,
} from 'lucide-react';
import { formatMoney } from '@/lib/utils/format';

interface GnvFinancialIntelligencePanelProps {
  canManageBilling?: boolean;
  canManageSubscriptions?: boolean;
  canReconcile?: boolean;
  onNotify?: (msg: string, isError?: boolean) => void;
}

export function GnvFinancialIntelligencePanel({
  canManageBilling = false,
  canManageSubscriptions = false,
  canReconcile = false,
  onNotify,
}: GnvFinancialIntelligencePanelProps) {
  const [subTab, setSubTab] = useState<'overview' | 'invoices' | 'licences' | 'ledger_refunds' | 'reconciliation'>('overview');
  const [filters, setFilters] = useState({
    currency: 'ALL',
    granularity: 'monthly' as 'daily' | 'weekly' | 'monthly' | 'quarterly' | 'annual',
    fromDate: '',
    toDate: '',
    provider: 'ALL',
  });

  const [finance, setFinance] = useState<Record<string, unknown> | null>(null);
  const [invoices, setInvoices] = useState<Array<Record<string, unknown>>>([]);
  const [licences, setLicences] = useState<Array<Record<string, unknown>>>([]);
  const [invSearch, setInvSearch] = useState('');
  const [invStatus, setInvStatus] = useState('all');
  const [licSearch, setLicSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  // Forms
  const [refundForm, setRefundForm] = useState({
    paymentId: '',
    refundAmount: '',
    reason: '',
    revokeLicence: true,
    executionMode: 'gateway' as 'gateway' | 'manual_adjustment',
  });
  const [invoiceForm, setInvoiceForm] = useState({ businessId: '', planCodeOrId: 'professional', billingAction: 'custom', customPrice: '' });
  const [reconNotes, setReconNotes] = useState<Record<string, string>>({});
  const [licenceReason, setLicenceReason] = useState<Record<string, string>>({});

  const notify = (msg: string, isErr = false) => {
    if (onNotify) onNotify(msg, isErr);
  };

  const loadFinance = useCallback(async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams({
        currency: filters.currency,
        granularity: filters.granularity,
        provider: filters.provider,
        ...(filters.fromDate ? { fromDate: filters.fromDate } : {}),
        ...(filters.toDate ? { toDate: filters.toDate } : {}),
      });
      const [finRes, invRes, licRes] = await Promise.all([
        fetch(`/api/super-admin/finance?${qs.toString()}`, { cache: 'no-store' }),
        fetch(`/api/super-admin/invoices?status=${encodeURIComponent(invStatus)}&q=${encodeURIComponent(invSearch)}`, { cache: 'no-store' }),
        fetch(`/api/super-admin/licences?q=${encodeURIComponent(licSearch)}`, { cache: 'no-store' }),
      ]);
      if (finRes.ok) setFinance(await finRes.json());
      if (invRes.ok) {
        const ij = await invRes.json();
        setInvoices(ij.invoices || []);
      }
      if (licRes.ok) {
        const lj = await licRes.json();
        setLicences(lj.licences || []);
      }
    } finally {
      setLoading(false);
    }
  }, [filters, invSearch, invStatus, licSearch]);

  useEffect(() => {
    loadFinance();
  }, [loadFinance]);

  const exportUrl = (format: 'csv' | 'xlsx' | 'pdf') => {
    const qs = new URLSearchParams({
      format,
      currency: filters.currency,
      granularity: filters.granularity,
      provider: filters.provider,
      ...(filters.fromDate ? { fromDate: filters.fromDate } : {}),
      ...(filters.toDate ? { toDate: filters.toDate } : {}),
    });
    return `/api/super-admin/finance?${qs.toString()}`;
  };

  const postFinanceAction = async (payload: Record<string, unknown>, successMsg: string) => {
    setBusy(true);
    try {
      const res = await fetch('/api/super-admin/finance', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (!res.ok) {
        notify(json.error || 'Financial operation failed.', true);
        return false;
      }
      notify(successMsg);
      await loadFinance();
      return true;
    } finally {
      setBusy(false);
    }
  };

  const handleLicenceAction = async (licenceId: string, action: 'validate' | 'revoke' | 'reissue_hash') => {
    setBusy(true);
    try {
      const res = await fetch('/api/super-admin/licences', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          licenceId,
          action,
          reason: licenceReason[licenceId] || '',
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        notify(json.error || 'Licence operation failed.', true);
        return;
      }
      notify(
        action === 'validate'
          ? json.valid
            ? 'Licence signature verified cleanly.'
            : `Licence check: ${json.reason || 'Inactive'}`
          : `Licence ${action} completed.`
      );
      await loadFinance();
    } finally {
      setBusy(false);
    }
  };

  const handleCreateInvoice = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await fetch('/api/super-admin/invoices', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'create_invoice',
          businessId: invoiceForm.businessId,
          planCodeOrId: invoiceForm.planCodeOrId,
          billingAction: invoiceForm.billingAction,
          customPrice: invoiceForm.customPrice ? Number(invoiceForm.customPrice) : undefined,
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        notify(json.error || 'Could not create invoice.', true);
        return;
      }
      setInvoiceForm((f) => ({ ...f, customPrice: '' }));
      notify(`Invoice ${json.invoice?.invoiceNumber || ''} generated.`);
      await loadFinance();
    } finally {
      setBusy(false);
    }
  };

  const handleVoidInvoice = async (invoiceId: string) => {
    const reason = prompt('Enter reason for voiding this unpaid invoice (min 5 chars):');
    if (!reason) return;
    setBusy(true);
    try {
      const res = await fetch('/api/super-admin/invoices', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'void_invoice', invoiceId, reason }),
      });
      const json = await res.json();
      if (!res.ok) {
        notify(json.error || 'Could not void invoice.', true);
        return;
      }
      notify('Invoice voided and audited.');
      await loadFinance();
    } finally {
      setBusy(false);
    }
  };

  const currencies = ((finance?.currencies || []) as Array<Record<string, unknown>>);
  const subMetrics = ((finance?.subscriptionMetrics || {}) as Record<string, number>);
  const seg = ((finance?.segmentation || {}) as Record<string, Array<Record<string, unknown>>>);
  const timeSeries = ((finance?.timeSeries || []) as Array<Record<string, unknown>>);
  const ledgerEntries = ((finance?.ledgerEntries || []) as Array<Record<string, unknown>>);
  const refundRequests = ((finance?.refundRequests || []) as Array<Record<string, unknown>>);
  const reconRecords = ((finance?.reconciliationRecords || []) as Array<Record<string, unknown>>);

  return (
    <div className="space-y-5 text-xs">
      {/* Header & Controls */}
      <div className="rounded-2xl border border-emerald-500/30 bg-[var(--bg-surface)] p-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-base font-bold flex items-center gap-2">
            <TrendingUp className="w-4 h-4 text-emerald-400" /> GNV Worldwide SaaS Financial Intelligence
          </h3>
          <p className="text-[11px] text-[var(--text-secondary)]">
            Reports strictly GNV Worldwide subscription revenue by currency. Hotel/restaurant customer proceeds remain completely isolated.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={loadFinance}
            className="rounded-xl border border-[var(--border-subtle)] px-3 py-1.5 inline-flex items-center gap-1"
          >
            <RefreshCw className="w-3.5 h-3.5" /> Refresh
          </button>
          <a href={exportUrl('csv')} className="rounded-xl border border-[var(--border-subtle)] px-3 py-1.5 inline-flex items-center gap-1">
            <Download className="w-3.5 h-3.5" /> CSV
          </a>
          <a href={exportUrl('xlsx')} className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 text-emerald-300 px-3 py-1.5 inline-flex items-center gap-1">
            <FileSpreadsheet className="w-3.5 h-3.5" /> Excel (.xlsx)
          </a>
          <a href={exportUrl('pdf')} className="rounded-xl border border-sky-500/40 bg-sky-500/10 text-sky-300 px-3 py-1.5 inline-flex items-center gap-1">
            <FileText className="w-3.5 h-3.5" /> PDF Summary
          </a>
        </div>
      </div>

      {/* Filters + Sub-tabs */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-1.5">
          {[
            ['overview', 'Revenue & Segmentation'],
            ['invoices', `Invoices (${invoices.length})`],
            ['licences', `Licences (${licences.length})`],
            ['ledger_refunds', `Ledger & Refunds (${refundRequests.length})`],
            ['reconciliation', `Reconciliation (${reconRecords.filter((r) => r.status === 'open').length} open)`],
          ].map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setSubTab(id as typeof subTab)}
              className={`rounded-xl px-3 py-1.5 font-semibold border ${
                subTab === id
                  ? 'border-sky-500/60 bg-sky-500/15 text-sky-200'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap gap-2">
          <select
            value={filters.currency}
            onChange={(e) => setFilters((f) => ({ ...f, currency: e.target.value }))}
            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5"
          >
            <option value="ALL">All Currencies (Separated)</option>
            <option value="NGN">NGN</option>
            <option value="USD">USD</option>
            <option value="GBP">GBP</option>
            <option value="EUR">EUR</option>
          </select>
          <select
            value={filters.granularity}
            onChange={(e) => setFilters((f) => ({ ...f, granularity: e.target.value as typeof filters.granularity }))}
            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5"
          >
            <option value="daily">Daily Revenue</option>
            <option value="weekly">Weekly Revenue</option>
            <option value="monthly">Monthly Revenue</option>
            <option value="quarterly">Quarterly Revenue</option>
            <option value="annual">Annual Revenue</option>
          </select>
          <select
            value={filters.provider}
            onChange={(e) => setFilters((f) => ({ ...f, provider: e.target.value }))}
            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5"
          >
            <option value="ALL">All Payment Providers</option>
            <option value="paystack">Paystack</option>
            <option value="bank_transfer">Bank Transfer</option>
            <option value="manual_comp">Manual / Comp</option>
          </select>
        </div>
      </div>

      {loading && !finance ? (
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 text-center text-[var(--text-secondary)]">
          Loading GNV financial ledger &amp; currency intelligence...
        </div>
      ) : (
        <>
          {subTab === 'overview' && (
            <div className="space-y-4">
              {/* Explicit Per-Currency Financial Cards */}
              {currencies.map((c) => {
                const curr = String(c.currency || 'NGN');
                return (
                  <div key={curr} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3">
                    <div className="flex items-center justify-between">
                      <span className="font-bold text-sm text-sky-300">Currency Ledger: {curr} (UTC)</span>
                      <span className="text-[11px] text-[var(--text-secondary)]">Verified Settled Payments Only</span>
                    </div>
                    <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-5 gap-2.5">
                      {[
                        ['Total Collected', Number(c.totalRevenueCollected || 0)],
                        ['Collected This Month', Number(c.revenueThisMonth || 0)],
                        ['Collected This Year', Number(c.revenueThisYear || 0)],
                        ['Annual Recurring (ARR)', Number(c.arr || 0)],
                        ['Monthly Recurring (MRR)', Number(c.mrr || 0)],
                        ['Refunds Recorded', Number(c.refundsTotal || 0)],
                        ['Net Collected', Number(c.netCollectedRevenue || 0)],
                        ['Outstanding Invoices', Number(c.outstandingInvoicesAmount || 0)],
                        ['Overdue Invoices', Number(c.overdueInvoicesAmount || 0)],
                      ].map(([label, val]) => (
                        <div key={String(label)} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3">
                          <div className="text-[10px] text-[var(--text-secondary)]">{String(label)}</div>
                          <div className="text-sm font-bold tabular-nums mt-0.5">{formatMoney(Number(val), curr)}</div>
                        </div>
                      ))}
                    </div>
                  </div>
                );
              })}

              {/* Subscription & Attempt Health Counts */}
              <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-2.5">
                {[
                  ['Active Paying', subMetrics.activePayingBusinesses || 0],
                  ['Trial Businesses', subMetrics.trialBusinesses || 0],
                  ['Expired Subs', subMetrics.expiredSubscriptions || 0],
                  ['Renewals Due (30d)', subMetrics.renewalsDue30d || 0],
                  ['Cancelled', subMetrics.cancelledSubscriptions || 0],
                  ['Open Invoices', subMetrics.outstandingInvoicesCount || 0],
                  ['Successful Pays', subMetrics.successfulPaymentAttempts || 0],
                  ['Failed / Rejected', subMetrics.failedPaymentAttempts || 0],
                ].map(([label, val]) => (
                  <div key={String(label)} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                    <div className="text-[10px] text-[var(--text-secondary)]">{String(label)}</div>
                    <div className="text-lg font-extrabold tabular-nums">{Number(val)}</div>
                  </div>
                ))}
              </div>

              {/* Segmentation & Time Series */}
              <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
                {[
                  ['By Subscription Plan', seg.byPlan || []],
                  ['By Business Category', seg.byCategory || []],
                  ['By Payment Method & Action', [...(seg.byPaymentMethod || []), ...(seg.byNewVsRenewal || [])]],
                ].map(([title, rows]) => (
                  <div key={String(title)} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2">
                    <h4 className="font-bold text-sm">{String(title)}</h4>
                    {(rows as Array<Record<string, unknown>>).length === 0 ? (
                      <div className="text-[var(--text-secondary)]">No settled revenue in selected window.</div>
                    ) : (
                      <div className="space-y-1.5">
                        {(rows as Array<Record<string, unknown>>).map((r, idx) => (
                          <div key={`${String(r.label)}-${idx}`} className="flex justify-between rounded-lg bg-[var(--bg-app)] px-2.5 py-1.5">
                            <span>
                              {String(r.label)} ({Number(r.count || 0)})
                            </span>
                            <strong className="tabular-nums">{formatMoney(Number(r.amount || 0), String(r.currency || 'NGN'))}</strong>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>

              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2">
                <h4 className="font-bold text-sm">Revenue Time Series ({filters.granularity})</h4>
                {timeSeries.length === 0 ? (
                  <div className="text-[var(--text-secondary)]">No collected settlements for this period.</div>
                ) : (
                  <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-6 gap-2">
                    {timeSeries.map((b) => (
                      <div key={`${String(b.bucket)}-${String(b.currency)}`} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] p-2.5">
                        <div className="text-[10px] text-[var(--text-secondary)]">{String(b.bucket)}</div>
                        <div className="font-bold tabular-nums">{formatMoney(Number(b.amount || 0), String(b.currency || 'NGN'))}</div>
                        <div className="text-[10px] text-emerald-400">{Number(b.count || 0)} payments</div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {subTab === 'invoices' && (
            <div className="space-y-4">
              {(canManageBilling || canManageSubscriptions) && (
                <form onSubmit={handleCreateInvoice} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 grid grid-cols-1 sm:grid-cols-5 gap-2">
                  <input
                    required
                    value={invoiceForm.businessId}
                    onChange={(e) => setInvoiceForm((f) => ({ ...f, businessId: e.target.value }))}
                    placeholder="Business ID (biz_...)"
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                  />
                  <select
                    value={invoiceForm.planCodeOrId}
                    onChange={(e) => setInvoiceForm((f) => ({ ...f, planCodeOrId: e.target.value }))}
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                  >
                    <option value="essential">Essential</option>
                    <option value="professional">Professional</option>
                    <option value="enterprise">Enterprise</option>
                    <option value="custom_enterprise">Custom Enterprise</option>
                  </select>
                  <select
                    value={invoiceForm.billingAction}
                    onChange={(e) => setInvoiceForm((f) => ({ ...f, billingAction: e.target.value }))}
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                  >
                    <option value="custom">Custom Invoice</option>
                    <option value="renewal">Renewal Invoice</option>
                    <option value="upgrade">Upgrade Invoice</option>
                    <option value="initial">Initial Subscription</option>
                  </select>
                  <input
                    type="number"
                    min="0"
                    value={invoiceForm.customPrice}
                    onChange={(e) => setInvoiceForm((f) => ({ ...f, customPrice: e.target.value }))}
                    placeholder="Override total (optional)"
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                  />
                  <button type="submit" disabled={busy} className="rounded-xl bg-sky-600 text-white px-4 py-2 font-semibold">
                    Generate Invoice
                  </button>
                </form>
              )}

              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3">
                <div className="flex flex-wrap gap-2">
                  <input
                    value={invSearch}
                    onChange={(e) => setInvSearch(e.target.value)}
                    placeholder="Filter invoice # or business..."
                    className="flex-1 min-w-[200px] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                  />
                  <select
                    value={invStatus}
                    onChange={(e) => setInvStatus(e.target.value)}
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                  >
                    <option value="all">All Statuses</option>
                    <option value="unpaid">Unpaid</option>
                    <option value="pending_verification">Pending Verification</option>
                    <option value="paid">Paid</option>
                    <option value="refunded">Refunded</option>
                    <option value="cancelled">Cancelled</option>
                  </select>
                </div>

                <div className="space-y-2 max-h-[480px] overflow-y-auto">
                  {invoices.map((inv) => (
                    <div key={String(inv.id)} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3 flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <div className="font-mono font-bold text-sky-300">
                          {String(inv.invoice_number)} — {String(inv.business_name)}
                        </div>
                        <div className="text-[11px] text-[var(--text-secondary)]">
                          {String(inv.plan_name)} ({String(inv.billing_action)}) • Due: {new Date(String(inv.due_date)).toLocaleDateString()}
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        <strong className="tabular-nums">{formatMoney(Number(inv.total_amount || 0), String(inv.currency || 'NGN'))}</strong>
                        <span className="rounded-full border border-[var(--border-subtle)] px-2 py-0.5 text-[10px] uppercase font-bold">
                          {String(inv.status)}
                        </span>
                        {(canManageBilling || canManageSubscriptions) && String(inv.status) === 'unpaid' && (
                          <button
                            type="button"
                            onClick={() => handleVoidInvoice(String(inv.id))}
                            className="rounded-lg border border-rose-500/40 bg-rose-500/10 text-rose-300 px-2 py-1 text-[10px]"
                          >
                            Void
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {subTab === 'licences' && (
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="font-bold text-sm flex items-center gap-2">
                  <Award className="w-4 h-4 text-amber-400" /> GNV Software Licences Registry ({licences.length})
                </h4>
                <input
                  value={licSearch}
                  onChange={(e) => setLicSearch(e.target.value)}
                  placeholder="Search licence # or business..."
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-1.5"
                />
              </div>
              <div className="space-y-2 max-h-[520px] overflow-y-auto">
                {licences.map((lic) => {
                  const id = String(lic.id);
                  return (
                    <div key={id} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3 space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <div className="font-mono font-bold text-amber-300">
                            {String(lic.licence_number)} — {String(lic.business_name)}
                          </div>
                          <div className="text-[11px] text-[var(--text-secondary)]">
                            {String(lic.plan_name)} • Staff Limit: {Number(lic.authorized_staff || 0)} • Branches:{' '}
                            {Number(lic.authorized_branches || 0)} • Status: <strong>{String(lic.status).toUpperCase()}</strong>
                          </div>
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => handleLicenceAction(id, 'validate')}
                            className="rounded-lg border border-sky-500/40 bg-sky-500/10 text-sky-300 px-2.5 py-1 font-semibold"
                          >
                            Validate Signature
                          </button>
                          {canManageSubscriptions && (
                            <>
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => handleLicenceAction(id, 'reissue_hash')}
                                className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 text-emerald-300 px-2.5 py-1 font-semibold"
                              >
                                Reissue Hash
                              </button>
                              {String(lic.status) !== 'cancelled' && (
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() => handleLicenceAction(id, 'revoke')}
                                  className="rounded-lg border border-rose-500/40 bg-rose-500/10 text-rose-300 px-2.5 py-1 font-semibold"
                                >
                                  Revoke Licence
                                </button>
                              )}
                            </>
                          )}
                        </div>
                      </div>
                      {canManageSubscriptions && (
                        <input
                          value={licenceReason[id] || ''}
                          onChange={(e) => setLicenceReason((r) => ({ ...r, [id]: e.target.value }))}
                          placeholder="Audit reason for licence hash rotation or revocation (min 5 chars)..."
                          className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11px]"
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {subTab === 'ledger_refunds' && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
              <div className="lg:col-span-5 space-y-4">
                {(canReconcile || canManageBilling) && (
                  <form
                    onSubmit={async (e) => {
                      e.preventDefault();
                      const ok = await postFinanceAction(
                        {
                          action: 'request_refund',
                          paymentId: refundForm.paymentId,
                          refundAmount: refundForm.refundAmount ? Number(refundForm.refundAmount) : undefined,
                          reason: refundForm.reason,
                          revokeLicence: refundForm.revokeLicence,
                          executionMode: refundForm.executionMode,
                        },
                        refundForm.executionMode === 'manual_adjustment'
                          ? 'Manual Accounting Adjustment refund request submitted for dual approval.'
                          : 'Paystack Gateway refund request submitted for dual approval.'
                      );
                      if (ok)
                        setRefundForm({
                          paymentId: '',
                          refundAmount: '',
                          reason: '',
                          revokeLicence: true,
                          executionMode: 'gateway',
                        });
                    }}
                    className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2.5"
                  >
                    <h4 className="font-bold text-sm flex items-center gap-2">
                      <CreditCard className="w-4 h-4 text-rose-400" /> Initiate Subscription Refund Request
                    </h4>
                    <input
                      required
                      value={refundForm.paymentId}
                      onChange={(e) => setRefundForm((f) => ({ ...f, paymentId: e.target.value }))}
                      placeholder="Subscription Payment ID..."
                      className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                    />
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      value={refundForm.refundAmount}
                      onChange={(e) => setRefundForm((f) => ({ ...f, refundAmount: e.target.value }))}
                      placeholder="Refund amount (leave blank for full refund)"
                      className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                    />
                    <input
                      required
                      value={refundForm.reason}
                      onChange={(e) => setRefundForm((f) => ({ ...f, reason: e.target.value }))}
                      placeholder="Refund reason (min 5 chars)..."
                      className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                    />
                    <select
                      value={refundForm.executionMode}
                      onChange={(e) =>
                        setRefundForm((f) => ({ ...f, executionMode: e.target.value as 'gateway' | 'manual_adjustment' }))
                      }
                      className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                    >
                      <option value="gateway">Paystack Refund API (Gateway Execution)</option>
                      <option value="manual_adjustment">Manual Accounting Adjustment (Off-Gateway Ledger Only)</option>
                    </select>
                    <label className="inline-flex items-center gap-2 text-[11px]">
                      <input
                        type="checkbox"
                        checked={refundForm.revokeLicence}
                        onChange={(e) => setRefundForm((f) => ({ ...f, revokeLicence: e.target.checked }))}
                      />
                      <span>Revoke licence &amp; cancel subscription on full refund</span>
                    </label>
                    <button type="submit" disabled={busy} className="w-full rounded-xl bg-rose-600 text-white py-2 font-semibold">
                      Submit Refund Request
                    </button>
                  </form>
                )}

                <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2.5">
                  <h4 className="font-bold text-sm">Refund Requests Queue ({refundRequests.length})</h4>
                  {refundRequests.length === 0 ? (
                    <div className="text-[var(--text-secondary)]">No refund requests recorded.</div>
                  ) : (
                    <div className="space-y-2 max-h-80 overflow-y-auto">
                      {refundRequests.map((rr) => (
                        <div key={String(rr.id)} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3 space-y-1.5">
                          <div className="flex justify-between font-semibold">
                            <span className="font-mono text-rose-300">{String(rr.refund_ref)}</span>
                            <span>{formatMoney(Number(rr.refund_amount || 0), String(rr.currency || 'NGN'))}</span>
                          </div>
                          <div className="text-[11px] text-[var(--text-secondary)]">
                            {String(rr.business_name)} • {String(rr.reason)} • Mode:{' '}
                            <strong>
                              {String(rr.executionMode || '') === 'manual_accounting_adjustment'
                                ? 'Manual Accounting Adjustment'
                                : 'Paystack Refund API'}
                            </strong>{' '}
                            • Status: <strong>{String(rr.lifecycleLabel || rr.status)}</strong>
                          </div>
                          {canManageBilling && String(rr.status) === 'pending_review' && (
                            <div className="flex flex-wrap gap-2 pt-1">
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() =>
                                  postFinanceAction(
                                    { action: 'decide_refund', requestId: String(rr.id), decision: 'approve' },
                                    String(rr.executionMode || '') === 'manual_accounting_adjustment'
                                      ? 'Manual Accounting Adjustment approved and recorded.'
                                      : 'Refund approved and submitted to Paystack.'
                                  )
                                }
                                className="rounded-lg bg-emerald-600 text-white px-2.5 py-1 text-[10px] font-semibold"
                              >
                                {String(rr.executionMode || '') === 'manual_accounting_adjustment'
                                  ? 'Approve Manual Accounting Adjustment'
                                  : 'Approve & Execute via Paystack'}
                              </button>
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() =>
                                  postFinanceAction(
                                    {
                                      action: 'decide_refund',
                                      requestId: String(rr.id),
                                      decision: 'approve',
                                      executionMode: 'manual_adjustment',
                                    },
                                    'Manual Accounting Adjustment recorded cleanly (off-gateway).'
                                  )
                                }
                                className="rounded-lg border border-amber-500/40 text-amber-300 px-2.5 py-1 text-[10px] font-semibold"
                              >
                                Record Manual Adjustment Only
                              </button>
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() =>
                                  postFinanceAction(
                                    { action: 'decide_refund', requestId: String(rr.id), decision: 'reject', reason: 'Rejected by Billing Admin' },
                                    'Refund request rejected.'
                                  )
                                }
                                className="rounded-lg border border-rose-500/40 text-rose-300 px-2.5 py-1 text-[10px] font-semibold"
                              >
                                Reject
                              </button>
                            </div>
                          )}
                          {(canManageBilling || canReconcile) && String(rr.status) === 'processing' && (
                            <div className="flex gap-2 pt-1">
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() =>
                                  postFinanceAction(
                                    { action: 'reconcile_refund', requestId: String(rr.id) },
                                    'Paystack refund status checked & reconciled.'
                                  )
                                }
                                className="rounded-lg bg-sky-600 text-white px-2.5 py-1 text-[10px] font-semibold"
                              >
                                Reconcile Paystack Refund Status
                              </button>
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              <div className="lg:col-span-7 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2.5">
                <h4 className="font-bold text-sm">Immutable GNV Subscription Ledger ({ledgerEntries.length})</h4>
                <div className="space-y-1.5 max-h-[540px] overflow-y-auto">
                  {ledgerEntries.map((row) => (
                    <div key={String(row.id)} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] p-2.5 flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <div className="font-mono font-bold text-sky-300">
                          {String(row.invoice_ref)} • {String(row.business_name)}
                        </div>
                        <div className="text-[10px] text-[var(--text-secondary)]">
                          Type: {String(row.entry_type || 'charge').toUpperCase()} • Provider: {String(row.provider || '—')} •
                          Reconciliation: <strong>{String(row.reconciliation_status || 'unreconciled')}</strong>
                        </div>
                      </div>
                      <div className="text-right">
                        <div className={`font-bold tabular-nums ${Number(row.amount || 0) < 0 ? 'text-rose-300' : 'text-emerald-300'}`}>
                          {formatMoney(Number(row.amount || 0), String(row.currency || 'NGN'))}
                        </div>
                        <div className="text-[10px] text-[var(--text-secondary)]">{new Date(String(row.created_at)).toLocaleString()}</div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {subTab === 'reconciliation' && (
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="font-bold text-sm flex items-center gap-2">
                  <Scale className="w-4 h-4 text-sky-400" /> Payment &amp; Webhook Reconciliation Engine
                </h4>
                {(canReconcile || canManageBilling) && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => postFinanceAction({ action: 'run_reconciliation' }, 'Reconciliation sweep completed.')}
                    className="rounded-xl bg-sky-600 text-white px-4 py-1.5 font-semibold"
                  >
                    Run Reconciliation Sweep
                  </button>
                )}
              </div>

              {reconRecords.length === 0 ? (
                <div className="text-[var(--text-secondary)] py-3 flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 text-emerald-400" /> No open reconciliation discrepancies detected.
                </div>
              ) : (
                <div className="space-y-2 max-h-[500px] overflow-y-auto">
                  {reconRecords.map((rec) => {
                    const id = String(rec.id);
                    return (
                      <div key={id} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3 space-y-2">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div>
                            <div className="font-mono font-bold text-amber-300">
                              {String(rec.reconciliation_ref)} — {String(rec.discrepancy_type).toUpperCase()}
                            </div>
                            <div className="text-[11px] text-[var(--text-secondary)]">
                              {String(rec.business_name || 'Platform')} • Provider: {String(rec.provider)} • Ref: {String(rec.provider_ref)} •
                              Expected {formatMoney(Number(rec.expected_amount || 0), String(rec.currency || 'NGN'))} vs Confirmed{' '}
                              {formatMoney(Number(rec.confirmed_amount || 0), String(rec.currency || 'NGN'))}
                            </div>
                          </div>
                          <span className="rounded-full border border-[var(--border-subtle)] px-2 py-0.5 text-[10px] uppercase font-bold">
                            {String(rec.status)}
                          </span>
                        </div>

                        {String(rec.status) === 'open' && (canReconcile || canManageBilling) && (
                          <div className="flex flex-wrap gap-2">
                            <input
                              value={reconNotes[id] || ''}
                              onChange={(e) => setReconNotes((n) => ({ ...n, [id]: e.target.value }))}
                              placeholder="Mandatory reconciliation reason (min 5 chars)..."
                              className="flex-1 min-w-[200px] rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11px]"
                            />
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() =>
                                postFinanceAction(
                                  { action: 'resolve_discrepancy', reconciliationId: id, decision: 'resolved', notes: reconNotes[id] || '' },
                                  'Reconciliation discrepancy resolved cleanly.'
                                )
                              }
                              className="rounded-lg bg-emerald-600 text-white px-3 py-1.5 text-[11px] font-semibold"
                            >
                              Mark Resolved
                            </button>
                          </div>
                        )}
                        {Boolean(rec.resolution_notes) && (
                          <div className="text-[11px] text-[var(--text-secondary)] flex items-center gap-1">
                            <AlertCircle className="w-3.5 h-3.5 text-sky-400" /> {String(rec.resolution_notes)}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
