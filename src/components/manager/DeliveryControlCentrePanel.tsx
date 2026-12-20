'use client';

import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Bike,
  CheckCircle2,
  ClipboardCheck,
  Clock,
  Download,
  MapPin,
  Plus,
  RefreshCw,
  Settings,
  ShieldAlert,
  Truck,
  UserPlus,
} from 'lucide-react';
import { formatMoney } from '@/lib/utils/format';

interface DeliveryOverviewData {
  settings: Record<string, unknown>;
  branches: Array<{ id: string; name: string }>;
  zones: Array<Record<string, unknown>>;
  riders: {
    ownRiders: Array<Record<string, unknown>>;
    externalPoolRiders: Array<Record<string, unknown>>;
  };
  deliveries: Array<Record<string, unknown>>;
  issues: Array<Record<string, unknown>>;
  escalatedDeptOrders: Array<Record<string, unknown>>;
  pendingDeptOrders: Array<Record<string, unknown>>;
  cashLedger: Array<Record<string, unknown>>;
  kpis: {
    activeDeliveriesCount: number;
    completedCount: number;
    awaitingRiderCount: number;
    escalatedAlertsCount: number;
    openIssuesCount: number;
    pendingCashRemittance: number;
    onlineOwnRidersCount: number;
    onlineExternalPoolCount: number;
  };
}

export function DeliveryControlCentrePanel({
  currency = 'NGN',
  departments = [],
  onUpdated,
}: {
  currency?: string;
  departments?: Array<{ id: string; name: string; default_prep_minutes?: number; response_sla_minutes?: number }>;
  onUpdated?: () => void;
}) {
  const [data, setData] = useState<DeliveryOverviewData | null>(null);
  const [subTab, setSubTab] = useState<'dispatch' | 'riders' | 'zones' | 'cash' | 'settings'>('dispatch');
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [assignModal, setAssignModal] = useState<{ deliveryId: string; deliveryRef: string } | null>(null);
  const [selectedRiderId, setSelectedRiderId] = useState('');
  const [assignModeChoice, setAssignModeChoice] = useState<'hybrid' | 'auto_inhouse' | 'external_pool'>('hybrid');
  const [remitModal, setRemitModal] = useState<{ deliveryId: string; deliveryRef: string; remaining: number } | null>(null);
  const [remitAmount, setRemitAmount] = useState('');
  const [payoutAmount, setPayoutAmount] = useState('0');
  const [newRider, setNewRider] = useState({
    fullName: '',
    phone: '',
    email: '',
    password: '',
    branchId: '',
    vehicleType: 'motorcycle',
    vehiclePlate: '',
    maxActiveDeliveries: '2',
  });
  const [newZone, setNewZone] = useState({
    branchId: '',
    name: '',
    description: '',
    deliveryFee: '1500',
    perKmFee: '150',
    minOrderAmount: '0',
    freeDeliveryThreshold: '0',
    busySurcharge: '0',
    maxDistanceKm: '20',
    estimatedDeliveryMinutes: '40',
  });
  const [policyForm, setPolicyForm] = useState({
    supportsDelivery: true,
    deliveryFee: '1500',
    deliveryAssignmentMode: 'hybrid',
    allowGroupedDeliveries: false,
    deliveryFeeBearer: 'customer',
    freeDeliveryThreshold: '0',
    minDeliveryOrderAmount: '0',
    maxDeliveryDistanceKm: '25',
    allowCashOnDelivery: true,
    allowRiderDecline: true,
  });

  const loadData = useCallback(async () => {
    const res = await fetch('/api/manager/delivery/overview', { cache: 'no-store' });
    if (res.ok) {
      const json = (await res.json()) as DeliveryOverviewData;
      setData(json);
      if (json.settings) {
        setPolicyForm({
          supportsDelivery: Number(json.settings.supports_delivery ?? 1) === 1,
          deliveryFee: String(json.settings.delivery_fee ?? 0),
          deliveryAssignmentMode: String(json.settings.delivery_assignment_mode || 'hybrid'),
          allowGroupedDeliveries: Number(json.settings.allow_grouped_deliveries ?? 0) === 1,
          deliveryFeeBearer: String(json.settings.delivery_fee_bearer || 'customer'),
          freeDeliveryThreshold: String(json.settings.free_delivery_threshold ?? 0),
          minDeliveryOrderAmount: String(json.settings.min_delivery_order_amount ?? 0),
          maxDeliveryDistanceKm: String(json.settings.max_delivery_distance_km ?? 25),
          allowCashOnDelivery: Number(json.settings.allow_cash_on_delivery ?? 1) === 1,
          allowRiderDecline: Number(json.settings.allow_rider_decline ?? 1) === 1,
        });
      }
      if (json.branches?.length > 0) {
        setNewRider((r) => (r.branchId ? r : { ...r, branchId: json.branches[0].id }));
        setNewZone((z) => (z.branchId ? z : { ...z, branchId: json.branches[0].id }));
      }
    }
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  if (!data) {
    return <div className="p-6 text-xs text-[var(--text-secondary)]">Loading Delivery &amp; Rider Control Centre...</div>;
  }

  const allAssignableRiders: Array<Record<string, unknown> & { poolLabel: string }> = [
    ...data.riders.ownRiders.map((r) => ({ ...r, poolLabel: 'Own Staff' })),
    ...data.riders.externalPoolRiders.map((r) => ({ ...r, poolLabel: 'External Pool' })),
  ];

  const handleAssignSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!assignModal) return;
    setErr('');
    const res = await fetch('/api/manager/delivery/assign', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deliveryId: assignModal.deliveryId,
        riderId: selectedRiderId || null,
        mode: selectedRiderId ? 'manual' : assignModeChoice,
      }),
    });
    const json = await res.json();
    if (!res.ok) {
      setErr(json.error || 'Assignment failed');
      return;
    }
    if (json.assigned) {
      setMsg(`Assigned ${json.riderName} (${json.riderType}) to ${assignModal.deliveryRef}.`);
    } else {
      setErr(json.reason || 'No online rider matched.');
    }
    setAssignModal(null);
    loadData();
    onUpdated?.();
  };

  const exportCsv = () => {
    const rows = [
      ['DeliveryRef', 'OrderRef', 'Status', 'Rider', 'Type', 'Zone', 'Fee', 'CashExpected', 'CashCollected', 'CashRemitted', 'ReconStatus'],
      ...data.deliveries.map((d) => [
        String(d.delivery_ref || ''),
        String(d.order_ref || ''),
        String(d.status || ''),
        String(d.rider_name || 'Unassigned'),
        String(d.rider_type || ''),
        String(d.zone_name || ''),
        String(d.delivery_fee || 0),
        String(d.cash_expected || 0),
        String(d.cash_collected || 0),
        String(d.cash_remitted || 0),
        String(d.cash_reconciliation_status || ''),
      ]),
    ];
    const csv = rows.map((r) => r.map((c) => `"${c.replace(/"/g, '""')}"`).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `deliveries-report-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-5 text-xs">
      {/* KPI Cards */}
      <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-3">
        {[
          ['Active Deliveries', data.kpis.activeDeliveriesCount, `${data.kpis.awaitingRiderCount} waiting rider`, 'text-sky-400'],
          ['Completed Deliveries', data.kpis.completedCount, 'Fulfilled orders', 'text-emerald-400'],
          ['Online Own Riders', data.kpis.onlineOwnRidersCount, `${data.riders.ownRiders.length} total own`, 'text-emerald-400'],
          ['Shared Pool Available', data.kpis.onlineExternalPoolCount, 'GNV External Network', 'text-sky-400'],
          ['SLA Escalations', data.kpis.escalatedAlertsCount, 'Unaccepted dept orders', data.kpis.escalatedAlertsCount > 0 ? 'text-rose-400' : 'text-emerald-400'],
          ['Pending COD Cash', formatMoney(data.kpis.pendingCashRemittance, currency), `${data.kpis.openIssuesCount} open issue(s)`, 'text-amber-400'],
        ].map(([label, val, sub, cls]) => (
          <div key={String(label)} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5">
            <div className="text-[11px] text-[var(--text-secondary)]">{label}</div>
            <div className={`text-lg font-bold tabular-nums mt-0.5 ${cls}`}>{String(val)}</div>
            <div className="text-[10px] text-[var(--text-secondary)]">{sub}</div>
          </div>
        ))}
      </div>

      {/* SLA Escalation Banner (Never auto-cancels slow departments!) */}
      {data.escalatedDeptOrders.length > 0 && (
        <div className="rounded-2xl border border-rose-500/40 bg-rose-500/10 p-4 space-y-2">
          <div className="font-bold text-rose-300 flex items-center gap-2">
            <ShieldAlert className="w-4 h-4" /> Urgent: {data.escalatedDeptOrders.length} Department Order(s) Exceeded Confirmation SLA
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
            {data.escalatedDeptOrders.map((e) => (
              <div key={String(e.id)} className="rounded-xl bg-[var(--bg-surface)]/80 px-3 py-2 flex items-center justify-between gap-2">
                <div>
                  <span className="font-mono font-bold text-sky-400">{String(e.order_ref)}</span> •{' '}
                  <strong>{String(e.department_name)}</strong> ({String(e.customer_name || 'Guest')})
                </div>
                <span className="text-[10px] font-bold text-rose-400 uppercase">Awaiting Staff</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {(msg || err) && (
        <div
          className={`rounded-xl px-4 py-2.5 flex items-center justify-between ${
            err ? 'bg-rose-500/15 border border-rose-500/40 text-rose-300' : 'bg-emerald-500/15 border border-emerald-500/40 text-emerald-300'
          }`}
        >
          <span>{err || msg}</span>
          <button type="button" onClick={() => { setMsg(''); setErr(''); }}>✕</button>
        </div>
      )}

      {/* Sub-navigation */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-1.5">
          {[
            ['dispatch', 'Live Queue & Dispatch', <Truck key="d" className="w-3.5 h-3.5" />],
            ['riders', 'Hybrid Riders Fleet', <Bike key="r" className="w-3.5 h-3.5" />],
            ['zones', 'Delivery Zones & Fees', <MapPin key="z" className="w-3.5 h-3.5" />],
            ['cash', 'COD Cash & Issues', <ClipboardCheck key="c" className="w-3.5 h-3.5" />],
            ['settings', 'Rules & Dept SLAs', <Settings key="s" className="w-3.5 h-3.5" />],
          ].map(([id, label, icon]) => (
            <button
              key={String(id)}
              type="button"
              onClick={() => setSubTab(id as typeof subTab)}
              className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-2 font-semibold transition ${
                subTab === id
                  ? 'bg-sky-600 text-white'
                  : 'border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]'
              }`}
            >
              {icon} {label}
            </button>
          ))}
        </div>
        <div className="flex gap-2">
          <button type="button" onClick={loadData} className="inline-flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] px-3 py-2">
            <RefreshCw className="w-3.5 h-3.5" /> Refresh
          </button>
          <button type="button" onClick={exportCsv} className="inline-flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] px-3 py-2">
            <Download className="w-3.5 h-3.5" /> CSV
          </button>
        </div>
      </div>

      {/* 1. LIVE QUEUE & DISPATCH */}
      {subTab === 'dispatch' && (
        <div className="space-y-5">
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3">
            <h3 className="font-bold text-sm">Delivery Dispatch Board</h3>
            {data.deliveries.length === 0 ? (
              <div className="py-8 text-center text-[var(--text-secondary)]">No delivery orders recorded yet.</div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {data.deliveries.map((del) => {
                  const id = String(del.id);
                  const remainingCash = Math.max(0, Number(del.cash_expected || 0) - Number(del.cash_remitted || 0));
                  const canAssign = !['delivered', 'completed', 'cancelled', 'failed'].includes(String(del.status));
                  return (
                    <div key={id} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/50 p-3.5 space-y-2">
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <span className="font-mono font-bold text-sky-400">{String(del.delivery_ref)}</span> •{' '}
                          <span>{String(del.order_ref)}</span>
                          <div className="font-semibold mt-0.5">{String(del.customer_name || 'Guest')}</div>
                        </div>
                        <span className="px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-300 font-bold uppercase text-[10px]">
                          {String(del.status).replace(/_/g, ' ')}
                        </span>
                      </div>
                      <div className="text-[11px] text-[var(--text-secondary)]">
                        <div>Address: {String(del.delivery_address)}</div>
                        <div>
                          Rider: <strong className="text-[var(--text-primary)]">{del.rider_name ? `${String(del.rider_name)} (${String(del.rider_type)})` : 'Unassigned'}</strong> • Fee:{' '}
                          <strong className="tabular-nums">{formatMoney(Number(del.delivery_fee || 0), currency)}</strong>
                        </div>
                      </div>
                      <div className="flex flex-wrap gap-2 pt-1">
                        {canAssign && (
                          <button
                            type="button"
                            onClick={() => {
                              setAssignModal({ deliveryId: id, deliveryRef: String(del.delivery_ref) });
                              setSelectedRiderId('');
                            }}
                            className="rounded-lg bg-sky-600 hover:bg-sky-500 text-white px-3 py-1.5 font-semibold"
                          >
                            {del.rider_id ? 'Reassign Rider' : 'Assign Rider'}
                          </button>
                        )}
                        {Boolean(del.rider_id) && remainingCash > 0 && (
                          <button
                            type="button"
                            onClick={() => {
                              setRemitModal({ deliveryId: id, deliveryRef: String(del.delivery_ref), remaining: remainingCash });
                              setRemitAmount(String(remainingCash));
                            }}
                            className="rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white px-3 py-1.5 font-semibold"
                          >
                            Reconcile Cash ({formatMoney(remainingCash, currency)})
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3">
            <h3 className="font-bold text-sm flex items-center gap-2">
              <Clock className="w-4 h-4 text-amber-400" /> Active Kitchen/Bar Order ETAs ({data.pendingDeptOrders.length})
            </h3>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
              {data.pendingDeptOrders.map((po) => (
                <div key={String(po.id)} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-3 space-y-1">
                  <div className="flex justify-between font-semibold">
                    <span className="font-mono text-sky-400">{String(po.order_ref)}</span>
                    <span className="uppercase text-[10px] text-emerald-400">{String(po.status)}</span>
                  </div>
                  <div>{String(po.department_name)} • {String(po.customer_name || 'Guest')}</div>
                  <div className="text-[11px] text-[var(--text-secondary)]">
                    ETA: {po.estimated_prep_minutes ? `${String(po.estimated_prep_minutes)} min` : 'Not confirmed yet'}
                    {po.escalated_at ? ' • ESCALATED' : ''}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* 2. HYBRID RIDER FLEET */}
      {subTab === 'riders' && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              setErr('');
              const res = await fetch('/api/manager/delivery/riders', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  ...newRider,
                  maxActiveDeliveries: Number(newRider.maxActiveDeliveries || 1),
                }),
              });
              const json = await res.json();
              if (!res.ok) {
                setErr(json.error || 'Could not register rider');
                return;
              }
              setMsg(`Business rider ${newRider.fullName} created! They can log in at /rider.`);
              setNewRider((r) => ({ ...r, fullName: '', phone: '', email: '', password: '', vehiclePlate: '' }));
              loadData();
            }}
            className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3 h-fit"
          >
            <h3 className="font-bold text-sm flex items-center gap-2">
              <UserPlus className="w-4 h-4 text-sky-400" /> Add Business-Owned Rider
            </h3>
            <input required placeholder="Full Name *" value={newRider.fullName} onChange={(e) => setNewRider((r) => ({ ...r, fullName: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
            <input required placeholder="Phone Number *" value={newRider.phone} onChange={(e) => setNewRider((r) => ({ ...r, phone: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
            <input required type="email" placeholder="Login Email *" value={newRider.email} onChange={(e) => setNewRider((r) => ({ ...r, email: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
            <input required type="password" minLength={8} placeholder="Login Password (min 8 chars) *" value={newRider.password} onChange={(e) => setNewRider((r) => ({ ...r, password: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
            <div className="grid grid-cols-2 gap-2">
              <select value={newRider.branchId} onChange={(e) => setNewRider((r) => ({ ...r, branchId: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2">
                {data.branches.map((b) => (
                  <option key={b.id} value={b.id}>{b.name}</option>
                ))}
              </select>
              <select value={newRider.vehicleType} onChange={(e) => setNewRider((r) => ({ ...r, vehicleType: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2">
                <option value="motorcycle">Motorcycle</option>
                <option value="bicycle">Bicycle</option>
                <option value="car">Car</option>
                <option value="van">Van</option>
              </select>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <input placeholder="Plate Number" value={newRider.vehiclePlate} onChange={(e) => setNewRider((r) => ({ ...r, vehiclePlate: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2" />
              <input type="number" min={1} max={5} placeholder="Max Trips" value={newRider.maxActiveDeliveries} onChange={(e) => setNewRider((r) => ({ ...r, maxActiveDeliveries: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2" />
            </div>
            <button type="submit" className="w-full rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white py-2.5 font-bold">
              Register In-House Rider
            </button>
          </form>

          <div className="lg:col-span-2 space-y-4">
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3">
              <h3 className="font-bold text-sm">Your In-House Riders ({data.riders.ownRiders.length})</h3>
              <div className="space-y-2">
                {data.riders.ownRiders.map((r) => (
                  <div key={String(r.id)} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-3 flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="font-bold">{String(r.full_name)} <span className="font-mono text-[10px] text-sky-400">({String(r.rider_ref)})</span></div>
                      <div className="text-[11px] text-[var(--text-secondary)]">
                        {String(r.phone)} • {String(r.vehicle_type)} {String(r.vehicle_plate || '')} • Completed: {String(r.completed_deliveries)}
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-300 uppercase text-[10px] font-bold">
                        {String(r.availability_status)}
                      </span>
                      <button
                        type="button"
                        onClick={async () => {
                          await fetch('/api/manager/delivery/riders', {
                            method: 'PATCH',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                              riderId: r.id,
                              accountStatus: r.account_status === 'active' ? 'suspended' : 'active',
                            }),
                          });
                          loadData();
                        }}
                        className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-[11px]"
                      >
                        {r.account_status === 'active' ? 'Suspend' : 'Reactivate'}
                      </button>
                    </div>
                  </div>
                ))}
                {data.riders.ownRiders.length === 0 && (
                  <div className="text-[var(--text-secondary)] py-3">No in-house riders added yet.</div>
                )}
              </div>
            </div>

            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2">
              <h3 className="font-bold text-sm">Available GNV Shared External Rider Pool ({data.riders.externalPoolRiders.length})</h3>
              <p className="text-[11px] text-[var(--text-secondary)]">
                Approved external riders managed by GNV Platform Network — automatically available as backup in Hybrid mode or directly in External Pool mode.
              </p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {data.riders.externalPoolRiders.map((r) => (
                  <div key={String(r.id)} className="rounded-xl bg-[var(--bg-elevated)] p-2.5 flex items-center justify-between">
                    <div>
                      <div className="font-semibold">{String(r.full_name)}</div>
                      <div className="text-[10px] text-[var(--text-secondary)]">
                        {String(r.provider_name || 'GNV Pool')} • {String(r.vehicle_type)} • ★{Number(r.rating_avg || 5).toFixed(1)}
                      </div>
                    </div>
                    <span className="uppercase text-[10px] font-bold text-emerald-400">{String(r.availability_status)}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 3. DELIVERY ZONES & PRICING */}
      {subTab === 'zones' && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              setErr('');
              const res = await fetch('/api/manager/delivery/zones', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  ...newZone,
                  deliveryFee: Number(newZone.deliveryFee || 0),
                  perKmFee: Number(newZone.perKmFee || 0),
                  minOrderAmount: Number(newZone.minOrderAmount || 0),
                  freeDeliveryThreshold: Number(newZone.freeDeliveryThreshold || 0),
                  busySurcharge: Number(newZone.busySurcharge || 0),
                  maxDistanceKm: Number(newZone.maxDistanceKm || 20),
                  estimatedDeliveryMinutes: Number(newZone.estimatedDeliveryMinutes || 40),
                }),
              });
              const json = await res.json();
              if (!res.ok) {
                setErr(json.error || 'Could not save zone');
                return;
              }
              setMsg(`Delivery zone "${newZone.name}" saved.`);
              setNewZone((z) => ({ ...z, name: '', description: '' }));
              loadData();
            }}
            className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3 h-fit"
          >
            <h3 className="font-bold text-sm flex items-center gap-2"><Plus className="w-4 h-4 text-sky-400" /> Create Delivery Zone</h3>
            <select value={newZone.branchId} onChange={(e) => setNewZone((z) => ({ ...z, branchId: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2">
              {data.branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
            <input required placeholder="Zone Name (e.g. Independence Layout) *" value={newZone.name} onChange={(e) => setNewZone((z) => ({ ...z, name: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[10px] text-[var(--text-secondary)]">Base Fee ({currency})</label>
                <input type="number" min="0" value={newZone.deliveryFee} onChange={(e) => setNewZone((z) => ({ ...z, deliveryFee: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2" />
              </div>
              <div>
                <label className="block text-[10px] text-[var(--text-secondary)]">Per-km Fee</label>
                <input type="number" min="0" value={newZone.perKmFee} onChange={(e) => setNewZone((z) => ({ ...z, perKmFee: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2" />
              </div>
              <div>
                <label className="block text-[10px] text-[var(--text-secondary)]">Min Order</label>
                <input type="number" min="0" value={newZone.minOrderAmount} onChange={(e) => setNewZone((z) => ({ ...z, minOrderAmount: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2" />
              </div>
              <div>
                <label className="block text-[10px] text-[var(--text-secondary)]">Free Threshold</label>
                <input type="number" min="0" value={newZone.freeDeliveryThreshold} onChange={(e) => setNewZone((z) => ({ ...z, freeDeliveryThreshold: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2" />
              </div>
              <div>
                <label className="block text-[10px] text-[var(--text-secondary)]">Busy Surcharge</label>
                <input type="number" min="0" value={newZone.busySurcharge} onChange={(e) => setNewZone((z) => ({ ...z, busySurcharge: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2" />
              </div>
              <div>
                <label className="block text-[10px] text-[var(--text-secondary)]">Est. Total Mins</label>
                <input type="number" min="5" value={newZone.estimatedDeliveryMinutes} onChange={(e) => setNewZone((z) => ({ ...z, estimatedDeliveryMinutes: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2" />
              </div>
            </div>
            <button type="submit" className="w-full rounded-xl bg-sky-600 hover:bg-sky-500 text-white py-2.5 font-bold">
              Add Delivery Zone
            </button>
          </form>

          <div className="lg:col-span-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3">
            <h3 className="font-bold text-sm">Active Branch Delivery Zones ({data.zones.length})</h3>
            <div className="space-y-2">
              {data.zones.map((z) => (
                <div key={String(z.id)} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-3 flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="font-bold">{String(z.name)} <span className="text-[11px] font-normal text-[var(--text-secondary)]">({String(z.branch_name || '')})</span></div>
                    <div className="text-[11px] text-[var(--text-secondary)]">
                      Base: {formatMoney(Number(z.delivery_fee || 0), currency)} • Per-km: {formatMoney(Number(z.per_km_fee || 0), currency)} • Est: {String(z.estimated_delivery_minutes)}m
                      {Number(z.free_delivery_threshold || 0) > 0 ? ` • Free above ${formatMoney(Number(z.free_delivery_threshold), currency)}` : ''}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={async () => {
                      await fetch('/api/manager/delivery/zones', {
                        method: 'PATCH',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                          id: z.id,
                          branchId: z.branch_id,
                          name: z.name,
                          deliveryFee: z.delivery_fee,
                          isActive: Number(z.is_active) !== 1,
                        }),
                      });
                      loadData();
                    }}
                    className={`rounded-lg px-2.5 py-1 text-[11px] font-semibold ${
                      Number(z.is_active) === 1 ? 'bg-emerald-500/15 text-emerald-400' : 'bg-slate-500/20 text-[var(--text-secondary)]'
                    }`}
                  >
                    {Number(z.is_active) === 1 ? 'Active' : 'Paused'}
                  </button>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* 4. COD CASH RECONCILIATION & DELIVERY ISSUES */}
      {subTab === 'cash' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3">
            <h3 className="font-bold text-sm flex items-center gap-2"><AlertTriangle className="w-4 h-4 text-amber-400" /> Delivery Issues &amp; Incidents ({data.issues.length})</h3>
            <div className="space-y-2.5">
              {data.issues.map((iss) => (
                <div key={String(iss.id)} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/50 p-3 space-y-1.5">
                  <div className="flex justify-between font-semibold">
                    <span>{String(iss.delivery_ref)} • {String(iss.issue_type).replace(/_/g, ' ')}</span>
                    <span className="uppercase text-[10px] text-amber-300">{String(iss.status)}</span>
                  </div>
                  <p className="text-[11px] text-[var(--text-secondary)]">{String(iss.description)}</p>
                  {iss.status === 'open' && (
                    <button
                      type="button"
                      onClick={async () => {
                        const notes = window.prompt('Resolution notes for audit trail:', 'Resolved with customer and dispatch');
                        if (!notes) return;
                        await fetch(`/api/manager/delivery/issues/${String(iss.id)}`, {
                          method: 'PATCH',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ status: 'resolved', resolutionNotes: notes }),
                        });
                        loadData();
                      }}
                      className="rounded-lg bg-emerald-600 text-white px-2.5 py-1 text-[11px] font-semibold"
                    >
                      Mark Resolved
                    </button>
                  )}
                </div>
              ))}
              {data.issues.length === 0 && <div className="text-[var(--text-secondary)] py-4">No delivery issues reported.</div>}
            </div>
          </div>

          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3">
            <h3 className="font-bold text-sm flex items-center gap-2"><CheckCircle2 className="w-4 h-4 text-emerald-400" /> Rider Cash Remittance Ledger</h3>
            <div className="space-y-2 max-h-[380px] overflow-y-auto">
              {data.cashLedger.map((entry) => (
                <div key={String(entry.id)} className="rounded-xl bg-[var(--bg-elevated)]/50 p-2.5 flex justify-between items-center">
                  <div>
                    <div className="font-semibold">{String(entry.rider_name)} • {String(entry.delivery_ref)}</div>
                    <div className="text-[10px] text-[var(--text-secondary)]">{String(entry.entry_type).replace(/_/g, ' ')} • {String(entry.notes)}</div>
                  </div>
                  <div className="font-bold tabular-nums text-emerald-400">{formatMoney(Number(entry.amount || 0), currency)}</div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* 5. RULES & DEPT SLA */}
      {subTab === 'settings' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              const res = await fetch('/api/manager/delivery/overview', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  supportsDelivery: policyForm.supportsDelivery,
                  deliveryFee: Number(policyForm.deliveryFee || 0),
                  deliveryAssignmentMode: policyForm.deliveryAssignmentMode,
                  allowGroupedDeliveries: policyForm.allowGroupedDeliveries,
                  deliveryFeeBearer: policyForm.deliveryFeeBearer,
                  freeDeliveryThreshold: Number(policyForm.freeDeliveryThreshold || 0),
                  minDeliveryOrderAmount: Number(policyForm.minDeliveryOrderAmount || 0),
                  maxDeliveryDistanceKm: Number(policyForm.maxDeliveryDistanceKm || 25),
                  allowCashOnDelivery: policyForm.allowCashOnDelivery,
                  allowRiderDecline: policyForm.allowRiderDecline,
                }),
              });
              if (res.ok) {
                setMsg('Business delivery & hybrid rider rules updated.');
                loadData();
              }
            }}
            className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3"
          >
            <h3 className="font-bold text-sm">Delivery &amp; Hybrid Rider Rules</h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-[11px] text-[var(--text-secondary)] mb-1">Rider Assignment Mode</label>
                <select value={policyForm.deliveryAssignmentMode} onChange={(e) => setPolicyForm((f) => ({ ...f, deliveryAssignmentMode: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2">
                  <option value="hybrid">Hybrid (Own Riders First, Pool Backup)</option>
                  <option value="auto_inhouse">Auto-Assign In-House Riders Only</option>
                  <option value="external_pool">External Shared Pool Only</option>
                  <option value="manual">Manual Assignment Only</option>
                </select>
              </div>
              <div>
                <label className="block text-[11px] text-[var(--text-secondary)] mb-1">Who Pays Delivery Fee?</label>
                <select value={policyForm.deliveryFeeBearer} onChange={(e) => setPolicyForm((f) => ({ ...f, deliveryFeeBearer: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2">
                  <option value="customer">Customer Pays Delivery Fee</option>
                  <option value="business">Business Absorbs (Free for Customer)</option>
                  <option value="promotional">Promotional Free Delivery</option>
                </select>
              </div>
              <div>
                <label className="block text-[11px] text-[var(--text-secondary)] mb-1">Default Flat Fee ({currency})</label>
                <input type="number" min="0" value={policyForm.deliveryFee} onChange={(e) => setPolicyForm((f) => ({ ...f, deliveryFee: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
              </div>
              <div>
                <label className="block text-[11px] text-[var(--text-secondary)] mb-1">Free Delivery Above ({currency})</label>
                <input type="number" min="0" value={policyForm.freeDeliveryThreshold} onChange={(e) => setPolicyForm((f) => ({ ...f, freeDeliveryThreshold: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
              <label className="flex items-center gap-2"><input type="checkbox" checked={policyForm.supportsDelivery} onChange={(e) => setPolicyForm((f) => ({ ...f, supportsDelivery: e.target.checked }))} /> Enable Delivery Ordering</label>
              <label className="flex items-center gap-2"><input type="checkbox" checked={policyForm.allowCashOnDelivery} onChange={(e) => setPolicyForm((f) => ({ ...f, allowCashOnDelivery: e.target.checked }))} /> Allow Cash on Delivery</label>
              <label className="flex items-center gap-2"><input type="checkbox" checked={policyForm.allowGroupedDeliveries} onChange={(e) => setPolicyForm((f) => ({ ...f, allowGroupedDeliveries: e.target.checked }))} /> Allow Grouped Multi-Deliveries</label>
              <label className="flex items-center gap-2"><input type="checkbox" checked={policyForm.allowRiderDecline} onChange={(e) => setPolicyForm((f) => ({ ...f, allowRiderDecline: e.target.checked }))} /> Allow Riders to Decline</label>
            </div>
            <button type="submit" className="w-full rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white py-2.5 font-bold">
              Save Delivery Policy
            </button>
          </form>

          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
            <h3 className="font-bold text-sm">Department Preparation Time &amp; Response SLA</h3>
            <p className="text-[11px] text-[var(--text-secondary)]">
              Orders unaccepted after the Response SLA trigger urgent manager alerts without cancelling the customer&apos;s order.
            </p>
            <div className="space-y-2">
              {departments.map((d) => (
                <div key={d.id} className="rounded-xl bg-[var(--bg-elevated)]/50 p-3 flex flex-wrap items-center justify-between gap-2">
                  <div className="font-semibold">{d.name}</div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={async () => {
                        const prep = window.prompt(`Default prep minutes for ${d.name}:`, String(d.default_prep_minutes || 20));
                        const sla = window.prompt(`Response SLA alert minutes for ${d.name}:`, String(d.response_sla_minutes || 5));
                        if (!prep || !sla) return;
                        await fetch('/api/manager/departments', {
                          method: 'PATCH',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ id: d.id, defaultPrepMinutes: Number(prep), responseSlaMinutes: Number(sla) }),
                        });
                        setMsg(`Updated SLA & default prep minutes for ${d.name}.`);
                        onUpdated?.();
                      }}
                      className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-[11px] hover:border-sky-500"
                    >
                      Prep: {d.default_prep_minutes ?? 20}m • SLA: {d.response_sla_minutes ?? 5}m (Edit)
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Assign Rider Modal */}
      {assignModal && (
        <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/70 p-4">
          <form onSubmit={handleAssignSubmit} className="w-full max-w-md rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4">
            <h3 className="text-sm font-bold">Dispatch Rider for {assignModal.deliveryRef}</h3>
            <div>
              <label className="block text-[11px] text-[var(--text-secondary)] mb-1">Choose Specific Rider (or leave Auto-Select)</label>
              <select value={selectedRiderId} onChange={(e) => setSelectedRiderId(e.target.value)} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2">
                <option value="">Auto-Select Best Available Rider</option>
                {allAssignableRiders.map((r) => (
                  <option key={String(r.id)} value={String(r.id)}>
                    {String(r.full_name)} ({String(r.poolLabel)} • {String(r.availability_status)} • Active: {String(r.active_deliveries_count || 0)})
                  </option>
                ))}
              </select>
            </div>
            {!selectedRiderId && (
              <div>
                <label className="block text-[11px] text-[var(--text-secondary)] mb-1">Auto-Selection Pool</label>
                <select value={assignModeChoice} onChange={(e) => setAssignModeChoice(e.target.value as typeof assignModeChoice)} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2">
                  <option value="hybrid">Hybrid (Own Riders First, Pool Backup)</option>
                  <option value="auto_inhouse">Own Business Riders Only</option>
                  <option value="external_pool">External Shared Pool Only</option>
                </select>
              </div>
            )}
            <div className="flex gap-2">
              <button type="button" onClick={() => setAssignModal(null)} className="flex-1 rounded-xl border border-[var(--border-subtle)] py-2">Cancel</button>
              <button type="submit" className="flex-1 rounded-xl bg-sky-600 text-white py-2 font-bold">Dispatch</button>
            </div>
          </form>
        </div>
      )}

      {/* Cash Remittance Modal */}
      {remitModal && (
        <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/70 p-4">
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              const res = await fetch('/api/manager/delivery/reconcile', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  deliveryId: remitModal.deliveryId,
                  amountRemitted: Number(remitAmount || 0),
                  riderPayoutAmount: Number(payoutAmount || 0),
                }),
              });
              if (res.ok) {
                setMsg(`Cash remittance reconciled for ${remitModal.deliveryRef}.`);
                setRemitModal(null);
                loadData();
                onUpdated?.();
              }
            }}
            className="w-full max-w-sm rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3"
          >
            <h3 className="text-sm font-bold">Reconcile COD Cash — {remitModal.deliveryRef}</h3>
            <div>
              <label className="block text-[11px] text-[var(--text-secondary)] mb-1">Amount Remitted ({currency})</label>
              <input type="number" min="0" step="0.01" required value={remitAmount} onChange={(e) => setRemitAmount(e.target.value)} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
            </div>
            <div>
              <label className="block text-[11px] text-[var(--text-secondary)] mb-1">Optional Rider Payout ({currency})</label>
              <input type="number" min="0" step="0.01" value={payoutAmount} onChange={(e) => setPayoutAmount(e.target.value)} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
            </div>
            <div className="flex gap-2">
              <button type="button" onClick={() => setRemitModal(null)} className="flex-1 rounded-xl border border-[var(--border-subtle)] py-2">Cancel</button>
              <button type="submit" className="flex-1 rounded-xl bg-emerald-600 text-white py-2 font-bold">Post Remittance</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
