'use client';

import React, { useCallback, useEffect, useState } from 'react';
import {
  BedDouble,
  CalendarPlus,
  CheckCircle2,
  CreditCard,
  Eye,
  LogIn,
  LogOut,
  Printer,
  Search,
  ShieldCheck,
  Trash2,
  UserCheck,
} from 'lucide-react';
import { formatMoney } from '@/lib/utils/format';
import { enqueueOfflineTx, loadAuthorizedCache, saveAuthorizedCache } from '@/lib/offline/idb';
import { ReceiptPreviewModal } from '@/components/receipts/ReceiptPreviewModal';
import { GuestRegistrationFormSection } from '@/components/booking/GuestRegistrationFormSection';
import {
  createEmptyGuestRegistrationValue,
  GUEST_ID_TYPE_OPTIONS,
  GuestIdType,
  GuestRegistrationConfig,
  GuestRegistrationFormValue,
} from '@/lib/domain/guest-registration-types';

interface ReceptionReservation {
  id: string;
  booking_ref: string;
  room_number: string;
  room_category: string;
  guest_name: string;
  guest_phone: string;
  guest_email?: string;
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
  registration_id?: string | null;
  has_id_on_file?: boolean;
  guest_address?: string;
  guest_city?: string;
  guest_state_region?: string;
  guest_country?: string;
  guest_nationality?: string;
  guest_dob?: string;
  guest_gender?: string;
  guest_id_type?: string;
  guest_id_masked?: string;
  guest_id_issuing_country?: string;
  guest_id_expiry_date?: string;
  guest_id_verified_at?: string | null;
  guest_has_document_image?: number;
}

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
  reservations: ReceptionReservation[];
  guestRegistrationConfig?: GuestRegistrationConfig;
  permissions?: {
    canViewCustomerDetails: boolean;
    canViewGuestId: boolean;
    canManageGuestId: boolean;
    canManageCustomers: boolean;
  };
}

interface FoundCustomerRow {
  id: string;
  full_name: string;
  email: string;
  phone: string;
  address?: string;
  city?: string;
  state_region?: string;
  country?: string;
  nationality?: string;
  date_of_birth?: string;
  gender?: string;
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
  const [foundCustomers, setFoundCustomers] = useState<FoundCustomerRow[]>([]);
  const [selectedCustomerId, setSelectedCustomerId] = useState<string | null>(null);
  const [returningBanner, setReturningBanner] = useState<string | null>(null);

  const today = new Date().toISOString().slice(0, 10);
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);

  const [form, setForm] = useState({
    roomId: '',
    checkInDate: today,
    checkOutDate: tomorrow,
    depositAmount: '',
    paymentMethod: 'cash',
    immediateCheckIn: true,
    notes: '',
  });
  const [guestForm, setGuestForm] = useState<GuestRegistrationFormValue>(() => createEmptyGuestRegistrationValue());
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [feedback, setFeedback] = useState<{ ok: boolean; msg: string } | null>(null);
  const [receipt, setReceipt] = useState<ReceptionReservation | null>(null);

  // Guest Profile & ID Modal State
  const [activeGuestRes, setActiveGuestRes] = useState<ReceptionReservation | null>(null);
  const [revealedIdNumber, setRevealedIdNumber] = useState<string | null>(null);
  const [signedDocUrl, setSignedDocUrl] = useState<string | null>(null);
  const [idModalError, setIdModalError] = useState<string | null>(null);
  const [guestEditForm, setGuestEditForm] = useState({
    fullName: '',
    phone: '',
    email: '',
    address: '',
    city: '',
    stateRegion: '',
    country: '',
    nationality: '',
    dateOfBirth: '',
    gender: '',
    idType: '' as GuestIdType,
    idNumber: '',
    idIssuingCountry: '',
    idExpiryDate: '',
  });
  const [savingGuestModal, setSavingGuestModal] = useState(false);

  const [debouncedCustomerSearch, setDebouncedCustomerSearch] = useState('');

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedCustomerSearch(customerSearch), 300);
    return () => clearTimeout(timer);
  }, [customerSearch]);

  const loadReception = useCallback(async () => {
    try {
      const res = await fetch(`/api/staff/reception?customerSearch=${encodeURIComponent(debouncedCustomerSearch)}`);
      if (res.ok) {
        const json = await res.json();
        setData(json);
        setFoundCustomers(json.customers || []);
        await saveAuthorizedCache(`reception_${branchId}`, json);
        if (json.rooms?.length > 0) {
          const firstAvail = json.rooms.find((r: { status: string }) => r.status === 'available') || json.rooms[0];
          setForm((prev) => (prev.roomId ? prev : { ...prev, roomId: firstAvail.id }));
        }
      }
    } catch {
      const cached = await loadAuthorizedCache<ReceptionData>(`reception_${branchId}`);
      if (cached) setData(cached);
    }
  }, [branchId, debouncedCustomerSearch]);

  useEffect(() => {
    loadReception();
  }, [loadReception]);

  const handleCreateBooking = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);
    setFieldErrors({});

    const payload = {
      ...form,
      customerId: selectedCustomerId,
      guestName: guestForm.fullName,
      guestPhone: guestForm.phone,
      guestEmail: guestForm.email,
      guestAddress: guestForm.address,
      guestCity: guestForm.city,
      guestStateRegion: guestForm.stateRegion,
      guestCountry: guestForm.country,
      guestNationality: guestForm.nationality,
      guestDateOfBirth: guestForm.dateOfBirth,
      guestGender: guestForm.gender,
      idType: guestForm.idType,
      idNumber: guestForm.idNumber,
      idIssuingCountry: guestForm.idIssuingCountry,
      idExpiryDate: guestForm.idExpiryDate,
      idDocumentDataUrl: guestForm.idDocumentDataUrl,
      privacyConsent: guestForm.privacyConsent || true,
      depositAmount: Number(form.depositAmount || 0),
    };

    if (!navigator.onLine) {
      const clientTxId = `off-res-${crypto.randomUUID()}`;
      await enqueueOfflineTx({
        clientTxId,
        type: 'walk_in_reservation',
        label: `Walk-in Reservation (${guestForm.fullName})`,
        createdAt: new Date().toISOString(),
        employeeName,
        status: 'pending',
        payload: { branchId, ...payload },
      });
      window.dispatchEvent(new Event('hos-offline-queue-updated'));
      setFeedback({ ok: true, msg: `Offline mode: reservation queued locally (${clientTxId}).` });
      return;
    }

    const res = await fetch('/api/staff/reception', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const json = await res.json();
    if (!res.ok) {
      setFieldErrors(json.fieldErrors || {});
      setFeedback({ ok: false, msg: json.error || 'Failed to create reservation' });
      return;
    }
    setFeedback({
      ok: true,
      msg: `Booking ${json.bookingRef} created (${json.nights} nights, Total: ${formatMoney(json.totalAmount, currency)}).`,
    });
    setForm((prev) => ({ ...prev, depositAmount: '', notes: '' }));
    setGuestForm(createEmptyGuestRegistrationValue());
    setSelectedCustomerId(null);
    setReturningBanner(null);
    loadReception();
  };

  const openGuestDrawer = (r: ReceptionReservation) => {
    setActiveGuestRes(r);
    setRevealedIdNumber(null);
    setSignedDocUrl(null);
    setIdModalError(null);
    setGuestEditForm({
      fullName: r.guest_name || '',
      phone: r.guest_phone || '',
      email: r.guest_email || '',
      address: r.guest_address || '',
      city: r.guest_city || '',
      stateRegion: r.guest_state_region || '',
      country: r.guest_country || '',
      nationality: r.guest_nationality || '',
      dateOfBirth: r.guest_dob || '',
      gender: r.guest_gender || '',
      idType: (r.guest_id_type || '') as GuestIdType,
      idNumber: '',
      idIssuingCountry: r.guest_id_issuing_country || '',
      idExpiryDate: r.guest_id_expiry_date || '',
    });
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
      if (json.code === 'GUEST_ID_REQUIRED_AT_CHECKIN') {
        const targetRes = data?.reservations.find((r) => r.id === reservationId);
        if (targetRes) openGuestDrawer(targetRes);
      }
      setFeedback({ ok: false, msg: json.error || 'Action failed' });
      return;
    }
    setFeedback({ ok: true, msg: `Reservation updated (${json.status.replace('_', ' ')}).` });
    loadReception();
  };

  const handleRevealId = async () => {
    if (!activeGuestRes?.registration_id) return;
    setIdModalError(null);
    const res = await fetch(`/api/staff/reception/guest-id/${activeGuestRes.registration_id}`);
    const json = await res.json();
    if (!res.ok) {
      setIdModalError(json.error || 'Unable to access guest identification details');
      return;
    }
    setRevealedIdNumber(json.registration?.idNumber || '(No ID number recorded)');
    setSignedDocUrl(json.registration?.signedDocumentUrl || null);
  };

  const handleOpenSignedDoc = async () => {
    if (!activeGuestRes?.registration_id) return;
    if (signedDocUrl) {
      window.open(signedDocUrl, '_blank', 'noopener,noreferrer');
      return;
    }
    setIdModalError(null);
    const res = await fetch(`/api/staff/reception/guest-id/${activeGuestRes.registration_id}`);
    const json = await res.json();
    if (!res.ok) {
      setIdModalError(json.error || 'Unable to generate temporary document link');
      return;
    }
    const url = json.registration?.signedDocumentUrl;
    if (url) {
      setSignedDocUrl(url);
      window.open(url, '_blank', 'noopener,noreferrer');
    } else {
      setIdModalError('No active ID document image on file');
    }
  };

  const handleSaveGuestUpdate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeGuestRes) return;
    const regTarget = activeGuestRes.registration_id || activeGuestRes.id;
    setSavingGuestModal(true);
    setIdModalError(null);
    try {
      const res = await fetch(`/api/staff/reception/guest-id/${regTarget}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fullName: guestEditForm.fullName,
          phone: guestEditForm.phone,
          email: guestEditForm.email,
          address: guestEditForm.address,
          city: guestEditForm.city,
          stateRegion: guestEditForm.stateRegion,
          country: guestEditForm.country,
          nationality: guestEditForm.nationality,
          dateOfBirth: guestEditForm.dateOfBirth,
          gender: guestEditForm.gender,
          ...(guestEditForm.idType ? { idType: guestEditForm.idType } : {}),
          ...(guestEditForm.idNumber ? { idNumber: guestEditForm.idNumber } : {}),
          ...(guestEditForm.idIssuingCountry ? { idIssuingCountry: guestEditForm.idIssuingCountry } : {}),
          ...(guestEditForm.idExpiryDate ? { idExpiryDate: guestEditForm.idExpiryDate } : {}),
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        setIdModalError(json.error || 'Failed to update guest details');
        return;
      }
      setFeedback({ ok: true, msg: `Updated guest registration for ${guestEditForm.fullName}.` });
      setActiveGuestRes(null);
      loadReception();
    } finally {
      setSavingGuestModal(false);
    }
  };

  const handlePurgeGuestId = async () => {
    if (!activeGuestRes?.registration_id) return;
    if (!window.confirm('Permanently delete stored ID number and document image for this reservation?')) return;
    const res = await fetch(`/api/staff/reception/guest-id/${activeGuestRes.registration_id}`, {
      method: 'DELETE',
    });
    if (res.ok) {
      setFeedback({ ok: true, msg: 'Guest identification record purged.' });
      setActiveGuestRes(null);
      loadReception();
    }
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

          {/* Reservations & Current Guests — Mobile Cards + Desktop Table */}
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 sm:p-5 space-y-3">
            <h3 className="text-sm font-semibold">Reservations & Current Guests</h3>
            <div className="md:hidden space-y-2.5 text-xs">
              {data.reservations.map((r) => (
                <div key={r.id} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-3 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <span className="font-mono font-bold text-sky-400">{r.booking_ref}</span>
                      <span className="text-[11px] text-[var(--text-secondary)]"> • Room {r.room_number}</span>
                    </div>
                    <span className="px-2 py-0.5 rounded-full bg-[var(--bg-surface)] text-[10px] font-semibold uppercase">
                      {r.status.replace('_', ' ')}
                    </span>
                  </div>
                  <div>
                    <div className="font-semibold flex items-center gap-1.5">
                      <span>{r.guest_name}</span>
                      {r.has_id_on_file && (
                        <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-400 text-[9px] font-semibold">
                          ID On File
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-[var(--text-secondary)]">
                      {r.guest_phone} • {r.check_in_date} → {r.check_out_date} ({r.nights}n)
                    </div>
                  </div>
                  <div className="text-[11px] tabular-nums">
                    Accom: {formatMoney(r.amount_paid, currency)} / {formatMoney(r.total_amount, currency)}
                    {(r.folio_balance_due ?? r.balance_due) > 0 && (
                      <div className="text-amber-400 font-semibold">
                        Master Folio Due: {formatMoney(Number(r.folio_balance_due ?? r.balance_due), currency)}
                      </div>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {r.status === 'confirmed' && (
                      <button type="button" onClick={() => handleAction(r.id, 'check_in')} className="inline-flex items-center gap-1 rounded-lg bg-sky-600 text-white px-2.5 py-1.5 text-[11px] font-semibold">
                        <LogIn className="w-3 h-3" /> Check In
                      </button>
                    )}
                    {r.status === 'checked_in' && (
                      <button
                        type="button"
                        onClick={() => handleAction(r.id, 'check_out', { paymentAmount: r.balance_due > 0 ? r.balance_due : 0, paymentMethod: 'cash' })}
                        className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 text-white px-2.5 py-1.5 text-[11px] font-semibold"
                      >
                        <LogOut className="w-3 h-3" /> Check Out
                      </button>
                    )}
                    {data.permissions?.canViewCustomerDetails && (
                      <button
                        type="button"
                        onClick={() => openGuestDrawer(r)}
                        className="inline-flex items-center gap-1 rounded-lg border border-sky-500/30 text-sky-300 px-2.5 py-1.5 text-[11px]"
                      >
                        <UserCheck className="w-3 h-3" /> Guest / ID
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
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] px-2.5 py-1.5 text-[11px]"
                      >
                        <CreditCard className="w-3 h-3" /> Pay
                      </button>
                    )}
                    <button type="button" onClick={() => setReceipt(r)} className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] px-2.5 py-1.5 text-[11px]">
                      <Printer className="w-3 h-3" /> Receipt
                    </button>
                  </div>
                </div>
              ))}
            </div>
            <div className="hidden md:block overflow-x-auto">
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
                        <div className="font-medium flex items-center gap-1.5">
                          <span>{r.guest_name}</span>
                          {r.has_id_on_file && (
                            <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-400 text-[9px] font-semibold">
                              ID
                            </span>
                          )}
                        </div>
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
                          {data.permissions?.canViewCustomerDetails && (
                            <button
                              type="button"
                              onClick={() => openGuestDrawer(r)}
                              className="inline-flex items-center gap-1 rounded-lg border border-sky-500/30 text-sky-300 px-2 py-1 text-[11px]"
                            >
                              <UserCheck className="w-3 h-3" /> Guest / ID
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
        </div>

        {/* Walk-in & New Reservation Form */}
        <form
          onSubmit={handleCreateBooking}
          className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3.5 h-fit text-xs"
        >
          <h3 className="text-sm font-semibold flex items-center gap-2">
            <CalendarPlus className="w-4 h-4 text-emerald-400" /> New Walk-In / Reservation
          </h3>

          {data.permissions?.canViewCustomerDetails && (
            <div>
              <label className="block text-[var(--text-secondary)] mb-1">Returning Guest Lookup (Phone / Name)</label>
              <div className="relative">
                <Search className="w-3.5 h-3.5 absolute left-3 top-2.5 text-[var(--text-secondary)]" />
                <input
                  value={customerSearch}
                  onChange={(e) => setCustomerSearch(e.target.value)}
                  placeholder="Search phone number, name, or email..."
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] pl-8 pr-3 py-2"
                />
              </div>
              {foundCustomers.length > 0 && (
                <div className="mt-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] divide-y divide-[var(--border-subtle)] max-h-40 overflow-y-auto">
                  {foundCustomers.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => {
                        setSelectedCustomerId(c.id);
                        setGuestForm((p) => ({
                          ...p,
                          fullName: c.full_name || '',
                          phone: c.phone || '',
                          email: c.email || '',
                          address: c.address || '',
                          city: c.city || '',
                          stateRegion: c.state_region || '',
                          country: c.country || '',
                          nationality: c.nationality || '',
                          dateOfBirth: c.date_of_birth || '',
                          gender: c.gender || '',
                        }));
                        setReturningBanner(`Linked existing profile: ${c.full_name} (${c.phone})`);
                        setCustomerSearch('');
                        setFoundCustomers([]);
                      }}
                      className="w-full text-left px-3 py-2 hover:bg-sky-500/10"
                    >
                      <div className="font-semibold">{c.full_name}</div>
                      <div className="text-[11px] text-[var(--text-secondary)]">{c.phone} {c.email ? `• ${c.email}` : ''}</div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          <div>
            <label className="block text-[var(--text-secondary)] mb-1">Select Room *</label>
            <select
              required
              value={form.roomId}
              onChange={(e) => setForm((p) => ({ ...p, roomId: e.target.value }))}
              className="w-full min-h-[44px] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            >
              {data.rooms.map((r) => (
                <option key={r.id} value={r.id}>
                  Room {r.room_number} ({r.category_name}) — {formatMoney(r.price_per_night, currency)}/n [{r.status}]
                </option>
              ))}
            </select>
          </div>

          <GuestRegistrationFormSection
            value={guestForm}
            onChange={setGuestForm}
            config={data.guestRegistrationConfig}
            stage={form.immediateCheckIn ? 'checkin' : 'booking'}
            checkInDate={form.checkInDate}
            compact
            fieldErrors={fieldErrors}
            returningBanner={returningBanner}
          />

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
            className="w-full min-h-[44px] rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white py-2.5 font-semibold"
          >
            Record Booking & Issue Receipt
          </button>
        </form>
      </div>

      {/* Authorized Guest Profile & Identification Modal */}
      {activeGuestRes && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-3 sm:p-4"
          onClick={() => setActiveGuestRes(null)}
        >
          <form
            onSubmit={handleSaveGuestUpdate}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-lg max-h-[90vh] overflow-y-auto rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4 text-xs"
          >
            <div className="flex items-start justify-between gap-2">
              <div>
                <h3 className="text-base font-bold flex items-center gap-2">
                  <ShieldCheck className="w-4 h-4 text-sky-400" />
                  Guest Profile — {activeGuestRes.booking_ref}
                </h3>
                <p className="text-[11px] text-[var(--text-secondary)]">
                  Room {activeGuestRes.room_number} • {activeGuestRes.check_in_date} → {activeGuestRes.check_out_date}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setActiveGuestRes(null)}
                className="px-2.5 py-1 rounded-lg border border-[var(--border-subtle)]"
              >
                Close
              </button>
            </div>

            {idModalError && (
              <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-2.5 text-rose-300">
                {idModalError}
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-[var(--text-secondary)] mb-1">Full Name *</label>
                <input
                  required
                  value={guestEditForm.fullName}
                  onChange={(e) => setGuestEditForm((p) => ({ ...p, fullName: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-[var(--text-secondary)] mb-1">Phone Number *</label>
                <input
                  required
                  value={guestEditForm.phone}
                  onChange={(e) => setGuestEditForm((p) => ({ ...p, phone: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-[var(--text-secondary)] mb-1">Email</label>
                <input
                  value={guestEditForm.email}
                  onChange={(e) => setGuestEditForm((p) => ({ ...p, email: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-[var(--text-secondary)] mb-1">Nationality</label>
                <input
                  value={guestEditForm.nationality}
                  onChange={(e) => setGuestEditForm((p) => ({ ...p, nationality: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
              <div className="sm:col-span-2">
                <label className="block text-[var(--text-secondary)] mb-1">Residential Address</label>
                <input
                  value={guestEditForm.address}
                  onChange={(e) => setGuestEditForm((p) => ({ ...p, address: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-[var(--text-secondary)] mb-1">City</label>
                <input
                  value={guestEditForm.city}
                  onChange={(e) => setGuestEditForm((p) => ({ ...p, city: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-[var(--text-secondary)] mb-1">Country of Residence</label>
                <input
                  value={guestEditForm.country}
                  onChange={(e) => setGuestEditForm((p) => ({ ...p, country: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
            </div>

            {data.permissions?.canViewGuestId && (
              <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-3 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-bold text-amber-300">Identification Verification (Permission & Audit Logged)</span>
                  {activeGuestRes.guest_id_masked && activeGuestRes.registration_id && (
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={handleRevealId}
                        className="inline-flex items-center gap-1 rounded-lg bg-amber-500/20 text-amber-200 px-2.5 py-1 font-semibold"
                      >
                        <Eye className="w-3.5 h-3.5" /> Reveal ID ({activeGuestRes.guest_id_masked})
                      </button>
                      {Boolean(activeGuestRes.guest_has_document_image) && (
                        <button
                          type="button"
                          onClick={handleOpenSignedDoc}
                          className="rounded-lg border border-amber-500/30 px-2.5 py-1 text-amber-200 hover:bg-amber-500/10"
                        >
                          View Document (120s Signed URL)
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {revealedIdNumber && (
                  <div className="rounded-lg bg-[var(--bg-app)] border border-emerald-500/30 px-3 py-2 font-mono text-emerald-300">
                    Decrypted ID: <strong>{revealedIdNumber}</strong>
                  </div>
                )}

                {data.permissions?.canManageGuestId && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <select
                      value={guestEditForm.idType}
                      onChange={(e) => setGuestEditForm((p) => ({ ...p, idType: e.target.value as GuestIdType }))}
                      className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
                    >
                      <option value="">Select ID Type...</option>
                      {GUEST_ID_TYPE_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                    <input
                      value={guestEditForm.idNumber}
                      onChange={(e) => setGuestEditForm((p) => ({ ...p, idNumber: e.target.value }))}
                      placeholder="Enter new/updated ID number"
                      className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
                    />
                    <input
                      value={guestEditForm.idIssuingCountry}
                      onChange={(e) => setGuestEditForm((p) => ({ ...p, idIssuingCountry: e.target.value }))}
                      placeholder="Issuing country"
                      className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
                    />
                    <input
                      type="date"
                      value={guestEditForm.idExpiryDate}
                      onChange={(e) => setGuestEditForm((p) => ({ ...p, idExpiryDate: e.target.value }))}
                      className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
                    />
                  </div>
                )}
              </div>
            )}

            <div className="flex flex-wrap justify-between gap-2 pt-1">
              {data.permissions?.canManageGuestId && activeGuestRes.has_id_on_file && (
                <button
                  type="button"
                  onClick={handlePurgeGuestId}
                  className="inline-flex items-center gap-1 rounded-xl border border-rose-500/40 text-rose-300 px-3 py-2"
                >
                  <Trash2 className="w-3.5 h-3.5" /> Purge Stored ID
                </button>
              )}
              <div className="flex gap-2 ml-auto">
                <button
                  type="button"
                  onClick={() => setActiveGuestRes(null)}
                  className="px-4 py-2 rounded-xl border border-[var(--border-subtle)]"
                >
                  Cancel
                </button>
                {data.permissions?.canManageCustomers && (
                  <button
                    type="submit"
                    disabled={savingGuestModal}
                    className="px-4 py-2 rounded-xl bg-sky-600 hover:bg-sky-500 text-white font-semibold"
                  >
                    {savingGuestModal ? 'Saving...' : 'Save Guest Profile'}
                  </button>
                )}
              </div>
            </div>
          </form>
        </div>
      )}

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
