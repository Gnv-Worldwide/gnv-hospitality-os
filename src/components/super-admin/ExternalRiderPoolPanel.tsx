'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { Bike, Building2, Plus, RefreshCw, ShieldCheck } from 'lucide-react';
import { formatMoney } from '@/lib/utils/format';

export function ExternalRiderPoolPanel() {
  const [data, setData] = useState<{
    providers: Array<Record<string, unknown>>;
    sharedRiders: Array<Record<string, unknown>>;
    stats: Record<string, unknown>;
  } | null>(null);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [providerForm, setProviderForm] = useState({
    name: '',
    code: '',
    serviceAreas: 'Lagos, Abuja, Enugu',
    baseFee: '1200',
    perKmFee: '150',
    platformCommissionPct: '10',
  });
  const [riderForm, setRiderForm] = useState({
    externalProviderId: '',
    fullName: '',
    phone: '',
    email: '',
    password: '',
    vehicleType: 'motorcycle',
    vehiclePlate: '',
    serviceCities: 'Lagos, Enugu',
    maxActiveDeliveries: '2',
  });

  const loadPool = useCallback(async () => {
    const res = await fetch('/api/super-admin/delivery', { cache: 'no-store' });
    if (res.ok) {
      const json = await res.json();
      setData(json);
    }
  }, []);

  useEffect(() => {
    loadPool();
  }, [loadPool]);

  if (!data) {
    return <div className="p-6 text-xs text-[var(--text-secondary)]">Loading External Delivery Pool &amp; Courier Partners...</div>;
  }

  return (
    <div className="space-y-6 text-xs">
      <div className="rounded-2xl border border-amber-500/30 bg-amber-500/5 p-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-bold text-amber-300">GNV Shared External Delivery Rider Pool</h2>
          <p className="text-[11px] text-[var(--text-secondary)]">
            Manage optional shared courier networks &amp; independent pool riders that businesses can call when their own riders are busy. Merchant sales stay 100% separate from GNV subscription revenue.
          </p>
        </div>
        <button type="button" onClick={loadPool} className="inline-flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] px-3 py-2">
          <RefreshCw className="w-3.5 h-3.5" /> Refresh
        </button>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
          <div className="text-[11px] text-[var(--text-secondary)]">Platform Deliveries</div>
          <div className="text-xl font-bold tabular-nums mt-1">{String(data.stats.total_platform_deliveries || 0)}</div>
        </div>
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
          <div className="text-[11px] text-[var(--text-secondary)]">Active In-Transit</div>
          <div className="text-xl font-bold tabular-nums mt-1 text-sky-400">{String(data.stats.active_deliveries || 0)}</div>
        </div>
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
          <div className="text-[11px] text-[var(--text-secondary)]">External Pool Riders</div>
          <div className="text-xl font-bold tabular-nums mt-1 text-emerald-400">{data.sharedRiders.length}</div>
        </div>
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
          <div className="text-[11px] text-[var(--text-secondary)]">Merchant Delivery Volume (Non-GNV)</div>
          <div className="text-xl font-bold tabular-nums mt-1">{formatMoney(Number(data.stats.aggregate_business_delivery_fees || 0), 'NGN')}</div>
        </div>
      </div>

      {(msg || err) && (
        <div className={`rounded-xl px-4 py-2.5 ${err ? 'bg-rose-500/15 text-rose-300 border border-rose-500/40' : 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/40'}`}>
          {err || msg}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            setErr('');
            const res = await fetch('/api/super-admin/delivery', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                kind: 'provider',
                name: providerForm.name,
                code: providerForm.code,
                serviceAreas: providerForm.serviceAreas.split(',').map((s) => s.trim()).filter(Boolean),
                baseFee: Number(providerForm.baseFee || 1000),
                perKmFee: Number(providerForm.perKmFee || 150),
                platformCommissionPct: Number(providerForm.platformCommissionPct || 10),
              }),
            });
            const json = await res.json();
            if (!res.ok) { setErr(json.error || 'Failed to add provider'); return; }
            setMsg(`External provider "${providerForm.name}" created.`);
            setProviderForm((p) => ({ ...p, name: '', code: '' }));
            loadPool();
          }}
          className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3"
        >
          <h3 className="font-bold text-sm flex items-center gap-2"><Building2 className="w-4 h-4 text-sky-400" /> Add Courier / Dispatch Provider</h3>
          <div className="grid grid-cols-2 gap-2">
            <input required placeholder="Provider Name *" value={providerForm.name} onChange={(e) => setProviderForm((p) => ({ ...p, name: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
            <input required placeholder="Code (e.g. GIGL) *" value={providerForm.code} onChange={(e) => setProviderForm((p) => ({ ...p, code: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
          </div>
          <input placeholder="Service Cities (comma separated)" value={providerForm.serviceAreas} onChange={(e) => setProviderForm((p) => ({ ...p, serviceAreas: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
          <div className="grid grid-cols-3 gap-2">
            <input type="number" placeholder="Base Fee" value={providerForm.baseFee} onChange={(e) => setProviderForm((p) => ({ ...p, baseFee: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2" />
            <input type="number" placeholder="Per Km Fee" value={providerForm.perKmFee} onChange={(e) => setProviderForm((p) => ({ ...p, perKmFee: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2" />
            <input type="number" placeholder="Comm %" value={providerForm.platformCommissionPct} onChange={(e) => setProviderForm((p) => ({ ...p, platformCommissionPct: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2" />
          </div>
          <button type="submit" className="w-full rounded-xl bg-sky-600 hover:bg-sky-500 text-white py-2.5 font-bold">
            <Plus className="w-3.5 h-3.5 inline mr-1" /> Save Courier Provider
          </button>
        </form>

        <form
          onSubmit={async (e) => {
            e.preventDefault();
            setErr('');
            const res = await fetch('/api/super-admin/delivery', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                kind: 'rider',
                externalProviderId: riderForm.externalProviderId || null,
                fullName: riderForm.fullName,
                phone: riderForm.phone,
                email: riderForm.email,
                password: riderForm.password,
                vehicleType: riderForm.vehicleType,
                vehiclePlate: riderForm.vehiclePlate,
                serviceCities: riderForm.serviceCities.split(',').map((s) => s.trim()).filter(Boolean),
                maxActiveDeliveries: Number(riderForm.maxActiveDeliveries || 2),
              }),
            });
            const json = await res.json();
            if (!res.ok) { setErr(json.error || 'Failed to register shared rider'); return; }
            setMsg(`Shared pool rider ${riderForm.fullName} registered & approved.`);
            setRiderForm((r) => ({ ...r, fullName: '', phone: '', email: '', password: '', vehiclePlate: '' }));
            loadPool();
          }}
          className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3"
        >
          <h3 className="font-bold text-sm flex items-center gap-2"><Bike className="w-4 h-4 text-emerald-400" /> Register External Pool Rider</h3>
          <div className="grid grid-cols-2 gap-2">
            <input required placeholder="Rider Name *" value={riderForm.fullName} onChange={(e) => setRiderForm((r) => ({ ...r, fullName: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
            <input required placeholder="Phone *" value={riderForm.phone} onChange={(e) => setRiderForm((r) => ({ ...r, phone: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
            <input required type="email" placeholder="Login Email *" value={riderForm.email} onChange={(e) => setRiderForm((r) => ({ ...r, email: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
            <input required type="password" minLength={8} placeholder="Password (8+ chars) *" value={riderForm.password} onChange={(e) => setRiderForm((r) => ({ ...r, password: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
          </div>
          <div className="grid grid-cols-3 gap-2">
            <select value={riderForm.externalProviderId} onChange={(e) => setRiderForm((r) => ({ ...r, externalProviderId: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2">
              <option value="">Independent Pool</option>
              {data.providers.map((p) => <option key={String(p.id)} value={String(p.id)}>{String(p.name)}</option>)}
            </select>
            <select value={riderForm.vehicleType} onChange={(e) => setRiderForm((r) => ({ ...r, vehicleType: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2">
              <option value="motorcycle">Motorcycle</option>
              <option value="bicycle">Bicycle</option>
              <option value="car">Car</option>
              <option value="van">Van</option>
            </select>
            <input placeholder="Plate #" value={riderForm.vehiclePlate} onChange={(e) => setRiderForm((r) => ({ ...r, vehiclePlate: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2" />
          </div>
          <button type="submit" className="w-full rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white py-2.5 font-bold">
            Approve &amp; Add Shared Rider
          </button>
        </form>
      </div>

      {/* Shared Pool Riders Directory */}
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3">
        <h3 className="font-bold text-sm flex items-center gap-2"><ShieldCheck className="w-4 h-4 text-sky-400" /> Shared External Riders ({data.sharedRiders.length})</h3>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
          {data.sharedRiders.map((r) => (
            <div key={String(r.id)} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-3 flex items-center justify-between gap-2">
              <div>
                <div className="font-bold">{String(r.full_name)} <span className="font-mono text-[10px] text-sky-400">({String(r.rider_ref)})</span></div>
                <div className="text-[11px] text-[var(--text-secondary)]">
                  {String(r.provider_name || 'GNV Shared Pool')} • {String(r.vehicle_type)} • Trips: {String(r.completed_deliveries)}
                </div>
              </div>
              <div className="flex items-center gap-2">
                <span className="uppercase text-[10px] font-bold text-emerald-400">{String(r.availability_status)}</span>
                <button
                  type="button"
                  onClick={async () => {
                    await fetch('/api/super-admin/delivery', {
                      method: 'PATCH',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({
                        kind: 'rider',
                        riderId: r.id,
                        accountStatus: r.account_status === 'active' ? 'suspended' : 'active',
                      }),
                    });
                    loadPool();
                  }}
                  className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-[11px]"
                >
                  {r.account_status === 'active' ? 'Suspend' : 'Activate'}
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
