'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { Download, Settings, ShieldCheck } from 'lucide-react';
import { formatMoney } from '@/lib/utils/format';
import {
  DEFAULT_GUEST_REGISTRATION_CONFIG_CLIENT,
  ExpiredDocumentPolicy,
  GuestFieldRequirement,
  GuestIdRequirementMode,
  GuestRegistrationConfig,
} from '@/lib/domain/guest-registration-types';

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

  const exportUrl = (type: string, format: 'pdf' | 'excel' | 'csv') => {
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
            ['expenses', 'Expenses'],
            ['wastage', 'Wastage & Loss'],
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
              <a
                href={exportUrl(type, 'csv')}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 border-l border-[var(--border-subtle)] hover:bg-[var(--bg-elevated)] font-medium"
              >
                CSV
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
    brandPrimaryColor: '#0284c7',
    brandAccentColor: '#10b981',
    coverUrl: '',
    customDomain: '',
    showPoweredByFooter: true,
    instagramUrl: '',
    whatsappNumber: '',
    menuPublishTime: '06:00',
    allowAlcohol: true,
    menuMode: 'shared',
    inventoryDeductionStage: 'preparing',
  });
  const [guestRegConfig, setGuestRegConfig] = useState<GuestRegistrationConfig>(
    DEFAULT_GUEST_REGISTRATION_CONFIG_CLIENT
  );
  const [msg, setMsg] = useState('');

  useEffect(() => {
    fetch('/api/manager/settings')
      .then((r) => r.json())
      .then((json) => {
        if (!json.business) return;
        const ps = (json.paymentProviders || []).find((p: { provider: string }) => p.provider === 'paystack');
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
          brandPrimaryColor: json.business.brand_primary_color || '#0284c7',
          brandAccentColor: json.business.brand_accent_color || '#10b981',
          coverUrl: json.business.cover_url || '',
          customDomain: json.business.custom_domain || '',
          showPoweredByFooter: Number(json.business.show_powered_by_footer ?? 1) === 1,
          instagramUrl: json.socialLinks?.instagram || '',
          whatsappNumber: json.socialLinks?.whatsapp || '',
          menuPublishTime: json.business.menu_publish_time || '06:00',
          allowAlcohol: Number(json.business.allow_alcohol ?? 1) === 1,
          menuMode: json.business.menu_mode || 'shared',
          inventoryDeductionStage: json.business.inventory_deduction_stage || 'preparing',
        }));
        if (json.business.guestRegistrationConfig) {
          setGuestRegConfig(json.business.guestRegistrationConfig);
        }
      })
      .catch(() => undefined);
  }, []);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg('');
    const res1 = await fetch('/api/manager/settings', {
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
        brandPrimaryColor: form.brandPrimaryColor,
        brandAccentColor: form.brandAccentColor,
        coverUrl: form.coverUrl,
        customDomain: form.customDomain || null,
        showPoweredByFooter: form.showPoweredByFooter,
        socialLinks: {
          instagram: form.instagramUrl || undefined,
          whatsapp: form.whatsappNumber || undefined,
        },
        menuPublishTime: form.menuPublishTime,
        allowAlcohol: form.allowAlcohol,
        menuMode: form.menuMode,
        inventoryDeductionStage: form.inventoryDeductionStage,
        guestRegistrationConfig: guestRegConfig,
      }),
    });
    const j1 = await res1.json().catch(() => ({}));
    if (!res1.ok) {
      setMsg(`Error: ${j1.error || 'Failed to save business settings.'}`);
      return;
    }
    if (form.paystackPublicKey || form.paystackSecretKey) {
      const inferredMode =
        form.paystackPublicKey.trim().startsWith('pk_live_') ||
        form.paystackSecretKey.trim().startsWith('sk_live_')
          ? 'live'
          : 'test';
      const res2 = await fetch('/api/manager/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paymentProvider: {
            provider: 'paystack',
            mode: inferredMode,
            publicKey: form.paystackPublicKey,
            secretKey: form.paystackSecretKey || undefined,
            isEnabled: form.paystackEnabled,
          },
        }),
      });
      const j2 = await res2.json().catch(() => ({}));
      if (!res2.ok) {
        setMsg(`Error: ${j2.error || 'Paystack gateway validation failed.'}`);
        return;
      }
    }
    setMsg('Business settings & payment gateway saved.');
    onSaved();
  };

  return (
    <form onSubmit={handleSave} className="max-w-3xl rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 space-y-5 text-xs">
      <div className="flex items-center justify-between">
        <h3 className="text-base font-bold flex items-center gap-2">
          <Settings className="w-4 h-4 text-sky-400" /> Business Configuration & Payment Gateways
        </h3>
        {msg && (
          <span className={`font-semibold ${msg.startsWith('Error:') ? 'text-rose-400' : 'text-emerald-400'}`}>
            {msg}
          </span>
        )}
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
        <h4 className="font-semibold text-sm">Smart Menu Automation & Inventory Deduction Policy</h4>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="block text-[var(--text-secondary)] mb-1">Daily Menu Auto-Publish Time</label>
            <input
              type="time"
              value={form.menuPublishTime}
              onChange={(e) => setForm((f) => ({ ...f, menuPublishTime: e.target.value }))}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
          </div>
          <div>
            <label className="block text-[var(--text-secondary)] mb-1">Menu Operating Mode</label>
            <select
              value={form.menuMode}
              onChange={(e) => setForm((f) => ({ ...f, menuMode: e.target.value }))}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            >
              <option value="shared">Shared Menu Across Active Branches</option>
              <option value="scheduled">Smart 7-Day Scheduled Menu (Per Branch)</option>
              <option value="branch_specific">Branch-Specific Catalogue Only</option>
              <option value="always_open">Always Available (Unscheduled Per Branch)</option>
            </select>
          </div>
          <div>
            <label className="block text-[var(--text-secondary)] mb-1">Ingredient / Stock Deduction Trigger</label>
            <select
              value={form.inventoryDeductionStage}
              onChange={(e) => setForm((f) => ({ ...f, inventoryDeductionStage: e.target.value }))}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            >
              <option value="received">When Order is Placed (Received)</option>
              <option value="accepted">When Kitchen/Bar Accepts Order</option>
              <option value="preparing">When Preparation Starts (Recommended)</option>
              <option value="completed">When Order is Completed / Served</option>
            </select>
          </div>
          <div className="flex items-center pt-4">
            <label className="flex items-center gap-2 cursor-pointer font-medium">
              <input
                type="checkbox"
                checked={form.allowAlcohol}
                onChange={(e) => setForm((f) => ({ ...f, allowAlcohol: e.target.checked }))}
              />
              <span>Permit Alcoholic Beverages on Customer Menu</span>
            </label>
          </div>
        </div>
      </div>

      <div className="border-t border-[var(--border-subtle)] pt-4 space-y-3">
        <h4 className="font-semibold text-sm">White-Label Customer Storefront & Custom QR Domain</h4>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="block text-[var(--text-secondary)] mb-1">Brand Primary Color</label>
            <div className="flex items-center gap-2">
              <input type="color" value={form.brandPrimaryColor} onChange={(e) => setForm((f) => ({ ...f, brandPrimaryColor: e.target.value }))} className="h-9 w-12 rounded border border-[var(--border-subtle)] bg-[var(--bg-app)]" />
              <input value={form.brandPrimaryColor} onChange={(e) => setForm((f) => ({ ...f, brandPrimaryColor: e.target.value }))} className="flex-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 font-mono" />
            </div>
          </div>
          <div>
            <label className="block text-[var(--text-secondary)] mb-1">Brand Accent Color</label>
            <div className="flex items-center gap-2">
              <input type="color" value={form.brandAccentColor} onChange={(e) => setForm((f) => ({ ...f, brandAccentColor: e.target.value }))} className="h-9 w-12 rounded border border-[var(--border-subtle)] bg-[var(--bg-app)]" />
              <input value={form.brandAccentColor} onChange={(e) => setForm((f) => ({ ...f, brandAccentColor: e.target.value }))} className="flex-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 font-mono" />
            </div>
          </div>
          <div>
            <label className="block text-[var(--text-secondary)] mb-1">Custom White-Label Domain (optional)</label>
            <input value={form.customDomain} onChange={(e) => setForm((f) => ({ ...f, customDomain: e.target.value }))} placeholder="menu.yourhotel.com" className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
          </div>
          <div>
            <label className="block text-[var(--text-secondary)] mb-1">Hero Cover Image URL</label>
            <input value={form.coverUrl} onChange={(e) => setForm((f) => ({ ...f, coverUrl: e.target.value }))} placeholder="/images/cover-hotel.svg" className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
          </div>
          <div>
            <label className="block text-[var(--text-secondary)] mb-1">Instagram Handle / URL</label>
            <input value={form.instagramUrl} onChange={(e) => setForm((f) => ({ ...f, instagramUrl: e.target.value }))} placeholder="@yourvenue" className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
          </div>
          <div>
            <label className="block text-[var(--text-secondary)] mb-1">WhatsApp Order / Concierge Number</label>
            <input value={form.whatsappNumber} onChange={(e) => setForm((f) => ({ ...f, whatsappNumber: e.target.value }))} placeholder="+234800..." className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
          </div>
          <div className="sm:col-span-2">
            <label className="flex items-center gap-2 cursor-pointer font-medium">
              <input
                type="checkbox"
                checked={form.showPoweredByFooter}
                onChange={(e) => setForm((f) => ({ ...f, showPoweredByFooter: e.target.checked }))}
              />
              <span>Show discreet &quot;Powered by HOSPITALITY OS&quot; attribution in customer footer</span>
            </label>
          </div>
        </div>
      </div>

      <div className="border-t border-[var(--border-subtle)] pt-4 space-y-3">
        <h4 className="font-semibold text-sm flex items-center gap-2">
          <ShieldCheck className="w-4 h-4 text-emerald-400" />
          Hotel Guest Registration, ID Verification & Privacy Policy
        </h4>
        <p className="text-[11px] text-[var(--text-secondary)]">
          Full Name and Phone Number are always required for hotel room reservations. Configure optional guest fields, ID requirements, and automatic document retention below (does not apply to restaurant food/drink orders).
        </p>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div>
            <label className="block text-[var(--text-secondary)] mb-1">Guest Identification Requirement</label>
            <select
              value={guestRegConfig.idRequirementMode}
              onChange={(e) =>
                setGuestRegConfig((c) => ({ ...c, idRequirementMode: e.target.value as GuestIdRequirementMode }))
              }
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            >
              <option value="optional_at_booking">Optional at Booking (Recommended)</option>
              <option value="required_at_checkin">Required at Physical Check-In Only</option>
              <option value="required_at_booking">Required at Online Booking</option>
              <option value="hidden">Disabled / Do Not Collect</option>
            </select>
          </div>
          <div>
            <label className="block text-[var(--text-secondary)] mb-1">Expired ID Document Policy</label>
            <select
              value={guestRegConfig.expiredDocumentPolicy || 'warn'}
              onChange={(e) =>
                setGuestRegConfig((c) => ({ ...c, expiredDocumentPolicy: e.target.value as ExpiredDocumentPolicy }))
              }
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            >
              <option value="warn">Warn Only (Allow &amp; Flag Staff)</option>
              <option value="block_checkin">Allow Booking, Block Check-In</option>
              <option value="block_booking">Block Booking &amp; Check-In</option>
            </select>
          </div>
          <div>
            <label className="block text-[var(--text-secondary)] mb-1">ID Document Auto-Purge Retention (Days)</label>
            <input
              type="number"
              min={7}
              max={3650}
              value={guestRegConfig.idRetentionDays}
              onChange={(e) =>
                setGuestRegConfig((c) => ({ ...c, idRetentionDays: Number(e.target.value || 90) }))
              }
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
          </div>
        </div>

        <label className="flex items-center gap-2 cursor-pointer font-medium">
          <input
            type="checkbox"
            checked={guestRegConfig.collectIdDocumentImage}
            onChange={(e) => setGuestRegConfig((c) => ({ ...c, collectIdDocumentImage: e.target.checked }))}
          />
          <span>Allow uploading encrypted ID document scan/photo (requires explicit guest consent)</span>
        </label>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          {(
            [
              ['email', 'Email Address'],
              ['address', 'Residential Address'],
              ['city', 'City'],
              ['stateRegion', 'State / Region'],
              ['country', 'Country'],
              ['nationality', 'Nationality'],
              ['dateOfBirth', 'Date of Birth'],
              ['gender', 'Gender'],
            ] as Array<[keyof GuestRegistrationConfig['fields'], string]>
          ).map(([fieldKey, label]) => (
            <div key={fieldKey}>
              <label className="block text-[11px] text-[var(--text-secondary)] mb-1">{label}</label>
              <select
                value={guestRegConfig.fields[fieldKey]}
                onChange={(e) =>
                  setGuestRegConfig((c) => ({
                    ...c,
                    fields: { ...c.fields, [fieldKey]: e.target.value as GuestFieldRequirement },
                  }))
                }
                className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-1.5 text-[11px]"
              >
                <option value="optional">Optional</option>
                <option value="required">Required</option>
                <option value="hidden">Hidden</option>
              </select>
            </div>
          ))}
        </div>

        <div>
          <label className="block text-[var(--text-secondary)] mb-1">Guest Privacy Consent Notice</label>
          <textarea
            rows={2}
            value={guestRegConfig.privacyNoticeText}
            onChange={(e) => setGuestRegConfig((c) => ({ ...c, privacyNoticeText: e.target.value }))}
            className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
          />
        </div>
      </div>

      <div className="border-t border-[var(--border-subtle)] pt-4 space-y-3">
        <h4 className="font-semibold text-sm">Nigerian Payment Gateway (Paystack)</h4>
        <div className="max-w-md">
          <div className="rounded-xl bg-[var(--bg-elevated)] p-3.5 space-y-2">
            <label className="flex items-center justify-between font-semibold">
              <span>Paystack Integration</span>
              <input type="checkbox" checked={form.paystackEnabled} onChange={(e) => setForm((f) => ({ ...f, paystackEnabled: e.target.checked }))} />
            </label>
            <input placeholder="Paystack Public Key" value={form.paystackPublicKey} onChange={(e) => setForm((f) => ({ ...f, paystackPublicKey: e.target.value }))} className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5" />
            <input type="password" placeholder="Paystack Secret Key (leave blank to keep)" value={form.paystackSecretKey} onChange={(e) => setForm((f) => ({ ...f, paystackSecretKey: e.target.value }))} className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5" />
          </div>
        </div>
      </div>

      <button type="submit" className="rounded-xl bg-sky-600 hover:bg-sky-500 text-white px-5 py-2.5 font-semibold">
        Save All Settings
      </button>
    </form>
  );
}
