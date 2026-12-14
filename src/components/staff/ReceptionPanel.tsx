'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { BedDouble, CalendarPlus, CheckCircle2, CreditCard, LogIn, LogOut, Printer, Search } from 'lucide-react';
import { formatMoney } from '@/lib/utils/format';
import { enqueueOfflineTx, loadAuthorizedCache, saveAuthorizedCache } from '@/lib/offline/idb';
import { ReceiptPreviewModal } from '@/components/receipts/ReceiptPreviewModal';

interface ReceptionData {
  kpis: {
    totalRooms: number;
    availableRooms: number;
    occupiedRooms: number;
    reservedRooms: number;
    maintenanceRooms: number;
    upcomingCheckIns: number;
    expectedCheckOuts: number;
    currentGuests: number;
    dailyAccommodationRevenue: number;
  };
  rooms: Array<{
    id: string;
    branch_id: string;
    room_number: string;
    category_name: string;
    price_per_night: number;
    status: string;
    description: string;
  }>;
  reservations: Array<{
    id: string;
    booking_ref: string;
    room_number: string;
    room_category: string;
    guest_name: string;
    guest_phone: string;
    check_in_date: string;
    check_out_date: string;
    nights: number;
    total_amount: number;
    amount_paid: number;
    balance_due: number;
    folio_id?: string | null;
    folio_total_charges?: number | null;
    folio_balance_due?: number | null;
    status: string;
    created_by_name: string | null;
    checked_in_by_name: string | null;
    checked_out_by_name: string | null;
  }>;
}

export function ReceptionPanel({
  currency,
  employeeName,
  branchId,
}: {
  currency: string;
  employeeName: string;
  branchId: string;
}) {
  const [data, setData] = useState<ReceptionData | null>(null);
  const [customerSearch, setCustomerSearch] = useState('');
  const [foundCustomers, setFoundCustomers] = useState<Array<{ id: string; full_name: string; email: string; phone: string }>>([]);
  const [selectedCustomerId, setSelectedCustomerId] = useState<string | null>(null);

  const today = new Date().toISOString().slice(0, 10);
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);

  const [form, setForm] = useState({
    roomId: '',
    guestName: '',
    guestPhone: '',
    guestEmail: '',
    checkInDate: today,
    checkOutDate: tomorrow,
    depositAmount: '',
    paymentMethod: 'cash',
    immediateCheckIn: true,
    notes: '',
  });
  const [feedback, setFeedback] = useState<{ ok: boolean; msg: string } | null>(null);
  const [receipt, setReceipt] = useState<ReceptionData['reservations'][0] | null>(null);

  const loadReception = useCallback(async () => {
    try {
      const res = await fetch(`/api/staff/reception?customerSearch=${encodeURIComponent(customerSearch)}`);
      if (res.ok) {
        const json = await res.json();
        setData(json);
        setFoundCustomers(json.customers || []);
        await saveAuthorizedCache(`reception_${branchId}`, json);
        if (!form.roomId && json.rooms?.length > 0) {
          const firstAvail = json.rooms.find((r: { status: string }) => r.status === 'available') || json.rooms[0];
          setForm((prev) => ({ ...prev, roomId: firstAvail.id }));
        }
      }
    } catch {
      const cached = await loadAuthorizedCache<ReceptionData>(`reception_${branchId}`);
      if (cached) setData(cached);
    }
  }, [branchId, customerSearch, form.roomId]);

  useEffect(() => {
    loadReception();
  }, [loadReception]);

  const handleCreateBooking = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);

    if (!navigator.onLine) {
      const clientTxId = `off-res-${crypto.randomUUID()}`;
      await enqueueOfflineTx({
        clientTxId,
        type: 'walk_in_reservation',
        label: `Walk-in Reservation (${form.guestName})`,
        createdAt: new Date().toISOString(),
        employeeName,
        status: 'pending',
        payload: {
          branchId,
          ...form,
          depositAmount: Number(form.depositAmount || 0),
        },
      });
      window.dispatchEvent(new Event('hos-offline-queue-updated'));
      setFeedback({ ok: true, msg: `Offline mode: reservation queued locally (${clientTxId}).` });
      return;
    }

    const res = await fetch('/api/staff/reception', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...form,
        customerId: selectedCustomerId,
        depositAmount: Number(form.depositAmount || 0),
      }),
    });
    const json = await res.json();
    if (!res.ok) {
      setFeedback({ ok: false, msg: json.error || 'Failed to create reservation' });
      return;
    }
    setFeedback({
      ok: true,
      msg: `Booking ${json.bookingRef} created (${json.nights} nights, Total: ${formatMoney(json.totalAmount, currency)}).`,
    });
    setForm((prev) => ({ ...prev, guestName: '', guestPhone: '', guestEmail: '', depositAmount: '', notes: '' }));
    setSelectedCustomerId(null);
    loadReception();
  };

  const handleAction = async (
    reservationId: string,
    action: 'check_in' | 'check_out' | 'cancel' | 'extend' | 'record_payment',
    extra?: Record<string, unknown>
  ) => {
    const res = await fetch(`/api/staff/reception/reservations/${reservationId}/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, ...extra }),
    });
    const json = await res.json();
    if (!res.ok) {
      setFeedback({ ok: false, msg: json.error || 'Action failed' });
      return;
    }
    setFeedback({ ok: true, msg: `Reservation updated (${json.status.replace('_', ' ')}).` });
    loadReception();
  };

  if (!data) {
    return <div className="p-6 text-sm text-[var(--text-secondary)]">Loading reception desk...</div>;
  }

  return (
    <div className="space-y-6">
      {/* Reception KPIs */}
      <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-5 gap-3">
        {[
          ['Total Rooms', data.kpis.totalRooms, 'text-[var(--text-primary)]'],
          ['Available', data.kpis.availableRooms, 'text-emerald-400'],
          ['Occupied', data.kpis.occupiedRooms, 'text-sky-400'],
          ['Reserved', data.kpis.reservedRooms, 'text-amber-400'],
          ['Today Accomm. Rev', formatMoney(data.kpis.dailyAccommodationRevenue, currency), 'text-emerald-400'],
        ].map(([label, val, cls]) => (
          <div key={String(label)} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
            <div className="text-[11px] text-[var(--text-secondary)]">{label}</div>
            <div className={`text-xl font-bold tabular-nums mt-1 ${cls}`}>{val}</div>
          </div>
        ))}
      </div>

      {feedback && (
        <div
          className={`rounded-xl border p-3.5 text-xs flex items-center gap-2 ${
            feedback.ok ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-400' : 'border-rose-500/40 bg-rose-500/10 text-rose-400'
          }`}
        >
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{feedback.msg}</span>
        </div>
      )}

      {/* Room Status Grid + Walk-In Form */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="lg:col-span-2 space-y-4">
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4">
            <h3 className="text-sm font-semibold flex items-center gap-2">
              <BedDouble className="w-4 h-4 text-sky-400" /> Live Room Board
            </h3>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              {data.rooms.map((rm) => (
                <div
                  key={rm.id}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 p-3 space-y-1.5"
                >
                  <div className="flex items-center justify-between">
                    <span className="font-bold text-sm">Room {rm.room_number}</span>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-semibold uppercase ${
                        rm.status === 'available'
                          ? 'bg-emerald-500/15 text-emerald-400'
                          : rm.status === 'occupied'
                          ? 'bg-sky-500/15 text-sky-400'
                          : rm.status === 'reserved'
                          ? 'bg-amber-500/15 text-amber-400'
                          : 'bg-rose-500/15 text-rose-400'
                      }`}
                    >
                      {rm.status}
                    </span>
                  </div>
                  <div className="text-[11px] text-[var(--text-secondary)]">{rm.category_name}</div>
                  <div className="text-xs font-semibold tabular-nums">
                    {formatMoney(rm.price_per_night, currency)}/night
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Reservations Table */}
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 overflow-x-auto">
            <h3 className="text-sm font-semibold">Reservations & Current Guests</h3>
            <table className="w-full text-xs text-left">
              <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                <tr>
                  <th className="py-2 pr-3">Ref / Room</th>
                  <th className="py-2 pr-3">Guest</th>
                  <th className="py-2 pr-3">Dates</th>
                  <th className="py-2 pr-3">Paid / Total</th>
                  <th className="py-2 pr-3">Status</th>
                  <th className="py-2">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {data.reservations.map((r) => (
                  <tr key={r.id}>
                    <td className="py-2.5 pr-3">
                      <div className="font-mono font-bold text-sky-400">{r.booking_ref}</div>
                      <div className="text-[11px] text-[var(--text-secondary)]">Room {r.room_number}</div>
                    </td>
                    <td className="py-2.5 pr-3">
                      <div className="font-medium">{r.guest_name}</div>
                      <div className="text-[11px] text-[var(--text-secondary)]">{r.guest_phone}</div>
                    </td>
                    <td className="py-2.5 pr-3">
                      <div>{r.check_in_date} → {r.check_out_date}</div>
                      <div className="text-[11px] text-[var(--text-secondary)]">{r.nights} night(s)</div>
                    </td>
                    <td className="py-2.5 pr-3 tabular-nums">
                      <div>Accom: {formatMoney(r.amount_paid, currency)} / {formatMoney(r.total_amount, currency)}</div>
                      {(r.folio_balance_due ?? r.balance_due) > 0 && (
                        <div className="text-amber-400 font-semibold">
                          Master Folio Due: {formatMoney(Number(r.folio_balance_due ?? r.balance_due), currency)}
                        </div>
                      )}
                    </td>
                    <td className="py-2.5 pr-3">
                      <span className="px-2 py-0.5 rounded-full bg-[var(--bg-elevated)] text-[10px] font-semibold uppercase">
                        {r.status.replace('_', ' ')}
                      </span>
                    </td>
                    <td className="py-2.5">
                      <div className="flex flex-wrap gap-1.5">
                        {r.status === 'confirmed' && (
                          <button
                            type="button"
                            onClick={() => handleAction(r.id, 'check_in')}
                            className="inline-flex items-center gap-1 rounded-lg bg-sky-600 text-white px-2 py-1 text-[11px]"
                          >
                            <LogIn className="w-3 h-3" /> Check In
                          </button>
                        )}
                        {r.status === 'checked_in' && (
                          <button
                            type="button"
                            onClick={() =>
                              handleAction(r.id, 'check_out', {
                                paymentAmount: r.balance_due > 0 ? r.balance_due : 0,
                                paymentMethod: 'cash',
                              })
                            }
                            className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 text-white px-2 py-1 text-[11px]"
                          >
                            <LogOut className="w-3 h-3" /> Check Out
                          </button>
                        )}
                        {r.balance_due > 0 && r.status !== 'cancelled' && (
                          <button
                            type="button"
                            onClick={() => {
                              const amt = window.prompt('Enter payment amount:', String(r.balance_due));
                              if (amt && Number(amt) > 0) {
                                handleAction(r.id, 'record_payment', { paymentAmount: Number(amt), paymentMethod: 'cash' });
                              }
                            }}
                            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] px-2 py-1 text-[11px]"
                          >
                            <CreditCard className="w-3 h-3" /> Pay
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => setReceipt(r)}
                          className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] px-2 py-1 text-[11px]"
                        >
                          <Printer className="w-3 h-3" /> Receipt
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        {/* Walk-in & New Reservation Form */}
        <form
          onSubmit={handleCreateBooking}
          className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3.5 h-fit text-xs"
        >
          <h3 className="text-sm font-semibold flex items-center gap-2">
            <CalendarPlus className="w-4 h-4 text-emerald-400" /> New Walk-In / Reservation
          </h3>

          <div>
            <label className="block text-[var(--text-secondary)] mb-1">Search Existing Guest</label>
            <div className="relative">
              <Search className="w-3.5 h-3.5 absolute left-3 top-2.5 text-[var(--text-secondary)]" />
              <input
                value={customerSearch}
                onChange={(e) => setCustomerSearch(e.target.value)}
                placeholder="Search guest name, email, phone..."
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] pl-8 pr-3 py-2"
              />
            </div>
            {foundCustomers.length > 0 && (
              <div className="mt-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] divide-y divide-[var(--border-subtle)]">
                {foundCustomers.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => {
                      setSelectedCustomerId(c.id);
                      setForm((p) => ({ ...p, guestName: c.full_name, guestEmail: c.email, guestPhone: c.phone }));
                      setCustomerSearch('');
                      setFoundCustomers([]);
                    }}
                    className="w-full text-left px-3 py-1.5 hover:bg-sky-500/10"
                  >
                    <strong>{c.full_name}</strong> ({c.email})
                  </button>
                ))}
              </div>
            )}
          </div>

          <div>
            <label className="block text-[var(--text-secondary)] mb-1">Select Room *</label>
            <select
              required
              value={form.roomId}
              onChange={(e) => setForm((p) => ({ ...p, roomId: e.target.value }))}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            >
              {data.rooms.map((r) => (
                <option key={r.id} value={r.id}>
                  Room {r.room_number} ({r.category_name}) — {formatMoney(r.price_per_night, currency)}/n [{r.status}]
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-[var(--text-secondary)] mb-1">Guest Full Name *</label>
            <input
              required
              value={form.guestName}
              onChange={(e) => setForm((p) => ({ ...p, guestName: e.target.value }))}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
          </div>

          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="block text-[var(--text-secondary)] mb-1">Phone</label>
              <input
                value={form.guestPhone}
                onChange={(e) => setForm((p) => ({ ...p, guestPhone: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
            </div>
            <div>
              <label className="block text-[var(--text-secondary)] mb-1">Email</label>
              <input
                type="email"
                value={form.guestEmail}
                onChange={(e) => setForm((p) => ({ ...p, guestEmail: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="block text-[var(--text-secondary)] mb-1">Check-In</label>
              <input
                type="date"
                value={form.checkInDate}
                onChange={(e) => setForm((p) => ({ ...p, checkInDate: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
            </div>
            <div>
              <label className="block text-[var(--text-secondary)] mb-1">Check-Out</label>
              <input
                type="date"
                value={form.checkOutDate}
                onChange={(e) => setForm((p) => ({ ...p, checkOutDate: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="block text-[var(--text-secondary)] mb-1">Deposit Paid</label>
              <input
                type="number"
                min="0"
                step="0.01"
                value={form.depositAmount}
                onChange={(e) => setForm((p) => ({ ...p, depositAmount: e.target.value }))}
                placeholder="0.00"
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
            </div>
            <div>
              <label className="block text-[var(--text-secondary)] mb-1">Payment Method</label>
              <select
                value={form.paymentMethod}
                onChange={(e) => setForm((p) => ({ ...p, paymentMethod: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              >
                <option value="cash">Cash</option>
                <option value="pos_card">POS / Card</option>
                <option value="bank_transfer">Bank Transfer</option>
              </select>
            </div>
          </div>

          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={form.immediateCheckIn}
              onChange={(e) => setForm((p) => ({ ...p, immediateCheckIn: e.target.checked }))}
            />
            <span>Immediate Check-In (Walk-in arrival)</span>
          </label>

          <button
            type="submit"
            className="w-full rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white py-2.5 font-semibold"
          >
            Record Booking & Issue Receipt
          </button>
        </form>
      </div>

      {receipt &&
        (receipt.folio_id ? (
          <ReceiptPreviewModal folioId={receipt.folio_id} onClose={() => setReceipt(null)} />
        ) : (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={() => setReceipt(null)}>
            <div className="w-full max-w-md rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 space-y-3 text-xs" onClick={(e) => e.stopPropagation()}>
              <h3 className="text-base font-bold">Reception Folio — {receipt.booking_ref}</h3>
              <div className="space-y-1.5 border-y border-[var(--border-subtle)] py-3">
                <div>Guest: <strong>{receipt.guest_name}</strong></div>
                <div>Room: <strong>Room {receipt.room_number} ({receipt.room_category})</strong></div>
                <div>Dates: <strong>{receipt.check_in_date} → {receipt.check_out_date} ({receipt.nights} nights)</strong></div>
                <div>Total Charges: <strong>{formatMoney(receipt.total_amount, currency)}</strong></div>
                <div>Amount Paid: <strong>{formatMoney(receipt.amount_paid, currency)}</strong></div>
                <div>Balance Due: <strong>{formatMoney(receipt.balance_due, currency)}</strong></div>
                <div>Recorded By: <strong>{receipt.created_by_name || employeeName}</strong></div>
              </div>
              <div className="flex justify-end gap-2 no-print">
                <button type="button" onClick={() => window.print()} className="px-3 py-1.5 rounded-lg bg-sky-600 text-white font-semibold">
                  Print
                </button>
                <button type="button" onClick={() => setReceipt(null)} className="px-3 py-1.5 rounded-lg border border-[var(--border-subtle)]">
                  Close
                </button>
              </div>
            </div>
          </div>
        ))}
    </div>
  );
}
