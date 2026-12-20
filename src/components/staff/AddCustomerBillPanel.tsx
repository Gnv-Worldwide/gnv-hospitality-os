'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, Minus, Plus, Receipt, Search, UserCheck, UserPlus } from 'lucide-react';
import { formatMoney } from '@/lib/utils/format';
import { enqueueOfflineTx, loadAuthorizedCache, saveAuthorizedCache } from '@/lib/offline/idb';

interface CustomerMatch {
  id: string;
  customer_ref: string;
  full_name: string;
  phone: string;
  email: string;
  address: string;
}

interface CustomerHistoryPayload {
  customer: CustomerMatch;
  reservations: Array<{ id: string; booking_ref: string; room_number: string; check_in_date: string; check_out_date: string; status: string }>;
  orders: Array<{ id: string; order_ref: string; items_summary: string; total_amount: number; payment_status: string; created_at: string }>;
  folios: Array<{ id: string; folio_ref: string; location_label: string; total_charges: number; total_paid: number; balance_due: number; status: string }>;
  outstandingBalance: number;
  visitCount: number;
}

export function AddCustomerBillPanel({
  branchId,
  departmentId,
  departmentName,
  currency,
  taxRate,
  serviceChargeRate,
  employeeName,
  canCollectPayment,
  products,
  onBilled,
  onViewReceipt,
}: {
  branchId: string;
  departmentId: string;
  departmentName: string;
  currency: string;
  taxRate: number;
  serviceChargeRate: number;
  employeeName: string;
  canCollectPayment: boolean;
  products: Array<{
    id: string;
    name: string;
    product_type: string;
    unit: string;
    selling_price: number;
    current_qty: number;
    is_fractional: number;
    bottle_volume_ml: number;
    serving_size_ml: number;
    is_available: number;
  }>;
  onBilled: () => void;
  onViewReceipt?: (folioId: string) => void;
}) {
  const [phoneQuery, setPhoneQuery] = useState('');
  const [matches, setMatches] = useState<CustomerMatch[]>([]);
  const [confirmedCustomer, setConfirmedCustomer] = useState<CustomerMatch | null>(null);
  const [customerHistory, setCustomerHistory] = useState<CustomerHistoryPayload | null>(null);
  const [mode, setMode] = useState<'returning' | 'new'>('returning');

  const [newCust, setNewCust] = useState({ fullName: '', phone: '', email: '', address: '', dateOfBirth: '' });
  const [locationType, setLocationType] = useState<'hotel_room' | 'restaurant_table' | 'bar_table' | 'lounge_table' | 'walk_in' | 'takeaway'>('restaurant_table');
  const [rooms, setRooms] = useState<Array<{ id: string; room_number: string; status: string; active_guest_name?: string; active_customer_id?: string; active_guest_phone?: string }>>([]);
  const [tables, setTables] = useState<Array<{ id: string; table_number: string; zone: string }>>([]);
  const [selectedRoomId, setSelectedRoomId] = useState('');
  const [selectedTableId, setSelectedTableId] = useState('');
  const [customLocationLabel, setCustomLocationLabel] = useState('');
  const [notes, setNotes] = useState('');
  const [cart, setCart] = useState<Array<{ productId: string; name: string; unitPrice: number; quantity: number; servingUnit: string }>>([]);
  const [collectNow, setCollectNow] = useState(false);
  const [payMethod, setPayMethod] = useState<'cash' | 'pos_card' | 'bank_transfer'>('cash');
  const [feedback, setFeedback] = useState<{ ok: boolean; msg: string; folioId?: string } | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const loadLocations = useCallback(async () => {
    try {
      const res = await fetch(`/api/staff/billing?branchId=${encodeURIComponent(branchId)}`);
      if (!res.ok) return;
      const json = await res.json();
      setRooms(json.rooms || []);
      setTables(json.tables || []);
      await saveAuthorizedCache(`billing_locations_${branchId}`, { rooms: json.rooms || [], tables: json.tables || [] });
      if (!selectedRoomId && json.rooms?.length > 0) setSelectedRoomId(json.rooms[0].id);
      if (!selectedTableId && json.tables?.length > 0) setSelectedTableId(json.tables[0].id);
    } catch {
      const cached = await loadAuthorizedCache<{ rooms: typeof rooms; tables: typeof tables }>(`billing_locations_${branchId}`);
      if (cached) {
        setRooms(cached.rooms || []);
        setTables(cached.tables || []);
        if (!selectedRoomId && cached.rooms?.length > 0) setSelectedRoomId(cached.rooms[0].id);
        if (!selectedTableId && cached.tables?.length > 0) setSelectedTableId(cached.tables[0].id);
      }
    }
  }, [branchId, selectedRoomId, selectedTableId]);

  useEffect(() => {
    loadLocations();
  }, [loadLocations]);

  const handleSearchPhone = async (phoneVal: string) => {
    setPhoneQuery(phoneVal);
    if (phoneVal.trim().length < 3) {
      setMatches([]);
      return;
    }
    try {
      const res = await fetch(`/api/staff/customers?phone=${encodeURIComponent(phoneVal.trim())}`);
      if (!res.ok) return;
      const json = await res.json();
      const found = (json.matches || []) as CustomerMatch[];
      setMatches(found);
      if (found.length > 0) {
        const prev = (await loadAuthorizedCache<CustomerMatch[]>(`billing_customers_${branchId}`)) || [];
        const merged = [...found, ...prev.filter((p) => !found.some((f) => f.id === p.id))].slice(0, 60);
        await saveAuthorizedCache(`billing_customers_${branchId}`, merged);
      }
      if (json.exactMatch && json.history) {
        setCustomerHistory(json.history);
      }
    } catch {
      const cached = (await loadAuthorizedCache<CustomerMatch[]>(`billing_customers_${branchId}`)) || [];
      const q = phoneVal.trim().toLowerCase();
      setMatches(cached.filter((c) => c.phone.toLowerCase().includes(q) || c.full_name.toLowerCase().includes(q)));
    }
  };

  const selectCustomer = async (cust: CustomerMatch) => {
    setConfirmedCustomer(cust);
    const res = await fetch(`/api/staff/customers/${cust.id}`);
    if (res.ok) {
      setCustomerHistory(await res.json());
    }
  };

  const addItemToBill = (p: (typeof products)[0], servingUnitOverride?: string) => {
    const unit = servingUnitOverride || p.unit;
    let price = p.selling_price;
    if (p.is_fractional === 1 && unit === 'bottle' && p.bottle_volume_ml > 0 && p.serving_size_ml > 0) {
      price = Math.round(p.selling_price * (p.bottle_volume_ml / p.serving_size_ml) * 100) / 100;
    }
    setCart((prev) => {
      const idx = prev.findIndex((i) => i.productId === p.id && i.servingUnit === unit);
      if (idx >= 0) {
        const copy = [...prev];
        copy[idx].quantity += 1;
        return copy;
      }
      return [...prev, { productId: p.id, name: unit === 'bottle' && p.is_fractional ? `${p.name} (Bottle)` : p.name, unitPrice: price, quantity: 1, servingUnit: unit }];
    });
  };

  const subtotal = cart.reduce((a, b) => a + b.unitPrice * b.quantity, 0);
  const estTotal = subtotal * (1 + (taxRate + serviceChargeRate) / 100);

  const handleSubmitBill = async () => {
    if (cart.length === 0) return;
    setSubmitting(true);
    setFeedback(null);

    const payload = {
      branchId,
      departmentId,
      customerId: confirmedCustomer?.id || null,
      customerName: confirmedCustomer?.full_name || newCust.fullName || 'Walk-in Guest',
      customerPhone: confirmedCustomer?.phone || newCust.phone || phoneQuery,
      customerEmail: confirmedCustomer?.email || newCust.email,
      customerAddress: newCust.address,
      locationType,
      roomId: locationType === 'hotel_room' ? selectedRoomId : null,
      tableId: ['restaurant_table', 'bar_table', 'lounge_table'].includes(locationType) ? selectedTableId : null,
      tableOrRoomLabel: customLocationLabel || undefined,
      specialInstructions: notes,
      items: cart.map((c) => ({ productId: c.productId, quantity: c.quantity, servingUnit: c.servingUnit })),
      collectPaymentNow: collectNow && canCollectPayment,
      payments: collectNow && canCollectPayment ? [{ method: payMethod, amount: Math.round(estTotal * 100) / 100 }] : [],
    };

    try {
      if (!navigator.onLine) {
        const clientTxId = `off-bill-${crypto.randomUUID()}`;
        await enqueueOfflineTx({
          clientTxId,
          type: 'customer_bill',
          label: `Customer Bill (${payload.customerName})`,
          createdAt: new Date().toISOString(),
          employeeName,
          status: 'pending',
          payload,
        });
        window.dispatchEvent(new Event('hos-offline-queue-updated'));
        setCart([]);
        setNotes('');
        setFeedback({ ok: true, msg: `Offline mode: customer bill queued locally (${clientTxId}).` });
        return;
      }

      const res = await fetch('/api/staff/billing', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (!res.ok) {
        setFeedback({ ok: false, msg: json.error || 'Failed to add customer bill' });
        return;
      }

      setCart([]);
      setNotes('');
      setCollectNow(false);
      setFeedback({
        ok: true,
        msg: `Bill added! Order ${json.orderRef} → Master Folio ${json.folioRef} (${collectNow ? 'PAID' : 'UNPAID CHARGE — Sent to Accountant'}).`,
        folioId: json.folioId,
      });
      if (confirmedCustomer) selectCustomer(confirmedCustomer);
      onBilled();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-5">
      {feedback && (
        <div
          className={`rounded-xl border p-3.5 text-xs flex flex-wrap items-center justify-between gap-2 ${
            feedback.ok ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-400' : 'border-rose-500/40 bg-rose-500/10 text-rose-400'
          }`}
        >
          <span className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            {feedback.msg}
          </span>
          {feedback.folioId && onViewReceipt && (
            <button
              type="button"
              onClick={() => onViewReceipt(feedback.folioId!)}
              className="inline-flex items-center gap-1 underline font-semibold"
            >
              <Receipt className="w-3.5 h-3.5" /> Preview / Print Receipt
            </button>
          )}
        </div>
      )}

      {/* Step 1: Returning Customer Phone Lookup OR New Customer Registration */}
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-bold">1. Customer Identification — {departmentName}</h3>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setMode('returning')}
              className={`inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border font-semibold ${
                mode === 'returning' ? 'bg-sky-500/15 text-sky-400 border-sky-500/40' : 'border-[var(--border-subtle)]'
              }`}
            >
              <UserCheck className="w-3.5 h-3.5" /> Returning Customer
            </button>
            <button
              type="button"
              onClick={() => {
                setMode('new');
                setConfirmedCustomer(null);
              }}
              className={`inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border font-semibold ${
                mode === 'new' ? 'bg-emerald-500/15 text-emerald-400 border-emerald-500/40' : 'border-[var(--border-subtle)]'
              }`}
            >
              <UserPlus className="w-3.5 h-3.5" /> New Customer
            </button>
          </div>
        </div>

        {mode === 'returning' ? (
          <div className="space-y-3">
            <div className="relative">
              <Search className="w-4 h-4 absolute left-3 top-2.5 text-[var(--text-secondary)]" />
              <input
                value={phoneQuery}
                onChange={(e) => handleSearchPhone(e.target.value)}
                placeholder="Enter customer phone number (+234..., 080...) or name..."
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] pl-9 pr-3 py-2 text-sm"
              />
            </div>
            {matches.length > 0 && !confirmedCustomer && (
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] divide-y divide-[var(--border-subtle)]">
                {matches.map((m) => (
                  <div key={m.id} className="p-3 flex items-center justify-between gap-2">
                    <div>
                      <div className="font-bold text-sm">{m.full_name} <span className="font-mono text-[11px] text-sky-400">({m.customer_ref})</span></div>
                      <div className="text-[var(--text-secondary)]">{m.phone} • {m.email || 'No email'}</div>
                    </div>
                    <button
                      type="button"
                      onClick={() => selectCustomer(m)}
                      className="rounded-lg bg-sky-600 text-white px-3 py-1.5 font-semibold"
                    >
                      Confirm Identity
                    </button>
                  </div>
                ))}
              </div>
            )}

            {confirmedCustomer && customerHistory && (
              <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/5 p-3.5 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="text-emerald-400 font-bold uppercase text-[10px]">Confirmed Returning Customer</span>
                    <div className="text-sm font-bold">{confirmedCustomer.full_name} — {confirmedCustomer.phone}</div>
                    <div className="text-[11px] text-[var(--text-secondary)]">
                      Visits: {customerHistory.visitCount} • Previous Bookings: {customerHistory.reservations.length} • Previous Orders: {customerHistory.orders.length} • Outstanding Balance:{' '}
                      <strong className={customerHistory.outstandingBalance > 0 ? 'text-amber-400' : 'text-emerald-400'}>
                        {formatMoney(customerHistory.outstandingBalance, currency)}
                      </strong>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmedCustomer(null);
                      setCustomerHistory(null);
                    }}
                    className="text-[11px] underline text-[var(--text-secondary)]"
                  >
                    Switch Customer
                  </button>
                </div>
              </div>
            )}
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <input
              placeholder="Customer Full Name *"
              value={newCust.fullName}
              onChange={(e) => setNewCust((c) => ({ ...c, fullName: e.target.value }))}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
            <input
              placeholder="Phone Number (+234 / 080...) *"
              value={newCust.phone}
              onChange={(e) => setNewCust((c) => ({ ...c, phone: e.target.value }))}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
            <input
              type="email"
              placeholder="Email Address (optional)"
              value={newCust.email}
              onChange={(e) => setNewCust((c) => ({ ...c, email: e.target.value }))}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
          </div>
        )}

        {/* Service Location Selector */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-2 border-t border-[var(--border-subtle)]">
          <div>
            <label className="block text-[var(--text-secondary)] mb-1">Service Location</label>
            <select
              value={locationType}
              onChange={(e) => setLocationType(e.target.value as typeof locationType)}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            >
              <option value="restaurant_table">Restaurant Table</option>
              <option value="hotel_room">Hotel Room (Attach to Room Folio)</option>
              <option value="bar_table">Bar Table</option>
              <option value="lounge_table">Lounge Table</option>
              <option value="walk_in">Walk-In Customer</option>
              <option value="takeaway">Takeaway</option>
            </select>
          </div>

          {locationType === 'hotel_room' ? (
            <div>
              <label className="block text-[var(--text-secondary)] mb-1">Select Hotel Room</label>
              <select
                value={selectedRoomId}
                onChange={(e) => {
                  const rId = e.target.value;
                  setSelectedRoomId(rId);
                  const rm = rooms.find((r) => r.id === rId);
                  if (rm?.active_customer_id && !confirmedCustomer) {
                    selectCustomer({
                      id: rm.active_customer_id,
                      customer_ref: '',
                      full_name: rm.active_guest_name || 'Room Guest',
                      phone: rm.active_guest_phone || '',
                      email: '',
                      address: '',
                    });
                  }
                }}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              >
                {rooms.map((r) => (
                  <option key={r.id} value={r.id}>
                    Room {r.room_number} {r.active_guest_name ? `(${r.active_guest_name})` : `[${r.status}]`}
                  </option>
                ))}
              </select>
            </div>
          ) : ['restaurant_table', 'bar_table', 'lounge_table'].includes(locationType) ? (
            <div>
              <label className="block text-[var(--text-secondary)] mb-1">Select Table Number</label>
              <select
                value={selectedTableId}
                onChange={(e) => setSelectedTableId(e.target.value)}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              >
                {tables.map((t) => (
                  <option key={t.id} value={t.id}>
                    Table {t.table_number} ({t.zone})
                  </option>
                ))}
              </select>
            </div>
          ) : (
            <div>
              <label className="block text-[var(--text-secondary)] mb-1">Location / Label</label>
              <input
                value={customLocationLabel}
                onChange={(e) => setCustomLocationLabel(e.target.value)}
                placeholder="e.g. Counter 2 / Pickup"
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
            </div>
          )}

          <div>
            <label className="block text-[var(--text-secondary)] mb-1">Notes / Modifiers</label>
            <input
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Special preparation instructions..."
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
          </div>
        </div>
      </div>

      {/* Step 2: Product Grid & Master Bill Summary */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
        <div className="lg:col-span-2 grid grid-cols-1 sm:grid-cols-2 gap-3">
          {products
            .filter((p) => p.product_type !== 'ingredient' && p.selling_price > 0 && p.is_available)
            .map((p) => (
              <div key={p.id} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 flex flex-col justify-between gap-2">
                <div>
                  <div className="flex justify-between items-start gap-2">
                    <span className="font-semibold text-sm">{p.name}</span>
                    <span className="font-bold text-sm tabular-nums text-emerald-400">
                      {formatMoney(p.selling_price, currency)}
                    </span>
                  </div>
                  <div className="text-[11px] text-[var(--text-secondary)]">
                    Available: {p.current_qty} {p.is_fractional ? 'bottles' : p.unit}
                  </div>
                </div>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => addItemToBill(p)}
                    className="flex-1 inline-flex items-center justify-center gap-1 rounded-xl bg-sky-600 hover:bg-sky-500 text-white py-1.5 text-xs font-semibold"
                  >
                    <Plus className="w-3.5 h-3.5" /> Add {p.unit}
                  </button>
                  {p.is_fractional === 1 && (
                    <button
                      type="button"
                      onClick={() => addItemToBill(p, 'bottle')}
                      className="px-3 rounded-xl border border-[var(--border-subtle)] text-xs"
                    >
                      + Bottle
                    </button>
                  )}
                </div>
              </div>
            ))}
        </div>

        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4 h-fit text-xs">
          <h3 className="text-sm font-bold">2. Customer Bill Summary</h3>
          {cart.length === 0 ? (
            <div className="py-6 text-center text-[var(--text-secondary)]">Add items from the left to build customer bill</div>
          ) : (
            <div className="space-y-2 max-h-56 overflow-y-auto divide-y divide-[var(--border-subtle)]">
              {cart.map((c, idx) => (
                <div key={`${c.productId}-${c.servingUnit}`} className="pt-2 first:pt-0 flex items-center justify-between gap-2">
                  <div>
                    <div className="font-medium">{c.name}</div>
                    <div className="text-[11px] text-[var(--text-secondary)]">{formatMoney(c.unitPrice, currency)} each</div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() =>
                        setCart((prev) =>
                          prev
                            .map((item, i) => (i === idx ? { ...item, quantity: item.quantity - 1 } : item))
                            .filter((item) => item.quantity > 0)
                        )
                      }
                      className="p-1 rounded bg-[var(--bg-elevated)]"
                    >
                      <Minus className="w-3 h-3" />
                    </button>
                    <span className="font-bold w-5 text-center tabular-nums">{c.quantity}</span>
                    <button
                      type="button"
                      onClick={() =>
                        setCart((prev) => prev.map((item, i) => (i === idx ? { ...item, quantity: item.quantity + 1 } : item)))
                      }
                      className="p-1 rounded bg-[var(--bg-elevated)]"
                    >
                      <Plus className="w-3 h-3" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="border-t border-[var(--border-subtle)] pt-2 space-y-1">
            <div className="flex justify-between text-[var(--text-secondary)]">
              <span>Subtotal</span>
              <span className="tabular-nums">{formatMoney(subtotal, currency)}</span>
            </div>
            <div className="flex justify-between font-bold text-sm">
              <span>Total (incl. VAT & Service)</span>
              <span className="tabular-nums text-emerald-400">{formatMoney(estTotal, currency)}</span>
            </div>
          </div>

          {canCollectPayment && (
            <div className="rounded-xl bg-[var(--bg-elevated)] p-3 space-y-2">
              <label className="flex items-center gap-2 font-semibold cursor-pointer">
                <input type="checkbox" checked={collectNow} onChange={(e) => setCollectNow(e.target.checked)} />
                <span>Customer Paid Immediately (Confirm Payment)</span>
              </label>
              {collectNow && (
                <select
                  value={payMethod}
                  onChange={(e) => setPayMethod(e.target.value as 'cash' | 'pos_card' | 'bank_transfer')}
                  className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5"
                >
                  <option value="cash">Cash</option>
                  <option value="pos_card">POS / Card</option>
                  <option value="bank_transfer">Bank Transfer</option>
                </select>
              )}
            </div>
          )}

          <button
            type="button"
            disabled={cart.length === 0 || submitting}
            onClick={handleSubmitBill}
            className="w-full rounded-xl bg-sky-600 hover:bg-sky-500 text-white py-2.5 font-bold disabled:opacity-50"
          >
            {submitting
              ? 'Posting to Master Bill...'
              : collectNow
              ? 'Submit Order & Confirm Payment'
              : 'Add Charge to Customer Master Bill'}
          </button>
        </div>
      </div>
    </div>
  );
}
