'use client';

import React, { useCallback, useEffect, useState } from 'react';
import dynamic from 'next/dynamic';
import { useRouter } from 'next/navigation';
import {
  Activity,
  CreditCard,
  DollarSign,
  FileText,
  Printer,
  Radio,
  Receipt,
  RefreshCw,
  Search,
  Wallet,
} from 'lucide-react';
import { PortalShell, NavItem } from '@/components/ui/PortalShell';
import { BrandLoadingScreen } from '@/components/ui/BrandLoadingScreen';
import { PanelSkeleton } from '@/components/ui/PanelSkeleton';
import { clearSensitiveOfflineCache, loadAuthorizedCache, saveAuthorizedCache } from '@/lib/offline/idb';
import { subscribeRealtimeChannels } from '@/lib/events/realtime-client';
import { checkClientAuthMe, confirmSessionStillAuthenticated } from '@/lib/auth/client-session';
import { resolveAuthorizedPortalPath, type ClientSessionPolicy } from '@/lib/auth/session-config';
import { formatMoney } from '@/lib/utils/format';

const ReceiptPreviewModal = dynamic(() => import('@/components/receipts/ReceiptPreviewModal').then((m) => m.ReceiptPreviewModal));
const DeviceSessionsPanel = dynamic(() => import('@/components/ui/DeviceSessionsPanel').then((m) => m.DeviceSessionsPanel), { loading: () => <PanelSkeleton /> });

interface AccountantDashboardData {
  business: { id: string; name: string; currency: string; logo_url?: string };
  session: { fullName: string; role: string; permissions: string[] };
  kpis: {
    totalReceivedToday: number;
    roomRevenueReceived: number;
    kitchenCharges: number;
    barCharges: number;
    restaurantCharges: number;
    totalOutstandingBills: number;
    totalPaidTransactions: number;
    totalUnpaidTransactions: number;
    totalPartialPayments: number;
    totalRefunds: number;
    totalCashReceived: number;
    totalBankTransfers: number;
    totalPosCardPayments: number;
    totalOnlinePayments: number;
  };
  transactionsFeed: Array<Record<string, unknown>>;
  folios: Array<Record<string, unknown>>;
  payments: Array<Record<string, unknown>>;
  pendingTransfers?: Array<Record<string, unknown>>;
  bankAccounts?: Array<Record<string, unknown>>;
  closingReports: Array<Record<string, unknown>>;
  filters: {
    branches: Array<{ id: string; name: string; city: string }>;
    departments: Array<{ id: string; name: string; type: string }>;
    employees: Array<{ id: string; full_name: string; role: string }>;
  };
}

export default function AccountantPortalPage() {
  const router = useRouter();
  const [activeTab, setActiveTab] = useState('feed');
  const [data, setData] = useState<AccountantDashboardData | null>(null);
  const [sessionUserId, setSessionUserId] = useState<string | null>(null);
  const [sessionPolicy, setSessionPolicy] = useState<ClientSessionPolicy | null>(null);
  const [sseConnected, setSseConnected] = useState(false);
  const [liveBanner, setLiveBanner] = useState<string | null>(null);

  // Filters
  const [filters, setFilters] = useState({
    q: '',
    branchId: '',
    departmentId: '',
    employeeUserId: '',
    paymentStatus: '',
    paymentMethod: '',
    gateway: '',
    dateFrom: '',
    dateTo: '',
  });
  const [debouncedQuery, setDebouncedQuery] = useState('');

  useEffect(() => {
    const t = setTimeout(() => setDebouncedQuery(filters.q), 300);
    return () => clearTimeout(t);
  }, [filters.q]);

  // Payment Collection Modal State
  const [selectedFolioId, setSelectedFolioId] = useState<string | null>(null);
  const [selectedFolioDetails, setSelectedFolioDetails] = useState<{
    folio: Record<string, unknown>;
    charges: Array<Record<string, unknown>>;
    payments: Array<Record<string, unknown>>;
  } | null>(null);
  const [splitPayments, setSplitPayments] = useState<Array<{ method: 'cash' | 'bank_transfer' | 'pos_card' | 'paystack'; amount: string; providerRef: string }>>([
    { method: 'cash', amount: '', providerRef: '' },
  ]);
  const [selectedChargeId, setSelectedChargeId] = useState<string>('');
  const [discountAmount, setDiscountAmount] = useState('0');
  const [payNotes, setPayNotes] = useState('');
  const [payFeedback, setPayFeedback] = useState<{ ok: boolean; msg: string } | null>(null);
  const [receiptFolioId, setReceiptFolioId] = useState<string | null>(null);

  const loadDashboard = useCallback(async () => {
    try {
      const authCheck = await checkClientAuthMe();
      if (authCheck.status === 'unauthenticated') {
        await clearSensitiveOfflineCache();
        router.push('/staff/login?next=/accountant');
        return;
      }
      if (authCheck.status === 'transient_error') {
        const cached = await loadAuthorizedCache<AccountantDashboardData>('accountant_dashboard_latest');
        if (cached) setData(cached);
        return;
      }
      if (authCheck.user.mustChangePassword) {
        router.replace('/change-password');
        return;
      }
      const userPerms = Array.isArray(authCheck.user.permissions) ? authCheck.user.permissions.map(String) : [];
      if (
        authCheck.user.portalType === 'customer' ||
        authCheck.user.portalType === 'platform_admin' ||
        (authCheck.user.portalType !== 'ceo' &&
          !userPerms.includes('accountant.portal') &&
          !userPerms.includes('accounting.manage'))
      ) {
        router.replace(resolveAuthorizedPortalPath(authCheck.user));
        return;
      }
      setSessionUserId(String(authCheck.user.userId || authCheck.user.id || ''));
      if (authCheck.sessionPolicy) {
        setSessionPolicy(authCheck.sessionPolicy);
      }

      const qs = new URLSearchParams();
      if (debouncedQuery.trim()) qs.set('q', debouncedQuery.trim());
      Object.entries(filters).forEach(([k, v]) => {
        if (k !== 'q' && v) qs.set(k, v);
      });
      const res = await fetch(`/api/accountant/dashboard?${qs.toString()}`);
      if (res.status === 401) {
        const verified = await confirmSessionStillAuthenticated();
        if (verified === 'invalid') {
          await clearSensitiveOfflineCache();
          router.push('/staff/login?next=/accountant');
        }
        return;
      }
      if (res.status === 403) {
        setLiveBanner('Your account does not have permission to access the accountant workspace.');
        return;
      }
      if (res.ok) {
        const json = await res.json();
        setData(json);
        await saveAuthorizedCache('accountant_dashboard_latest', json);
      }
    } catch {
      const cached = await loadAuthorizedCache<AccountantDashboardData>('accountant_dashboard_latest');
      if (cached) setData(cached);
    }
  }, [
    debouncedQuery,
    filters.branchId,
    filters.departmentId,
    filters.employeeUserId,
    filters.paymentStatus,
    filters.paymentMethod,
    filters.gateway,
    filters.dateFrom,
    filters.dateTo,
    router,
  ]);

  const hasDashboardData = Boolean(data);

  useEffect(() => {
    loadDashboard();
  }, [loadDashboard]);

  // Real-Time Supabase Broadcast + local SSE fallback + visibility-aware polling ONLY once authenticated
  useEffect(() => {
    if (!hasDashboardData) return;
    let sseOpen = false;
    let rtOpen = false;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    const syncStatus = () => setSseConnected(sseOpen || rtOpen);
    const scheduleRefresh = () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        if (typeof document === 'undefined' || document.visibilityState === 'visible') {
          loadDashboard();
        }
      }, 250);
    };

    const unsubRealtime = subscribeRealtimeChannels({
      onConnectionChange: (ok) => {
        rtOpen = ok;
        syncStatus();
      },
      onEvent: (ev) => {
        if (ev.type) {
          setLiveBanner(`Live ${ev.type.replace('_', ' ')} update received`);
        }
        scheduleRefresh();
      },
    });

    const es = new EventSource('/api/accountant/stream');
    let hasConnectedOnce = false;
    es.addEventListener('connected', () => {
      const isReconnect = hasConnectedOnce;
      hasConnectedOnce = true;
      sseOpen = true;
      syncStatus();
      if (isReconnect) {
        scheduleRefresh();
      }
    });
    es.addEventListener('financial_event', (ev) => {
      try {
        const parsed = JSON.parse((ev as MessageEvent).data);
        setLiveBanner(parsed.summary || 'New departmental transaction received');
      } catch {
        // ignore
      }
      scheduleRefresh();
    });
    es.onerror = () => {
      sseOpen = false;
      syncStatus();
    };

    const pollId = setInterval(() => {
      if (!sseOpen && !rtOpen && typeof document !== 'undefined' && document.visibilityState === 'visible') {
        loadDashboard();
      }
    }, 30_000);

    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        loadDashboard();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      unsubRealtime();
      es.close();
      clearInterval(pollId);
      if (debounceTimer) clearTimeout(debounceTimer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [hasDashboardData, loadDashboard]);

  const openFolioCollector = async (folioId: string) => {
    setSelectedFolioId(folioId);
    setPayFeedback(null);
    setSelectedChargeId('');
    setDiscountAmount('0');
    const res = await fetch(`/api/accountant/folios/${encodeURIComponent(folioId)}`);
    if (res.ok) {
      const json = await res.json();
      setSelectedFolioDetails(json);
      setSplitPayments([{ method: 'cash', amount: String(json.folio?.balance_due ?? 0), providerRef: '' }]);
    }
  };

  const handleCollectPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedFolioId) return;
    setPayFeedback(null);

    const payments = splitPayments
      .filter((p) => Number(p.amount) > 0)
      .map((p) => ({ method: p.method, amount: Number(p.amount), providerRef: p.providerRef }));

    const res = await fetch(`/api/accountant/folios/${encodeURIComponent(selectedFolioId)}/pay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        payments,
        folioChargeId: selectedChargeId || null,
        discountAmount: Number(discountAmount || 0),
        notes: payNotes,
        clientTxId: `acc-pay-${crypto.randomUUID()}`,
      }),
    });
    const json = await res.json();
    if (!res.ok) {
      setPayFeedback({ ok: false, msg: json.error || 'Payment failed' });
      return;
    }
    setPayFeedback({
      ok: true,
      msg: `Receipt ${json.receiptNumber} issued! Collected ${formatMoney(json.amountCollected, data?.business?.currency || 'NGN')}. Remaining balance: ${formatMoney(json.balanceDue, data?.business?.currency || 'NGN')}.`,
    });
    setPayNotes('');
    openFolioCollector(selectedFolioId);
    loadDashboard();
  };

  const handleRefundCharge = async (folioId: string, chargeId: string, maxAmt: number) => {
    const amt = window.prompt(`Enter refund amount (max ${maxAmt}):`, String(maxAmt));
    if (!amt || Number(amt) <= 0) return;
    const reason = window.prompt('Enter refund reason (required):');
    if (!reason) return;
    const res = await fetch(`/api/accountant/folios/${encodeURIComponent(folioId)}/refund`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folioChargeId: chargeId, amount: Number(amt), paymentMethod: 'cash', reason }),
    });
    const json = await res.json();
    setPayFeedback(res.ok ? { ok: true, msg: `Refund ${json.refundRef} processed.` } : { ok: false, msg: json.error });
    openFolioCollector(folioId);
    loadDashboard();
  };

  if (!data) {
    return (
      <BrandLoadingScreen
        label="Loading Central Accountant Portal..."
        sublabel="Powered by HOSPITALITY OS"
      />
    );
  }

  const currency = data.business?.currency || 'NGN';
  const k = data.kpis;
  const openFoliosCount = data.folios.filter((f) => f.status === 'open' || f.status === 'partial').length;
  const awaitingTransfersCount = (data.pendingTransfers || []).filter((t) => t.status === 'awaiting_verification').length;

  const navItems: NavItem[] = [
    { id: 'feed', label: 'Live Financial Feed', icon: <Activity className="w-4 h-4" /> },
    { id: 'folios', label: 'Customer Bills & Pay', icon: <CreditCard className="w-4 h-4" />, badge: openFoliosCount },
    { id: 'transfers', label: 'Bank Transfers', icon: <Wallet className="w-4 h-4" />, badge: awaitingTransfersCount },
    { id: 'payments', label: 'Payments & Refunds', icon: <DollarSign className="w-4 h-4" /> },
    { id: 'reports', label: 'Shift Closing Reports', icon: <FileText className="w-4 h-4" /> },
  ];

  return (
    <PortalShell
      portalTitle={`${data.business.name} — Central Accountant Portal`}
      subtitle="Real-time Departmental Revenue, Master Customer Folios, Collections & Reconciliation"
      businessLogoUrl={String(data.business?.logo_url || '')}
      userId={sessionUserId}
      userName={data.session.fullName}
      userRoleLabel={`${data.session.role?.toUpperCase()} • Central Financial Control`}
      sessionPolicy={sessionPolicy}
      logoutRedirectPath="/staff/login"
      navItems={navItems}
      activeTab={activeTab}
      onSelectTab={setActiveTab}
      showOfflineBar
      onSynced={loadDashboard}
    >
      <div className="space-y-6">
        {/* Real-Time Status Strip */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-xs">
            <span
              className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 font-semibold border ${
                sseConnected
                  ? 'bg-emerald-500/15 text-emerald-400 border-emerald-500/40'
                  : 'bg-amber-500/15 text-amber-400 border-amber-500/40'
              }`}
            >
              <Radio className={`w-3.5 h-3.5 ${sseConnected ? 'animate-pulse' : ''}`} />
              {sseConnected ? 'Live Real-Time Stream Active' : 'Syncing Live Feed...'}
            </span>
            {liveBanner && (
              <span className="px-3 py-1 rounded-full bg-sky-500/15 text-sky-300 border border-sky-500/30">
                Latest: {liveBanner}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            {(data.session.role === 'ceo' || data.session.role === 'manager') && (
              <a
                href={data.session.role === 'ceo' ? '/ceo' : '/manager'}
                className="text-xs px-3 py-1.5 rounded-xl border border-[var(--border-subtle)] hover:bg-[var(--bg-elevated)]"
              >
                ← {data.session.role === 'ceo' ? 'CEO Portal' : 'Manager Portal'}
              </a>
            )}
            <button
              type="button"
              onClick={loadDashboard}
              className="inline-flex items-center gap-1 text-xs px-3 py-1.5 rounded-xl border border-[var(--border-subtle)] hover:bg-[var(--bg-elevated)]"
            >
              <RefreshCw className="w-3.5 h-3.5" /> Refresh
            </button>
          </div>
        </div>

        {/* 14 Required Accountant KPIs */}
        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-3">
          {[
            ['Received Today', formatMoney(k.totalReceivedToday, currency), 'text-emerald-400'],
            ['Room Revenue Recv.', formatMoney(k.roomRevenueReceived, currency), 'text-sky-400'],
            ['Kitchen Charges', formatMoney(k.kitchenCharges, currency), 'text-[var(--text-primary)]'],
            ['Bar Charges', formatMoney(k.barCharges, currency), 'text-[var(--text-primary)]'],
            ['Restaurant Charges', formatMoney(k.restaurantCharges, currency), 'text-[var(--text-primary)]'],
            ['Outstanding Bills', formatMoney(k.totalOutstandingBills, currency), 'text-amber-400'],
            ['Total Refunds', formatMoney(k.totalRefunds, currency), 'text-rose-400'],
            ['Paid Charges', String(k.totalPaidTransactions), 'text-emerald-400'],
            ['Unpaid Charges', String(k.totalUnpaidTransactions), 'text-rose-400'],
            ['Partial Charges', String(k.totalPartialPayments), 'text-amber-400'],
            ['Cash Received', formatMoney(k.totalCashReceived, currency), 'text-emerald-400'],
            ['Bank Transfers', formatMoney(k.totalBankTransfers, currency), 'text-sky-400'],
            ['POS / Card', formatMoney(k.totalPosCardPayments, currency), 'text-indigo-400'],
            ['Online Payments', formatMoney(k.totalOnlinePayments, currency), 'text-teal-400'],
          ].map(([label, val, cls]) => (
            <div key={String(label)} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 sm:p-3 min-w-0">
              <div className="text-[10px] text-[var(--text-secondary)] truncate">{label}</div>
              <div className={`text-xs sm:text-sm font-bold tabular-nums break-words mt-1 ${cls}`}>{val}</div>
            </div>
          ))}
        </div>

        {/* Search & Multi-Dimensional Filter Bar */}
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 grid grid-cols-1 sm:grid-cols-3 lg:grid-cols-6 gap-2.5 text-xs">
          <div className="relative sm:col-span-2">
            <Search className="w-3.5 h-3.5 absolute left-3 top-2.5 text-[var(--text-secondary)]" />
            <input
              value={filters.q}
              onChange={(e) => setFilters((f) => ({ ...f, q: e.target.value }))}
              placeholder="Search phone, customer, Room #, Table #, ref..."
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] pl-8 pr-3 py-2"
            />
          </div>
          <select
            value={filters.branchId}
            onChange={(e) => setFilters((f) => ({ ...f, branchId: e.target.value }))}
            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
          >
            <option value="">All Branches</option>
            {data.filters.branches.map((b) => (
              <option key={b.id} value={b.id}>{b.name}</option>
            ))}
          </select>
          <select
            value={filters.departmentId}
            onChange={(e) => setFilters((f) => ({ ...f, departmentId: e.target.value }))}
            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
          >
            <option value="">All Departments</option>
            {data.filters.departments.map((d) => (
              <option key={d.id} value={d.id}>{d.name}</option>
            ))}
          </select>
          <select
            value={filters.employeeUserId}
            onChange={(e) => setFilters((f) => ({ ...f, employeeUserId: e.target.value }))}
            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
          >
            <option value="">All Employees</option>
            {data.filters.employees.map((e) => (
              <option key={e.id} value={e.id}>{e.full_name}</option>
            ))}
          </select>
          <select
            value={filters.paymentStatus}
            onChange={(e) => setFilters((f) => ({ ...f, paymentStatus: e.target.value }))}
            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
          >
            <option value="">All Statuses</option>
            <option value="unpaid">Unpaid</option>
            <option value="partial">Partial</option>
            <option value="paid">Paid</option>
            <option value="refunded">Refunded</option>
          </select>
          <select
            value={filters.paymentMethod}
            onChange={(e) => setFilters((f) => ({ ...f, paymentMethod: e.target.value }))}
            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
          >
            <option value="">All Payment Methods</option>
            <option value="paystack">Paystack</option>
            <option value="bank_transfer">Bank Transfer</option>
            <option value="virtual_account">Virtual Account</option>
            <option value="pos_card">POS / Card</option>
            <option value="cash">Cash</option>
          </select>
          <select
            value={filters.gateway}
            onChange={(e) => setFilters((f) => ({ ...f, gateway: e.target.value }))}
            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
          >
            <option value="">All Channels</option>
            <option value="cash_drawer">Cash Drawer</option>
            <option value="pos_terminal">POS Terminal</option>
            <option value="bank_transfer">Bank Transfer</option>
            <option value="paystack">Paystack Online</option>
          </select>
          <input
            type="date"
            value={filters.dateFrom}
            onChange={(e) => setFilters((f) => ({ ...f, dateFrom: e.target.value }))}
            aria-label="Date from"
            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
          />
          <input
            type="date"
            value={filters.dateTo}
            onChange={(e) => setFilters((f) => ({ ...f, dateTo: e.target.value }))}
            aria-label="Date to"
            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
          />
        </div>

        {/* LIVE TRANSACTION FEED */}
        {activeTab === 'feed' && (
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 sm:p-5 space-y-3">
            <h2 className="text-sm font-semibold">Live Departmental Transaction Feed ({data.transactionsFeed.length})</h2>
            <div className="md:hidden space-y-2.5 text-xs">
              {data.transactionsFeed.map((row) => (
                <div key={String(row.id)} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-3 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono font-bold text-sky-400">{String(row.charge_ref)}</span>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                        row.payment_status === 'paid'
                          ? 'bg-emerald-500/15 text-emerald-400'
                          : row.payment_status === 'partial'
                          ? 'bg-amber-500/15 text-amber-400'
                          : row.payment_status === 'refunded' || row.payment_status === 'reversed'
                          ? 'bg-slate-500/20 text-slate-300'
                          : 'bg-rose-500/15 text-rose-400'
                      }`}
                    >
                      {String(row.payment_status)}
                    </span>
                  </div>
                  <div>
                    <div className="font-semibold">{String(row.customer_name)}</div>
                    <div className="text-[11px] text-[var(--text-secondary)]">
                      {String(row.department_name)} • {String(row.location_label || 'Counter')} • By {String(row.employee_name)}
                    </div>
                  </div>
                  <div className="text-[11px] text-[var(--text-secondary)]">
                    {String(row.quantity)}× {String(row.description)}
                  </div>
                  <div className="flex items-center justify-between pt-1">
                    <div className="tabular-nums">
                      <strong>{formatMoney(Number(row.total_amount), currency)}</strong>{' '}
                      <span className="text-[10px] text-emerald-400">(Paid: {formatMoney(Number(row.amount_paid), currency)})</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => openFolioCollector(String(row.folio_id))}
                      className="px-3 py-1.5 rounded-lg bg-sky-600/20 text-sky-400 font-semibold"
                    >
                      Open Bill
                    </button>
                  </div>
                </div>
              ))}
            </div>
            <div className="hidden md:block overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                <tr>
                  <th className="py-2 pr-3">Ref & Time</th>
                  <th className="py-2 pr-3">Customer / Location</th>
                  <th className="py-2 pr-3">Department / Staff</th>
                  <th className="py-2 pr-3">Product / Service</th>
                  <th className="py-2 pr-3">Qty</th>
                  <th className="py-2 pr-3">Amount / Paid</th>
                  <th className="py-2 pr-3">Status</th>
                  <th className="py-2">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {data.transactionsFeed.map((row) => (
                  <tr key={String(row.id)}>
                    <td className="py-2.5 pr-3 whitespace-nowrap">
                      <div className="font-mono font-bold text-sky-400">{String(row.charge_ref)}</div>
                      <div className="text-[10px] text-[var(--text-secondary)]">
                        {new Date(String(row.created_at)).toLocaleString()}
                      </div>
                    </td>
                    <td className="py-2.5 pr-3">
                      <div className="font-semibold">{String(row.customer_name)}</div>
                      <div className="text-[11px] text-[var(--text-secondary)]">
                        {String(row.customer_phone || 'No phone')} • {String(row.location_label || 'Counter')}
                      </div>
                    </td>
                    <td className="py-2.5 pr-3">
                      <div className="font-medium">{String(row.department_name)}</div>
                      <div className="text-[11px] text-[var(--text-secondary)]">By: {String(row.employee_name)}</div>
                    </td>
                    <td className="py-2.5 pr-3 max-w-xs truncate">{String(row.description)}</td>
                    <td className="py-2.5 pr-3 tabular-nums">{String(row.quantity)}</td>
                    <td className="py-2.5 pr-3 tabular-nums">
                      <div className="font-bold">{formatMoney(Number(row.total_amount), currency)}</div>
                      <div className="text-[10px] text-emerald-400">Paid: {formatMoney(Number(row.amount_paid), currency)}</div>
                    </td>
                    <td className="py-2.5 pr-3">
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                          row.payment_status === 'paid'
                            ? 'bg-emerald-500/15 text-emerald-400'
                            : row.payment_status === 'partial'
                            ? 'bg-amber-500/15 text-amber-400'
                            : row.payment_status === 'refunded' || row.payment_status === 'reversed'
                            ? 'bg-slate-500/20 text-slate-300'
                            : 'bg-rose-500/15 text-rose-400'
                        }`}
                      >
                        {String(row.payment_status)}
                      </span>
                    </td>
                    <td className="py-2.5">
                      <button
                        type="button"
                        onClick={() => openFolioCollector(String(row.folio_id))}
                        className="px-2.5 py-1 rounded-lg bg-sky-600/20 text-sky-400 font-semibold hover:bg-sky-600 hover:text-white transition"
                      >
                        Open Bill
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
          </div>
        )}

        {/* CUSTOMER MASTER FOLIOS & COLLECTION */}
        {activeTab === 'folios' && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            {data.folios.map((f) => (
              <div key={String(f.id)} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 text-xs">
                <div className="flex items-center justify-between">
                  <div>
                    <span className="font-mono font-bold text-sky-400">{String(f.folio_ref)}</span>
                    <span className="ml-2 text-[11px] text-[var(--text-secondary)]">{String(f.branch_name)}</span>
                  </div>
                  <span
                    className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                      f.status === 'paid' || f.status === 'closed'
                        ? 'bg-emerald-500/15 text-emerald-400'
                        : f.status === 'partial'
                        ? 'bg-amber-500/15 text-amber-400'
                        : 'bg-rose-500/15 text-rose-400'
                    }`}
                  >
                    {String(f.status)}
                  </span>
                </div>

                <div>
                  <div className="text-base font-bold">{String(f.customer_name)}</div>
                  <div className="text-[var(--text-secondary)]">
                    {String(f.customer_phone || 'No phone')} • {String(f.location_label || f.folio_type)}
                    {f.booking_ref ? ` • Booking: ${String(f.booking_ref)}` : ''}
                  </div>
                </div>

                <div className="grid grid-cols-3 gap-2 rounded-xl bg-[var(--bg-elevated)] p-3 tabular-nums">
                  <div>
                    <div className="text-[10px] text-[var(--text-secondary)]">Total Charges</div>
                    <div className="font-bold">{formatMoney(Number(f.total_charges), currency)}</div>
                  </div>
                  <div>
                    <div className="text-[10px] text-[var(--text-secondary)]">Paid</div>
                    <div className="font-bold text-emerald-400">{formatMoney(Number(f.total_paid), currency)}</div>
                  </div>
                  <div>
                    <div className="text-[10px] text-[var(--text-secondary)]">Balance Due</div>
                    <div className={`font-bold ${Number(f.balance_due) > 0 ? 'text-amber-400' : 'text-emerald-400'}`}>
                      {formatMoney(Number(f.balance_due), currency)}
                    </div>
                  </div>
                </div>

                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => openFolioCollector(String(f.id))}
                    className="flex-1 inline-flex items-center justify-center gap-1 rounded-xl bg-sky-600 hover:bg-sky-500 text-white py-2 font-semibold"
                  >
                    <Wallet className="w-3.5 h-3.5" /> {Number(f.balance_due) > 0 ? 'Collect Payment / Inspect' : 'View Paid Breakdown'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setReceiptFolioId(String(f.id))}
                    className="inline-flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] px-3 py-2 font-semibold"
                  >
                    <Printer className="w-3.5 h-3.5" /> Receipt
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        {/* BANK TRANSFERS AWAITING VERIFICATION */}
        {activeTab === 'transfers' && (
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4 text-xs">
            <h2 className="text-sm font-semibold">Bank Transfer Verifications ({(data.pendingTransfers || []).length})</h2>
            {(data.pendingTransfers || []).length === 0 ? (
              <div className="py-8 text-center text-[var(--text-secondary)]">No customer bank transfer submissions yet.</div>
            ) : (
              <div className="space-y-3">
                {(data.pendingTransfers || []).map((t) => (
                  <div key={String(t.id)} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-4 flex flex-wrap items-center justify-between gap-4">
                    <div className="space-y-1">
                      <div className="flex items-center gap-2">
                        <span className="font-mono font-bold text-sky-400">{String(t.submission_ref)}</span>
                        <span className="font-bold">{String(t.customer_name)}</span>
                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                          t.status === 'verified_paid' ? 'bg-emerald-500/15 text-emerald-400' : t.status === 'rejected' ? 'bg-rose-500/15 text-rose-400' : 'bg-amber-500/15 text-amber-400'
                        }`}>
                          {String(t.status).replace('_', ' ')}
                        </span>
                      </div>
                      <div className="text-[var(--text-secondary)]">
                        Ref: <strong className="font-mono">{String(t.transfer_reference)}</strong> • Sender: {String(t.sender_name || t.customer_name)} • To: {String(t.bank_name || '')} ({String(t.account_number || '')})
                      </div>
                      {t.evidence_note ? <div className="text-[11px] text-[var(--text-secondary)]">Note: {String(t.evidence_note)}</div> : null}
                    </div>
                    <div className="flex items-center gap-3">
                      <span className="text-base font-bold tabular-nums">{formatMoney(Number(t.expected_amount || 0), currency)}</span>
                      {t.status === 'awaiting_verification' && (
                        <>
                          <button
                            type="button"
                            onClick={async () => {
                              await fetch('/api/accountant/transfers/review', {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ submissionId: t.id, action: 'approve' }),
                              });
                              loadDashboard();
                            }}
                            className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-semibold"
                          >
                            Verify &amp; Mark Paid
                          </button>
                          <button
                            type="button"
                            onClick={async () => {
                              await fetch('/api/accountant/transfers/review', {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ submissionId: t.id, action: 'reject' }),
                              });
                              loadDashboard();
                            }}
                            className="px-3 py-1.5 rounded-lg border border-rose-500/40 text-rose-400 font-semibold"
                          >
                            Reject
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* PAYMENTS LEDGER */}
        {activeTab === 'payments' && (
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 overflow-x-auto">
            <h2 className="text-sm font-semibold mb-3">Centralized Payment & Refund Ledger</h2>
            <table className="w-full text-xs text-left">
              <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                <tr>
                  <th className="py-2 pr-3">Payment / Receipt #</th>
                  <th className="py-2 pr-3">Customer / Folio</th>
                  <th className="py-2 pr-3">Method / Gateway</th>
                  <th className="py-2 pr-3">Destination Bank</th>
                  <th className="py-2 pr-3">Amount</th>
                  <th className="py-2 pr-3">Status</th>
                  <th className="py-2 pr-3">Collected By</th>
                  <th className="py-2">Time</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {data.payments.map((p) => (
                  <tr key={String(p.id)}>
                    <td className="py-2 pr-3">
                      <div className="font-mono font-bold text-sky-400">{String(p.payment_ref)}</div>
                      {p.receipt_number ? <div className="text-[10px] text-[var(--text-secondary)]">{String(p.receipt_number)}</div> : null}
                    </td>
                    <td className="py-2 pr-3">
                      <div>{String(p.customer_name || 'Guest')}</div>
                      <div className="text-[10px] text-[var(--text-secondary)]">{String(p.folio_ref || '')}</div>
                    </td>
                    <td className="py-2 pr-3 uppercase">
                      {String(p.payment_method).replace('_', ' ')} •{' '}
                      <span className={p.payment_type === 'refund' || p.payment_type === 'reversal' ? 'text-rose-400 font-bold' : ''}>
                        {String(p.payment_type)}
                      </span>
                    </td>
                    <td className="py-2 pr-3">
                      {p.dest_bank_name ? `${String(p.dest_bank_name)} (••${String(p.dest_account_number || '').slice(-4)})` : 'Drawer / Direct'}
                    </td>
                    <td className="py-2 pr-3 font-bold tabular-nums">{formatMoney(Number(p.amount), currency)}</td>
                    <td className="py-2 pr-3 uppercase font-semibold text-emerald-400">{String(p.reconciliation_status || p.status)}</td>
                    <td className="py-2 pr-3">{String(p.collector_name)}</td>
                    <td className="py-2 text-[var(--text-secondary)]">{new Date(String(p.created_at)).toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/* DEPARTMENT SHIFT CLOSING REPORTS & DEVICE SECURITY */}
        {activeTab === 'reports' && (
          <div className="space-y-6">
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 sm:p-5 overflow-x-auto">
            <h2 className="text-sm font-semibold mb-3">Department Shift Closing Reports</h2>
            <table className="w-full text-xs text-left">
              <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                <tr>
                  <th className="py-2 pr-3">Report Ref</th>
                  <th className="py-2 pr-3">Branch / Dept</th>
                  <th className="py-2 pr-3">Closed By</th>
                  <th className="py-2 pr-3">Status</th>
                  <th className="py-2 pr-3">Net Sales</th>
                  <th className="py-2">Cash / Card / Transfer</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {data.closingReports.map((r) => (
                  <tr key={String(r.id)}>
                    <td className="py-2 pr-3 font-mono font-bold text-sky-400">{String(r.report_ref)}</td>
                    <td className="py-2 pr-3">{String(r.branch_name)} / <strong>{String(r.department_name)}</strong></td>
                    <td className="py-2 pr-3">{String(r.closed_by_name)}</td>
                    <td className="py-2 pr-3">
                      <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${r.close_type === 'automatically_closed' ? 'bg-amber-500/15 text-amber-400' : 'bg-emerald-500/15 text-emerald-400'}`}>
                        {r.close_type === 'automatically_closed' ? 'AUTOMATICALLY CLOSED' : 'STAFF CLOSED'}
                      </span>
                    </td>
                    <td className="py-2 pr-3 font-bold tabular-nums">{formatMoney(Number(r.net_sales), currency)}</td>
                    <td className="py-2 tabular-nums">
                      {formatMoney(Number(r.cash_total), currency)} / {formatMoney(Number(r.card_total), currency)} / {formatMoney(Number(r.transfer_total), currency)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <DeviceSessionsPanel />
          </div>
        )}
      </div>

      {/* MASTER FOLIO INSPECTOR & PAYMENT COLLECTOR DRAWER */}
      {selectedFolioId && selectedFolioDetails && (
        <div className="fixed inset-0 z-50 flex justify-end bg-black/60 backdrop-blur-xs" onClick={() => setSelectedFolioId(null)}>
          <div
            className="w-full max-w-2xl h-full bg-[var(--bg-surface)] border-l border-[var(--border-subtle)] p-6 overflow-y-auto space-y-5 text-xs"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3 border-b border-[var(--border-subtle)] pb-4">
              <div>
                <div className="font-mono font-bold text-sky-400">{String(selectedFolioDetails.folio.folio_ref)}</div>
                <h3 className="text-lg font-bold">{String(selectedFolioDetails.folio.customer_name)}</h3>
                <div className="text-[var(--text-secondary)]">
                  {String(selectedFolioDetails.folio.customer_phone)} • {String(selectedFolioDetails.folio.location_label)}
                </div>
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setReceiptFolioId(selectedFolioId)}
                  className="inline-flex items-center gap-1 rounded-xl bg-sky-600 text-white px-3 py-1.5 font-semibold"
                >
                  <Receipt className="w-3.5 h-3.5" /> Print / PDF Receipt
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedFolioId(null)}
                  className="px-3 py-1.5 rounded-xl border border-[var(--border-subtle)]"
                >
                  Close
                </button>
              </div>
            </div>

            {payFeedback && (
              <div
                className={`rounded-xl border p-3 ${
                  payFeedback.ok ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-400' : 'border-rose-500/40 bg-rose-500/10 text-rose-400'
                }`}
              >
                {payFeedback.msg}
              </div>
            )}

            <div className="grid grid-cols-3 gap-3 rounded-xl bg-[var(--bg-elevated)] p-4 tabular-nums">
              <div>
                <div className="text-[11px] text-[var(--text-secondary)]">Total Charges</div>
                <div className="text-base font-bold">{formatMoney(Number(selectedFolioDetails.folio.total_charges), currency)}</div>
              </div>
              <div>
                <div className="text-[11px] text-[var(--text-secondary)]">Already Paid</div>
                <div className="text-base font-bold text-emerald-400">{formatMoney(Number(selectedFolioDetails.folio.total_paid), currency)}</div>
              </div>
              <div>
                <div className="text-[11px] text-[var(--text-secondary)]">Outstanding Balance</div>
                <div className="text-base font-bold text-amber-400">{formatMoney(Number(selectedFolioDetails.folio.balance_due), currency)}</div>
              </div>
            </div>

            {/* Departmental Charges Breakdown */}
            <div className="space-y-2">
              <h4 className="font-bold text-sm">Charges Breakdown by Department</h4>
              {selectedFolioDetails.charges.map((chg) => {
                const rem = Math.max(0, Number(chg.total_amount) - Number(chg.discount_amount) - Number(chg.amount_paid));
                return (
                  <div key={String(chg.id)} className="rounded-xl border border-[var(--border-subtle)] p-3 flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="font-semibold">
                        <span className="text-sky-400">{String(chg.department_name)}:</span> {String(chg.description)}
                      </div>
                      <div className="text-[11px] text-[var(--text-secondary)]">
                        Ref: {String(chg.charge_ref)} • Staff: {String(chg.employee_name)} • Total: {formatMoney(Number(chg.total_amount), currency)} • Paid: {formatMoney(Number(chg.amount_paid), currency)}
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                          chg.payment_status === 'paid'
                            ? 'bg-emerald-500/15 text-emerald-400'
                            : chg.payment_status === 'partial'
                            ? 'bg-amber-500/15 text-amber-400'
                            : 'bg-rose-500/15 text-rose-400'
                        }`}
                      >
                        {String(chg.payment_status)}
                      </span>
                      {rem > 0.01 && (
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedChargeId(String(chg.id));
                            setSplitPayments([{ method: 'cash', amount: String(rem), providerRef: '' }]);
                          }}
                          className="px-2 py-1 rounded-lg border border-sky-500/40 text-sky-400 text-[10px] font-semibold"
                        >
                          Pay This Only
                        </button>
                      )}
                      {Number(chg.amount_paid) > 0 && (
                        <button
                          type="button"
                          onClick={() => handleRefundCharge(selectedFolioId, String(chg.id), Number(chg.amount_paid))}
                          className="px-2 py-1 rounded-lg border border-rose-500/40 text-rose-400 text-[10px]"
                        >
                          Refund
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Payment Collection Form (only when balance_due > 0 — never double-collects PAID bills!) */}
            {Number(selectedFolioDetails.folio.balance_due) > 0.01 ? (
              <form onSubmit={handleCollectPayment} className="rounded-2xl border border-emerald-500/30 bg-[var(--bg-elevated)]/40 p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <h4 className="font-bold text-sm text-emerald-400">
                    {selectedChargeId ? 'Collect Individual Department Charge' : 'Collect Consolidated Payment'}
                  </h4>
                  {selectedChargeId && (
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedChargeId('');
                        setSplitPayments([{ method: 'cash', amount: String(selectedFolioDetails.folio.balance_due), providerRef: '' }]);
                      }}
                      className="text-[11px] underline text-sky-400"
                    >
                      Switch to Full Consolidated Bill
                    </button>
                  )}
                </div>

                {splitPayments.map((sp, idx) => (
                  <div key={idx} className="grid grid-cols-3 gap-2">
                    <select
                      value={sp.method}
                      onChange={(e) =>
                        setSplitPayments((prev) =>
                          prev.map((p, i) => (i === idx ? { ...p, method: e.target.value as typeof sp.method } : p))
                        )
                      }
                      className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
                    >
                      <option value="cash">Cash</option>
                      <option value="bank_transfer">Bank Transfer</option>
                      <option value="pos_card">POS / Card</option>
                      <option value="paystack">Paystack</option>
                    </select>
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      placeholder="Amount"
                      value={sp.amount}
                      onChange={(e) =>
                        setSplitPayments((prev) => prev.map((p, i) => (i === idx ? { ...p, amount: e.target.value } : p)))
                      }
                      className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2 tabular-nums font-bold"
                    />
                    <input
                      placeholder="Bank/POS Ref"
                      value={sp.providerRef}
                      onChange={(e) =>
                        setSplitPayments((prev) => prev.map((p, i) => (i === idx ? { ...p, providerRef: e.target.value } : p)))
                      }
                      className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
                    />
                  </div>
                ))}

                <div className="flex items-center justify-between">
                  <button
                    type="button"
                    onClick={() => setSplitPayments((p) => [...p, { method: 'bank_transfer', amount: '', providerRef: '' }])}
                    className="text-sky-400 font-semibold hover:underline"
                  >
                    + Add Split Payment Channel
                  </button>
                  <div className="flex items-center gap-2">
                    <span className="text-[var(--text-secondary)]">Discount:</span>
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      value={discountAmount}
                      onChange={(e) => setDiscountAmount(e.target.value)}
                      className="w-24 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-1"
                    />
                  </div>
                </div>

                <input
                  placeholder="Collection note (optional)"
                  value={payNotes}
                  onChange={(e) => setPayNotes(e.target.value)}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />

                <button type="submit" className="w-full rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white py-2.5 font-bold">
                  Confirm Payment & Generate Receipt
                </button>
              </form>
            ) : (
              <div className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-4 text-center font-bold text-emerald-400">
                PAID IN FULL — No Outstanding Balance Remaining
              </div>
            )}
          </div>
        </div>
      )}

      {receiptFolioId && <ReceiptPreviewModal folioId={receiptFolioId} onClose={() => setReceiptFolioId(null)} />}
    </PortalShell>
  );
}
