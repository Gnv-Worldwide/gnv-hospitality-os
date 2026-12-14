'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { Download, Settings } from 'lucide-react';
import { formatMoney } from '@/lib/utils/format';

export function ReportsPanel({
  currency,
  branches,
  departments,
}: {
  currency: string;
  branches: Array<{ id: string; name: string }>;
  departments: Array<{ id: string; name: string }>;
}) {
  const [filters, setFilters] = useState({ branchId: '', departmentId: '', dateFrom: '', dateTo: '' });
  const [reports, setReports] = useState<{
    closingReports: Array<Record<string, unknown>>;
    inventoryReport: Array<Record<string, unknown>>;
    stockVarianceReport: Array<Record<string, unknown>>;
  }>({ closingReports: [], inventoryReport: [], stockVarianceReport: [] });

  const loadReports = useCallback(async () => {
    try {
      const qs = new URLSearchParams();
      if (filters.branchId) qs.set('branchId', filters.branchId);
      if (filters.departmentId) qs.set('departmentId', filters.departmentId);
      if (filters.dateFrom) qs.set('dateFrom', filters.dateFrom);
      if (filters.dateTo) qs.set('dateTo', filters.dateTo);
      const res = await fetch(`/api/manager/reports?${qs.toString()}`);
      if (res.ok) setReports(await res.json());
    } catch {
      // ignore transient network error
    }
  }, [filters]);

  useEffect(() => {
    loadReports();
  }, [loadReports]);

  const exportUrl = (type: string, format: 'pdf' | 'excel') => {
    const qs = new URLSearchParams({ type, format });
    if (filters.branchId) qs.set('branchId', filters.branchId);
    return `/api/manager/reports/export?${qs.toString()}`;
  };

  return (
    <div className="space-y-5">
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 flex flex-wrap items-end justify-between gap-3 text-xs">
        <div className="flex flex-wrap gap-2">
          <select
            value={filters.branchId}
            onChange={(e) => setFilters((f) => ({ ...f, branchId: e.target.value }))}
            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
          >
            <option value="">All Branches</option>
            {branches.map((b) => (
              <option key={b.id} value={b.id}>{b.name}</option>
            ))}
          </select>
          <select
            value={filters.departmentId}
            onChange={(e) => setFilters((f) => ({ ...f, departmentId: e.target.value }))}
            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
          >
            <option value="">All Departments</option>
            {departments.map((d) => (
              <option key={d.id} value={d.id}>{d.name}</option>
            ))}
          </select>
          <input
            type="date"
            value={filters.dateFrom}
            onChange={(e) => setFilters((f) => ({ ...f, dateFrom: e.target.value }))}
            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
          />
          <input
            type="date"
            value={filters.dateTo}
            onChange={(e) => setFilters((f) => ({ ...f, dateTo: e.target.value }))}
            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
          />
        </div>

        <div className="flex flex-wrap gap-2">
          {[
            ['daily_closing', 'Daily Reports'],
            ['pnl', 'P&L'],
            ['inventory', 'Inventory'],
            ['bookings', 'Bookings'],
          ].map(([type, label]) => (
            <div key={type} className="inline-flex rounded-xl border border-[var(--border-subtle)] overflow-hidden">
              <a
                href={exportUrl(type, 'pdf')}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 hover:bg-[var(--bg-elevated)] font-medium"
              >
                <Download className="w-3 h-3 text-rose-400" /> {label} PDF
              </a>
              <a
                href={exportUrl(type, 'excel')}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 border-l border-[var(--border-subtle)] hover:bg-[var(--bg-elevated)] font-medium"
              >
                Excel
              </a>
            </div>
          ))}
        </div>
      </div>

      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 overflow-x-auto">
        <h3 className="text-sm font-semibold mb-3">Department Shift Closing Reports (Management Copy)</h3>
        <table className="w-full text-xs text-left">
          <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
            <tr>
              <th className="py-2 pr-3">Report Ref</th>
              <th className="py-2 pr-3">Branch / Dept</th>
              <th className="py-2 pr-3">Date & Time</th>
              <th className="py-2 pr-3">Closed By</th>
              <th className="py-2 pr-3">Status</th>
              <th className="py-2 pr-3">Net Sales</th>
              <th className="py-2">Cash Variance</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--border-subtle)]">
            {reports.closingReports.map((r) => (
              <tr key={String(r.id)}>
                <td className="py-2 pr-3 font-mono font-bold text-sky-400">{String(r.report_ref)}</td>
                <td className="py-2 pr-3">{String(r.branch_name)} / <strong>{String(r.department_name)}</strong></td>
                <td className="py-2 pr-3">{String(r.business_date)} • {new Date(String(r.closed_at)).toLocaleTimeString()}</td>
                <td className="py-2 pr-3">{String(r.closed_by_name)}</td>
                <td className="py-2 pr-3">
                  <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${r.close_type === 'automatically_closed' ? 'bg-amber-500/15 text-amber-400' : 'bg-emerald-500/15 text-emerald-400'}`}>
                    {r.close_type === 'automatically_closed' ? 'AUTOMATICALLY CLOSED' : 'STAFF CLOSED'}
                  </span>
                </td>
                <td className="py-2 pr-3 tabular-nums font-bold">{formatMoney(Number(r.net_sales), currency)}</td>
                <td className={`py-2 tabular-nums ${Number(r.cash_variance) !== 0 ? 'text-rose-400 font-bold' : ''}`}>
                  {formatMoney(Number(r.cash_variance), currency)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function SettingsPanel({ onSaved }: { onSaved: () => void }) {
  const [form, setForm] = useState({
    name: '',
    currency: 'NGN',
    taxRate: '7.5',
    serviceChargeRate: '5.0',
    defaultClosingTime: '00:00',
    timezone: 'Africa/Lagos',
    operatingHours: '',
    description: '',
    taxId: '',
    receiptPrefix: 'RCP',
    receiptFooter: '',
    supportsDelivery: true,
    deliveryFee: '1500',
    paystackPublicKey: '',
    paystackSecretKey: '',
    paystackEnabled: false,
    flutterwavePublicKey: '',
    flutterwaveSecretKey: '',
    flutterwaveEnabled: false,
  });
  const [msg, setMsg] = useState('');

  useEffect(() => {
    fetch('/api/manager/settings')
      .then((r) => r.json())
      .then((json) => {
        if (!json.business) return;
        const ps = (json.paymentProviders || []).find((p: { provider: string }) => p.provider === 'paystack');
        const fw = (json.paymentProviders || []).find((p: { provider: string }) => p.provider === 'flutterwave');
        setForm((f) => ({
          ...f,
          name: json.business.name || '',
          currency: json.business.currency || 'NGN',
          taxRate: String(json.business.tax_rate ?? 7.5),
          serviceChargeRate: String(json.business.service_charge_rate ?? 5.0),
          defaultClosingTime: json.business.default_closing_time || '00:00',
          timezone: json.business.timezone || 'Africa/Lagos',
          operatingHours: json.business.operating_hours || '',
          description: json.business.description || '',
          taxId: json.business.tax_id || '',
          receiptPrefix: json.business.receipt_prefix || 'RCP',
          receiptFooter: json.business.receipt_footer || '',
          supportsDelivery: Number(json.business.supports_delivery ?? 1) === 1,
          deliveryFee: String(json.business.delivery_fee ?? 1500),
          paystackPublicKey: ps?.public_key || '',
          paystackEnabled: Boolean(ps?.is_enabled),
          flutterwavePublicKey: fw?.public_key || '',
          flutterwaveEnabled: Boolean(fw?.is_enabled),
        }));
      })
      .catch(() => undefined);
  }, []);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    await fetch('/api/manager/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: form.name,
        currency: form.currency,
        taxRate: Number(form.taxRate),
        serviceChargeRate: Number(form.serviceChargeRate),
        defaultClosingTime: form.defaultClosingTime,
        timezone: form.timezone,
        operatingHours: form.operatingHours,
        description: form.description,
        taxId: form.taxId,
        receiptPrefix: form.receiptPrefix,
        receiptFooter: form.receiptFooter,
        supportsDelivery: form.supportsDelivery,
        deliveryFee: Number(form.deliveryFee || 0),
      }),
    });
    if (form.paystackPublicKey || form.paystackSecretKey) {
      await fetch('/api/manager/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paymentProvider: {
            provider: 'paystack',
            publicKey: form.paystackPublicKey,
            secretKey: form.paystackSecretKey || undefined,
            isEnabled: form.paystackEnabled,
          },
        }),
      });
    }
    if (form.flutterwavePublicKey || form.flutterwaveSecretKey) {
      await fetch('/api/manager/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paymentProvider: {
            provider: 'flutterwave',
            publicKey: form.flutterwavePublicKey,
            secretKey: form.flutterwaveSecretKey || undefined,
            isEnabled: form.flutterwaveEnabled,
          },
        }),
      });
    }
    setMsg('Business settings & payment gateways saved.');
    onSaved();
  };

  return (
    <form onSubmit={handleSave} className="max-w-3xl rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 space-y-5 text-xs">
      <div className="flex items-center justify-between">
        <h3 className="text-base font-bold flex items-center gap-2">
          <Settings className="w-4 h-4 text-sky-400" /> Business Configuration & Payment Gateways
        </h3>
        {msg && <span className="text-emerald-400 font-semibold">{msg}</span>}
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label className="block text-[var(--text-secondary)] mb-1">Business Name</label>
          <input value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
        </div>
        <div>
          <label className="block text-[var(--text-secondary)] mb-1">Currency</label>
          <input value={form.currency} onChange={(e) => setForm((f) => ({ ...f, currency: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
        </div>
        <div>
          <label className="block text-[var(--text-secondary)] mb-1">VAT / Tax Rate (%)</label>
          <input type="number" step="0.1" value={form.taxRate} onChange={(e) => setForm((f) => ({ ...f, taxRate: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
        </div>
        <div>
          <label className="block text-[var(--text-secondary)] mb-1">Service Charge (%)</label>
          <input type="number" step="0.1" value={form.serviceChargeRate} onChange={(e) => setForm((f) => ({ ...f, serviceChargeRate: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
        </div>
        <div>
          <label className="block text-[var(--text-secondary)] mb-1">Auto Shift Close Time (e.g. 00:00 or 05:00)</label>
          <input type="time" value={form.defaultClosingTime} onChange={(e) => setForm((f) => ({ ...f, defaultClosingTime: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
        </div>
        <div>
          <label className="block text-[var(--text-secondary)] mb-1">Property Timezone (IANA)</label>
          <input value={form.timezone} onChange={(e) => setForm((f) => ({ ...f, timezone: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
        </div>
        <div>
          <label className="block text-[var(--text-secondary)] mb-1">Tax ID / TIN (for Receipts)</label>
          <input value={form.taxId} onChange={(e) => setForm((f) => ({ ...f, taxId: e.target.value }))} placeholder="e.g. TIN-12345678-0001" className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
        </div>
        <div>
          <label className="block text-[var(--text-secondary)] mb-1">Receipt Number Prefix</label>
          <input value={form.receiptPrefix} onChange={(e) => setForm((f) => ({ ...f, receiptPrefix: e.target.value }))} placeholder="RCP" className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
        </div>
        <div className="sm:col-span-2">
          <label className="block text-[var(--text-secondary)] mb-1">Receipt Footer Message</label>
          <input value={form.receiptFooter} onChange={(e) => setForm((f) => ({ ...f, receiptFooter: e.target.value }))} placeholder="Thank you for choosing us!" className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
        </div>
        <div className="flex items-center gap-3 pt-2">
          <label className="flex items-center gap-2 cursor-pointer font-medium">
            <input
              type="checkbox"
              checked={form.supportsDelivery}
              onChange={(e) => setForm((f) => ({ ...f, supportsDelivery: e.target.checked }))}
            />
            <span>Enable Online Delivery Checkout</span>
          </label>
        </div>
        <div>
          <label className="block text-[var(--text-secondary)] mb-1">Standard Delivery Fee ({form.currency})</label>
          <input
            type="number"
            step="50"
            value={form.deliveryFee}
            onChange={(e) => setForm((f) => ({ ...f, deliveryFee: e.target.value }))}
            className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
          />
        </div>
      </div>

      <div className="border-t border-[var(--border-subtle)] pt-4 space-y-3">
        <h4 className="font-semibold text-sm">Nigerian Payment Gateways (Paystack & Flutterwave)</h4>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div className="rounded-xl bg-[var(--bg-elevated)] p-3.5 space-y-2">
            <label className="flex items-center justify-between font-semibold">
              <span>Paystack Integration</span>
              <input type="checkbox" checked={form.paystackEnabled} onChange={(e) => setForm((f) => ({ ...f, paystackEnabled: e.target.checked }))} />
            </label>
            <input placeholder="Paystack Public Key" value={form.paystackPublicKey} onChange={(e) => setForm((f) => ({ ...f, paystackPublicKey: e.target.value }))} className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5" />
            <input type="password" placeholder="Paystack Secret Key (leave blank to keep)" value={form.paystackSecretKey} onChange={(e) => setForm((f) => ({ ...f, paystackSecretKey: e.target.value }))} className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5" />
          </div>
          <div className="rounded-xl bg-[var(--bg-elevated)] p-3.5 space-y-2">
            <label className="flex items-center justify-between font-semibold">
              <span>Flutterwave Integration</span>
              <input type="checkbox" checked={form.flutterwaveEnabled} onChange={(e) => setForm((f) => ({ ...f, flutterwaveEnabled: e.target.checked }))} />
            </label>
            <input placeholder="Flutterwave Public Key" value={form.flutterwavePublicKey} onChange={(e) => setForm((f) => ({ ...f, flutterwavePublicKey: e.target.value }))} className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5" />
            <input type="password" placeholder="Flutterwave Secret Key (leave blank to keep)" value={form.flutterwaveSecretKey} onChange={(e) => setForm((f) => ({ ...f, flutterwaveSecretKey: e.target.value }))} className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5" />
          </div>
        </div>
      </div>

      <button type="submit" className="rounded-xl bg-sky-600 hover:bg-sky-500 text-white px-5 py-2.5 font-semibold">
        Save All Settings
      </button>
    </form>
  );
}
