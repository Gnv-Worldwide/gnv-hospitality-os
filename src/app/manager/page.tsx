'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { useRouter } from 'next/navigation';
import {
  AlertTriangle,
  Award,
  BarChart3,
  BedDouble,
  Briefcase,
  Building2,
  Calculator,
  ClipboardCheck,
  CreditCard,
  FileBarChart,
  Layers,
  Package,
  Receipt,
  Settings,
  ShieldAlert,
  ShieldCheck,
  ShoppingBag,
  Sparkles,
  Truck,
  Users,
  UtensilsCrossed,
  Wallet,
} from 'lucide-react';
import { PortalShell, NavItem } from '@/components/ui/PortalShell';
import { BrandLoadingScreen } from '@/components/ui/BrandLoadingScreen';
import { PanelSkeleton } from '@/components/ui/PanelSkeleton';
import { clearSensitiveOfflineCache, loadAuthorizedCache, saveAuthorizedCache } from '@/lib/offline/idb';
import { subscribeRealtimeChannels } from '@/lib/events/realtime-client';
import { checkClientAuthMe, confirmSessionStillAuthenticated } from '@/lib/auth/client-session';
import type { ClientSessionPolicy } from '@/lib/auth/session-config';
import { formatMoney } from '@/lib/utils/format';

const ComparisonPairChart = dynamic(() => import('@/components/ui/Charts').then((m) => m.ComparisonPairChart), { loading: () => <PanelSkeleton /> });
const HorizontalBarChart = dynamic(() => import('@/components/ui/Charts').then((m) => m.HorizontalBarChart), { loading: () => <PanelSkeleton /> });
const InventoryManagerPanel = dynamic(() => import('@/components/manager/InventoryManagerPanel').then((m) => m.InventoryManagerPanel), { loading: () => <PanelSkeleton /> });
const SmartMenuManagerPanel = dynamic(() => import('@/components/manager/SmartMenuManagerPanel').then((m) => m.SmartMenuManagerPanel), { loading: () => <PanelSkeleton /> });
const LossPreventionPanel = dynamic(() => import('@/components/manager/LossPreventionPanel').then((m) => m.LossPreventionPanel), { loading: () => <PanelSkeleton /> });
const ReportsPanel = dynamic(() => import('@/components/manager/ReportsAndSettingsPanel').then((m) => m.ReportsPanel), { loading: () => <PanelSkeleton /> });
const SettingsPanel = dynamic(() => import('@/components/manager/ReportsAndSettingsPanel').then((m) => m.SettingsPanel), { loading: () => <PanelSkeleton /> });
const PaymentSettingsPanel = dynamic(() => import('@/components/manager/PaymentSettingsPanel').then((m) => m.PaymentSettingsPanel), { loading: () => <PanelSkeleton /> });
const ApprovalsManagerPanel = dynamic(() => import('@/components/manager/ApprovalsAndCashiersPanel').then((m) => m.ApprovalsManagerPanel), { loading: () => <PanelSkeleton /> });
const CashiersAndStockAuditsPanel = dynamic(() => import('@/components/manager/ApprovalsAndCashiersPanel').then((m) => m.CashiersAndStockAuditsPanel), { loading: () => <PanelSkeleton /> });
const SubscriptionManagementPanel = dynamic(() => import('@/components/manager/SubscriptionManagementPanel').then((m) => m.SubscriptionManagementPanel), { loading: () => <PanelSkeleton /> });
const BusinessEmailPreferencesPanel = dynamic(() => import('@/components/manager/BusinessEmailPreferencesPanel').then((m) => m.BusinessEmailPreferencesPanel), { loading: () => <PanelSkeleton /> });
const DeviceSessionsPanel = dynamic(() => import('@/components/ui/DeviceSessionsPanel').then((m) => m.DeviceSessionsPanel), { loading: () => <PanelSkeleton /> });
const DeliveryControlCentrePanel = dynamic(() => import('@/components/manager/DeliveryControlCentrePanel').then((m) => m.DeliveryControlCentrePanel), { loading: () => <PanelSkeleton /> });
const EnterpriseOperationsPanel = dynamic(() => import('@/components/manager/EnterpriseOperationsPanel').then((m) => m.EnterpriseOperationsPanel), { loading: () => <PanelSkeleton /> });
const BranchManagementPanel = dynamic(() => import('@/components/manager/BranchManagementPanel').then((m) => m.BranchManagementPanel), { loading: () => <PanelSkeleton /> });

export default function ManagerPortalPage() {
  const router = useRouter();
  const [activeTab, setActiveTab] = useState('overview');
  const [branchFilter, setBranchFilter] = useState('');
  const [overview, setOverview] = useState<Record<string, unknown> | null>(null);
  const [subBanner, setSubBanner] = useState<{
    status: string;
    planName: string;
    isTrial?: boolean;
    trialStartedAt?: string | null;
    trialEndsAt?: string | null;
    businessTimezone?: string;
    remainingDays: number;
    remainingLabel?: string;
    licenceNumber: string;
    onboardingPct: number;
    suspensionReason?: string;
  } | null>(null);
  const [employees, setEmployees] = useState<Array<Record<string, unknown>>>([]);
  const [expenses, setExpenses] = useState<Array<Record<string, unknown>>>([]);
  const [sessionUserId, setSessionUserId] = useState<string | null>(null);
  const [sessionRole, setSessionRole] = useState<string>('');
  const [sessionPermissions, setSessionPermissions] = useState<string[]>([]);
  const [sessionPolicy, setSessionPolicy] = useState<ClientSessionPolicy | null>(null);
  const [msg, setMsg] = useState('');
  const [msgTone, setMsgTone] = useState<'ok' | 'error'>('ok');
  const showMsg = (text: string, isError = false) => {
    setMsg(text);
    setMsgTone(isError ? 'error' : 'ok');
  };
  const seededDefaultBranchRef = useRef(false);

  // Forms
  const [deptForm, setDeptForm] = useState({ branchId: '', name: '', type: 'custom', description: '' });
  const [empForm, setEmpForm] = useState({ fullName: '', email: '', phone: '', password: '', role: 'receptionist', branchId: '', departmentId: '' });
  const [expForm, setExpForm] = useState({ branchId: '', category: 'Utilities', description: '', amount: '', paymentMethod: 'cash' });
  const [editingEmployee, setEditingEmployee] = useState<Record<string, unknown> | null>(null);
  const [empTransferForm, setEmpTransferForm] = useState<{
    branchId: string;
    departmentId: string;
    role: string;
    status: string;
    delegatedBranchIds: string[];
  }>({ branchId: '', departmentId: '', role: 'waiter', status: 'active', delegatedBranchIds: [] });

  const loadAll = useCallback(async () => {
    try {
      const authCheck = await checkClientAuthMe();
      if (authCheck.status === 'unauthenticated') {
        await clearSensitiveOfflineCache();
        router.push('/login?next=/manager');
        return;
      }
      if (authCheck.status === 'transient_error') {
        const cached = await loadAuthorizedCache<{
          overview: Record<string, unknown>;
          employees: Array<Record<string, unknown>>;
          expenses: Array<Record<string, unknown>>;
          subBanner: typeof subBanner;
        }>(`ceo_dashboard_${branchFilter || 'all'}`);
        if (cached?.overview) {
          setOverview(cached.overview);
          setEmployees(cached.employees || []);
          setExpenses(cached.expenses || []);
          setSubBanner(cached.subBanner || null);
          setMsg('Connection interrupted while refreshing dashboard. Showing cached executive snapshot.');
        }
        return;
      }

      if (authCheck.user.portalType === 'customer') {
        router.push('/customer');
        return;
      }
      setSessionUserId(String(authCheck.user.userId || authCheck.user.id || ''));
      setSessionRole(String(authCheck.user.role || ''));
      setSessionPermissions(
        Array.isArray(authCheck.user.permissions)
          ? authCheck.user.permissions.map((p) => String(p))
          : []
      );
      if (authCheck.sessionPolicy) {
        setSessionPolicy(authCheck.sessionPolicy);
      }

      const qs = branchFilter ? `?branchId=${encodeURIComponent(branchFilter)}` : '';
      const [ovRes, empRes, expRes, subRes] = await Promise.all([
        fetch(`/api/manager/overview${qs}`),
        fetch(`/api/manager/employees${qs}`),
        fetch(`/api/manager/expenses${qs}`),
        fetch('/api/manager/subscription'),
      ]);
      if (ovRes.status === 401) {
        const verified = await confirmSessionStillAuthenticated();
        if (verified === 'invalid') {
          await clearSensitiveOfflineCache();
          router.push('/login?next=/manager');
        }
        return;
      }
      if (ovRes.status === 403) {
        setMsg('Your account does not have permission to access the management overview.');
        return;
      }
      let nextOv: Record<string, unknown> | null = null;
      let nextEmp: Array<Record<string, unknown>> | null = null;
      let nextExp: Array<Record<string, unknown>> | null = null;
      let nextSub: typeof subBanner = null;
      if (subRes.ok) {
        const sj = await subRes.json();
        nextSub = {
          status: sj.subscription?.status || 'active',
          planName: sj.subscription?.planName || 'Enterprise',
          isTrial: Boolean(sj.subscription?.isTrial),
          trialStartedAt: sj.subscription?.trialStartedAt || null,
          trialEndsAt: sj.subscription?.trialEndsAt || null,
          businessTimezone: sj.subscription?.businessTimezone || 'Africa/Lagos',
          remainingDays: Number(sj.subscription?.remainingDays || 0),
          remainingLabel: sj.subscription?.remainingLabel || '',
          licenceNumber: sj.licence?.licenceNumber || 'Pending',
          onboardingPct: Number(sj.onboarding?.percent ?? 100),
          suspensionReason: sj.subscription?.suspensionReason || '',
        };
        setSubBanner(nextSub);
      }
      if (ovRes.ok) {
        const ov = await ovRes.json();
        nextOv = ov;
        setOverview(ov);
        if (!seededDefaultBranchRef.current && ov.branches?.[0]) {
          seededDefaultBranchRef.current = true;
          const bId =
            (ov.branches as Array<{ id: string; status?: string }>).find((b) => (b.status || 'active') !== 'archived')
              ?.id || ov.branches[0].id;
          setDeptForm((d) => ({ ...d, branchId: d.branchId || bId }));
          setEmpForm((e) => ({
            ...e,
            branchId: e.branchId || bId,
            departmentId: e.departmentId || ov.departments?.[0]?.id || '',
          }));
          setExpForm((ex) => ({ ...ex, branchId: ex.branchId || bId }));
        }
      }
      if (empRes.ok) {
        nextEmp = (await empRes.json()).employees || [];
        setEmployees(nextEmp || []);
      }
      if (expRes.ok) {
        nextExp = (await expRes.json()).expenses || [];
        setExpenses(nextExp || []);
      }
      if (nextOv) {
        await saveAuthorizedCache(`ceo_dashboard_${branchFilter || 'all'}`, {
          overview: nextOv,
          employees: nextEmp || [],
          expenses: nextExp || [],
          subBanner: nextSub,
        });
      }
    } catch {
      const cached = await loadAuthorizedCache<{
        overview: Record<string, unknown>;
        employees: Array<Record<string, unknown>>;
        expenses: Array<Record<string, unknown>>;
        subBanner: typeof subBanner;
      }>(`ceo_dashboard_${branchFilter || 'all'}`);
      if (cached?.overview) {
        setOverview(cached.overview);
        setEmployees(cached.employees || []);
        setExpenses(cached.expenses || []);
        setSubBanner(cached.subBanner || null);
        setMsg('Offline view: displaying last synchronized executive snapshot.');
      } else {
        setMsg('Connection interrupted while refreshing dashboard. Please retry.');
      }
    }
  }, [branchFilter, router]);

  const hasOverview = Boolean(overview);

  useEffect(() => {
    if (typeof window !== 'undefined') {
      const tabParam = new URLSearchParams(window.location.search).get('tab');
      if (tabParam) setActiveTab(tabParam);
    }
    loadAll();
  }, [loadAll]);

  useEffect(() => {
    if (!hasOverview) return;
    let rtOpen = false;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    const unsubRealtime = subscribeRealtimeChannels({
      onConnectionChange: (ok) => {
        rtOpen = ok;
      },
      onEvent: () => {
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          if (typeof document === 'undefined' || document.visibilityState === 'visible') {
            loadAll();
          }
        }, 500);
      },
    });
    const pollTimer = setInterval(() => {
      if (!rtOpen && typeof document !== 'undefined' && document.visibilityState === 'visible') {
        loadAll();
      }
    }, 30_000);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        loadAll();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      unsubRealtime();
      clearInterval(pollTimer);
      if (debounceTimer) clearTimeout(debounceTimer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [hasOverview, loadAll]);

  if (!overview) {
    return (
      <BrandLoadingScreen
        label="Loading Executive Command Dashboard..."
        sublabel="Powered by HOSPITALITY OS"
      />
    );
  }

  const business = overview.business as Record<string, unknown>;
  const branches = (overview.branches || []) as Array<{ id: string; name: string; code: string; city: string; address: string; closing_time: string; is_active: number; status?: string }>;
  const nonArchivedBranches = branches.filter((b) => (b.status || 'active') !== 'archived');
  const canManageBranches =
    sessionRole === 'ceo' ||
    (sessionRole === 'manager' && sessionPermissions.includes('branches.manage'));
  const canDelegateBranches = sessionRole === 'ceo' || sessionRole === 'manager';
  const departments = (overview.departments || []) as Array<{ id: string; name: string; type: string; branch_id: string; branch_name: string; is_active: number }>;
  const metrics = overview.metrics as {
    totalRevenue: number;
    dailySales: number;
    weeklySales: number;
    monthlySales: number;
    annualSales: number;
    accommodationRevenue: number;
    foodAndBeverageRevenue: number;
    cogs: number;
    operatingExpenses: number;
    grossProfit: number;
    netProfit: number;
    hasRecordedExpenses: boolean;
    totalInventoryValue: number;
    outstandingPayments: number;
    damagedGoodsValue: number;
    expiredGoodsValue: number;
    returnedGoodsValue: number;
    roomOccupancy: { totalRooms: number; occupiedRooms: number; reservedRooms: number; availableRooms: number; occupancyRatePct: number };
    salesByDepartment: Array<{ departmentId: string; departmentName: string; departmentType: string; total: number }>;
    salesByBranch: Array<{ branchId: string; branchName: string; total: number }>;
    branchBreakdown: Array<{
      branchId: string;
      branchName: string;
      city: string;
      revenue: number;
      expenses: number;
      inventoryValue: number;
      roomsCount: number;
      openAlertsCount: number;
    }>;
    salesByEmployee: Array<{
      userId: string;
      fullName: string;
      role: string;
      departmentName: string;
      branchName: string;
      total: number;
      txCount: number;
      ordersProcessed: number;
      refundsCount: number;
      refundsTotal: number;
      discrepanciesCount: number;
      discrepanciesValue: number;
    }>;
    monthlyComparison: { currentMonth: number; previousMonth: number };
    paymentReconciliation: Array<{ method: string; total: number }>;
  };

  const openAlerts = (overview.openAlerts || []) as Array<Record<string, unknown>>;
  const pendingApprovalsCount = Number(overview.pendingApprovalsCount || 0);
  const lowStock = (overview.lowStockProducts || []) as Array<Record<string, unknown>>;
  const recentOrders = (overview.recentOrders || []) as Array<Record<string, unknown>>;
  const recentBookings = (overview.recentBookings || []) as Array<Record<string, unknown>>;
  const currency = String(business?.currency || 'NGN');

  const kitchenSales = metrics.salesByDepartment.filter((d) => d.departmentType === 'kitchen').reduce((a, b) => a + b.total, 0);
  const barSales = metrics.salesByDepartment.filter((d) => d.departmentType === 'bar').reduce((a, b) => a + b.total, 0);

  const navItems: NavItem[] = [
    { id: 'overview', label: 'Overview', icon: <BarChart3 className="w-4 h-4" /> },
    { id: 'branches', label: 'Branches', icon: <Building2 className="w-4 h-4" /> },
    { id: 'departments', label: 'Departments', icon: <Layers className="w-4 h-4" /> },
    { id: 'employees', label: 'Employees & Perf.', icon: <Users className="w-4 h-4" /> },
    { id: 'enterprise-ops', label: 'HR, Procurement & Hotel', icon: <Briefcase className="w-4 h-4" /> },
    { id: 'smart-menu', label: 'Smart Menu & Planner', icon: <UtensilsCrossed className="w-4 h-4" /> },
    { id: 'inventory', label: 'Inventory & QR', icon: <Package className="w-4 h-4" />, badge: lowStock.length },
    { id: 'sales', label: 'Sales & Orders', icon: <ShoppingBag className="w-4 h-4" /> },
    { id: 'deliveries', label: 'Deliveries & Riders', icon: <Truck className="w-4 h-4" /> },
    { id: 'bookings', label: 'Bookings', icon: <BedDouble className="w-4 h-4" /> },
    { id: 'cashiers', label: 'Cashiers & Audits', icon: <ClipboardCheck className="w-4 h-4" /> },
    { id: 'approvals', label: 'Approvals', icon: <ShieldCheck className="w-4 h-4" />, badge: pendingApprovalsCount },
    { id: 'accounting', label: 'Expenses & P&L', icon: <Calculator className="w-4 h-4" /> },
    { id: 'reports', label: 'Reports', icon: <FileBarChart className="w-4 h-4" /> },
    { id: 'loss-prevention', label: 'Loss Prevention', icon: <ShieldAlert className="w-4 h-4" />, badge: openAlerts.length },
    { id: 'payment-settings', label: 'Payment Settings', icon: <CreditCard className="w-4 h-4" /> },
    { id: 'subscription', label: 'Subscription & Billing', icon: <Award className="w-4 h-4" /> },
    { id: 'onboarding', label: 'Onboarding Setup', icon: <Sparkles className="w-4 h-4" /> },
    { id: 'settings', label: 'Settings', icon: <Settings className="w-4 h-4" /> },
  ];

  return (
    <PortalShell
      portalTitle={String(business?.name || 'CEO Portal')}
      subtitle="Executive Management • Multi-Branch Operations & Loss Prevention"
      businessLogoUrl={String(business?.logo_url || '')}
      userId={sessionUserId}
      userName="Executive Management"
      userRoleLabel={String(business?.category || 'Hospitality')}
      sessionPolicy={sessionPolicy}
      logoutRedirectPath="/login"
      navItems={navItems}
      activeTab={activeTab}
      onSelectTab={setActiveTab}
      showOfflineBar
      onSynced={loadAll}
    >
      <div className="space-y-6">
        {/* Subscription & 7-Day Free Trial Status Alert Strip */}
        {subBanner &&
          (subBanner.isTrial ||
            ['pending_payment', 'expiring_soon', 'grace_period', 'expired', 'suspended', 'cancelled'].includes(
              subBanner.status
            )) && (
          <div className={`rounded-2xl border px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs ${
            subBanner.status === 'expiring_soon'
              ? 'border-amber-500/40 bg-amber-500/10 text-amber-200'
              : subBanner.isTrial && subBanner.status === 'active'
              ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200'
              : 'border-rose-500/40 bg-rose-500/10 text-rose-200'
          }`}>
            <div>
              <strong>
                {subBanner.isTrial ? '7-Day Enterprise Free Trial' : `GNV Subscription (${subBanner.planName})`} • Licence{' '}
                {subBanner.licenceNumber}:
              </strong>{' '}
              {subBanner.isTrial && subBanner.status === 'active'
                ? `${subBanner.remainingLabel || `${subBanner.remainingDays} day(s) left`} (expires ${
                    subBanner.trialEndsAt
                      ? new Intl.DateTimeFormat('en-NG', {
                          dateStyle: 'medium',
                          timeStyle: 'short',
                          timeZone: subBanner.businessTimezone || 'Africa/Lagos',
                        }).format(new Date(subBanner.trialEndsAt))
                      : '—'
                  }). Upgrade anytime to keep your team uninterrupted.`
                : subBanner.isTrial && subBanner.status === 'expiring_soon'
                  ? `Trial ends soon (${subBanner.remainingLabel || `${subBanner.remainingDays} day(s) remaining`}). Upgrade to Essential, Professional, or Enterprise before expiry.`
                  : subBanner.isTrial && subBanner.status === 'expired'
                    ? 'Your 7-day free trial has expired. All business records remain preserved—upgrade below to restore full operations.'
                    : subBanner.status === 'pending_payment'
                      ? 'Payment confirmation or email verification required to activate full property operations.'
                      : subBanner.status === 'expiring_soon'
                        ? `Expires in ${subBanner.remainingDays} day(s). Renew early to extend cleanly from your current expiry date.`
                        : subBanner.status === 'grace_period'
                          ? 'Grace period active. Renew immediately to avoid operational restriction.'
                          : subBanner.status === 'suspended'
                            ? `Account suspended${subBanner.suspensionReason ? `: ${subBanner.suspensionReason}` : ''}.`
                            : 'Subscription expired. All records remain preserved — renew below to restore full operations.'}
            </div>
            <button
              type="button"
              onClick={() => setActiveTab('subscription')}
              className="rounded-xl bg-sky-600 hover:bg-sky-500 text-white px-3.5 py-1.5 font-semibold shrink-0"
            >
              {subBanner.isTrial ? 'Upgrade Plan' : 'Manage Subscription & Pay'}
            </button>
          </div>
        )}

        {/* Branch Filter & Status Strip */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <select
              value={branchFilter}
              onChange={(e) => setBranchFilter(e.target.value)}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium"
            >
              <option value="">All Branches Consolidated ({branches.length})</option>
              {branches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name} ({b.city}){b.status === 'temporarily_closed' ? ' [Closed]' : b.status === 'archived' ? ' [Archived]' : ''}
                </option>
              ))}
            </select>
            {msg && (
              <span
                className={`text-xs px-3 py-1 rounded-lg ${
                  msgTone === 'error'
                    ? 'bg-rose-500/15 text-rose-300 border border-rose-500/40'
                    : 'bg-emerald-500/15 text-emerald-400'
                }`}
              >
                {msg}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <a
              href="/accountant"
              className="text-xs px-3 py-1.5 rounded-xl bg-sky-600/20 text-sky-400 border border-sky-500/40 hover:bg-sky-600 hover:text-white font-semibold transition"
            >
              Central Accountant Portal →
            </a>
            <a
              href="/staff"
              className="text-xs px-3 py-1.5 rounded-xl border border-[var(--border-subtle)] hover:bg-[var(--bg-elevated)] font-medium"
            >
              Staff Operations →
            </a>
          </div>
        </div>

        {/* OVERVIEW */}
        {activeTab === 'overview' && (
          <div className="space-y-6">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 sm:gap-4">
              {[
                ['Total Revenue', formatMoney(metrics.totalRevenue, currency), `Today: ${formatMoney(metrics.dailySales, currency)}`, 'text-emerald-400'],
                ['Gross Profit (Rev - COGS)', formatMoney(metrics.grossProfit, currency), `COGS: ${formatMoney(metrics.cogs, currency)}`, 'text-sky-400'],
                ['Net Profit (After Expenses)', formatMoney(metrics.netProfit, currency), `Expenses: ${formatMoney(metrics.operatingExpenses, currency)}`, metrics.netProfit >= 0 ? 'text-emerald-400' : 'text-rose-400'],
                ['Inventory Valuation', formatMoney(metrics.totalInventoryValue, currency), `${lowStock.length} low-stock item(s)`, 'text-[var(--text-primary)]'],
                ['Weekly / Monthly Sales', formatMoney(metrics.weeklySales, currency), `Month: ${formatMoney(metrics.monthlySales, currency)}`, 'text-[var(--text-primary)]'],
                ['Room Occupancy', `${metrics.roomOccupancy.occupancyRatePct}%`, `${metrics.roomOccupancy.occupiedRooms}/${metrics.roomOccupancy.totalRooms} occupied`, 'text-sky-400'],
                ['Outstanding Balances', formatMoney(metrics.outstandingPayments, currency), 'Unpaid orders & folios', 'text-amber-400'],
                ['Open Loss Prevention Alerts', String(openAlerts.length), `Damaged: ${formatMoney(metrics.damagedGoodsValue, currency)}`, openAlerts.length > 0 ? 'text-rose-400' : 'text-emerald-400'],
              ].map(([label, val, sub, cls]) => (
                <div key={String(label)} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 sm:p-4 min-w-0">
                  <div className="text-[11px] text-[var(--text-secondary)] truncate">{label}</div>
                  <div className={`text-sm sm:text-xl font-bold tabular-nums break-words mt-1 ${cls}`}>{val}</div>
                  <div className="text-[10px] sm:text-[11px] text-[var(--text-secondary)] mt-0.5 break-words">{sub}</div>
                </div>
              ))}
            </div>

            {!metrics.hasRecordedExpenses && (
              <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-300 flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>
                  Note: No operating expenses have been logged yet. Net Profit currently equals Gross Profit minus COGS — log utilities, payroll, and rent under <strong>Expenses & P&L</strong> for complete net profit accuracy.
                </span>
              </div>
            )}

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
              <ComparisonPairChart
                title="Kitchen vs Bar Revenue"
                leftLabel="Kitchen Sales"
                leftValue={kitchenSales}
                rightLabel="Bar Sales"
                rightValue={barSales}
                formatValue={(v) => formatMoney(v, currency)}
              />
              <ComparisonPairChart
                title="Reception (Accommodation) vs Restaurant & Bar"
                leftLabel="Accommodation"
                leftValue={metrics.accommodationRevenue}
                rightLabel="Orders (Food & Drinks)"
                rightValue={metrics.foodAndBeverageRevenue}
                formatValue={(v) => formatMoney(v, currency)}
              />
              <HorizontalBarChart
                title="Sales by Department"
                data={metrics.salesByDepartment.map((d) => ({ id: d.departmentId, label: d.departmentName, value: d.total, meta: d.departmentType }))}
                formatValue={(v) => formatMoney(v, currency)}
              />
              <HorizontalBarChart
                title="Employee Sales Performance"
                accentClass="bg-emerald-500"
                data={metrics.salesByEmployee.map((e) => ({ id: e.userId, label: e.fullName, value: e.total, meta: `${e.txCount} tx` }))}
                formatValue={(v) => formatMoney(v, currency)}
              />
              <HorizontalBarChart
                title="Branch Performance Comparison"
                accentClass="bg-indigo-500"
                data={metrics.salesByBranch.map((b) => ({ id: b.branchId, label: b.branchName, value: b.total }))}
                formatValue={(v) => formatMoney(v, currency)}
              />
              <ComparisonPairChart
                title="Current Month vs Previous Month"
                leftLabel="Current Month"
                leftValue={metrics.monthlyComparison.currentMonth}
                rightLabel="Previous Month"
                rightValue={metrics.monthlyComparison.previousMonth}
                formatValue={(v) => formatMoney(v, currency)}
              />
            </div>

            {metrics.branchBreakdown && metrics.branchBreakdown.length > 0 && (
              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 sm:p-5 space-y-3">
                <h3 className="text-sm font-semibold">Multi-Branch Separation & Performance Matrix</h3>
                <div className="md:hidden space-y-2.5 text-xs">
                  {metrics.branchBreakdown.map((br) => (
                    <div key={br.branchId} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-3 space-y-1.5">
                      <div className="flex items-center justify-between">
                        <button type="button" onClick={() => setBranchFilter(br.branchId)} className="font-bold text-sky-400 hover:underline">
                          {br.branchName} ({br.city})
                        </button>
                        <span className={`text-[11px] font-bold ${br.openAlertsCount > 0 ? 'text-rose-400' : 'text-emerald-400'}`}>
                          {br.openAlertsCount} alerts
                        </span>
                      </div>
                      <div className="grid grid-cols-2 gap-1.5 text-[11px] tabular-nums">
                        <div>Rev: <strong className="text-emerald-400">{formatMoney(br.revenue, currency)}</strong></div>
                        <div>Exp: <strong className="text-rose-400">{formatMoney(br.expenses, currency)}</strong></div>
                        <div>Stock: <strong>{formatMoney(br.inventoryValue, currency)}</strong></div>
                        <div>Rooms: <strong>{br.roomsCount}</strong></div>
                      </div>
                    </div>
                  ))}
                </div>
                <div className="hidden md:block overflow-x-auto">
                <table className="w-full text-xs text-left">
                  <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                    <tr>
                      <th className="py-2 pr-3">Branch</th>
                      <th className="py-2 pr-3">City</th>
                      <th className="py-2 pr-3">Revenue</th>
                      <th className="py-2 pr-3">Expenses</th>
                      <th className="py-2 pr-3">Inventory Value</th>
                      <th className="py-2 pr-3">Rooms</th>
                      <th className="py-2">Open Alerts</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-subtle)]">
                    {metrics.branchBreakdown.map((br) => (
                      <tr key={br.branchId} className="hover:bg-[var(--bg-elevated)]/40">
                        <td className="py-2 pr-3 font-bold">
                          <button type="button" onClick={() => setBranchFilter(br.branchId)} className="text-sky-400 hover:underline">
                            {br.branchName}
                          </button>
                        </td>
                        <td className="py-2 pr-3">{br.city}</td>
                        <td className="py-2 pr-3 tabular-nums font-semibold text-emerald-400">{formatMoney(br.revenue, currency)}</td>
                        <td className="py-2 pr-3 tabular-nums text-rose-400">{formatMoney(br.expenses, currency)}</td>
                        <td className="py-2 pr-3 tabular-nums">{formatMoney(br.inventoryValue, currency)}</td>
                        <td className="py-2 pr-3 tabular-nums">{br.roomsCount}</td>
                        <td className={`py-2 tabular-nums font-bold ${br.openAlertsCount > 0 ? 'text-rose-400' : 'text-emerald-400'}`}>
                          {br.openAlertsCount}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                </div>
              </div>
            )}
          </div>
        )}

        {/* BRANCHES */}
        {activeTab === 'branches' && (
          <BranchManagementPanel
            currency={currency}
            employees={employees.map((e) => ({
              user_id: String(e.user_id),
              full_name: String(e.full_name),
              role: String(e.role),
              status: String(e.status || 'active'),
            }))}
            canManageBranches={canManageBranches}
            onNavigateTab={setActiveTab}
            onChanged={loadAll}
          />
        )}

        {/* DEPARTMENTS */}
        {activeTab === 'departments' && (
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 text-xs">
            <div className="lg:col-span-2 grid grid-cols-1 sm:grid-cols-2 gap-3">
              {departments.map((d) => (
                <div key={d.id} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 flex flex-col justify-between gap-2">
                  <div>
                    <div className="flex justify-between items-center">
                      <span className="font-bold text-sm">{d.name}</span>
                      <span className="px-2 py-0.5 rounded-md bg-[var(--bg-elevated)] uppercase text-[10px]">{d.type}</span>
                    </div>
                    <div className="text-[var(--text-secondary)]">{d.branch_name}</div>
                  </div>
                  <button
                    type="button"
                    onClick={async () => {
                      const res = await fetch('/api/manager/departments', {
                        method: 'PATCH',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ id: d.id, isActive: !d.is_active }),
                      });
                      const json = await res.json();
                      setMsg(res.ok ? 'Department status updated.' : json.error);
                      loadAll();
                    }}
                    className={`w-fit px-2.5 py-1 rounded-lg border text-[11px] ${d.is_active ? 'border-rose-500/40 text-rose-400' : 'border-emerald-500/40 text-emerald-400'}`}
                  >
                    {d.is_active ? 'Deactivate Department' : 'Reactivate'}
                  </button>
                </div>
              ))}
            </div>
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                try {
                  const res = await fetch('/api/manager/departments', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(deptForm),
                  });
                  const json = await res.json().catch(() => ({}));
                  if (!res.ok) {
                    showMsg(json.error || 'Could not create department.', true);
                    return;
                  }
                  setDeptForm((d) => ({ ...d, name: '', description: '' }));
                  showMsg('Department created.');
                  loadAll();
                } catch {
                  showMsg('Network error while creating department.', true);
                }
              }}
              className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 h-fit"
            >
              <h3 className="text-sm font-semibold">Create Department</h3>
              <select value={deptForm.branchId} onChange={(e) => setDeptForm((d) => ({ ...d, branchId: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2">
                {nonArchivedBranches.map((b) => (
                  <option key={b.id} value={b.id}>{b.name}</option>
                ))}
              </select>
              <input required placeholder="Department Name (e.g. Spa & Wellness)" value={deptForm.name} onChange={(e) => setDeptForm((d) => ({ ...d, name: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
              <select value={deptForm.type} onChange={(e) => setDeptForm((d) => ({ ...d, type: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2">
                <option value="reception">Reception</option>
                <option value="kitchen">Kitchen</option>
                <option value="bar">Bar</option>
                <option value="laundry">Laundry</option>
                <option value="housekeeping">Housekeeping</option>
                <option value="spa">Spa</option>
                <option value="pool">Swimming Pool</option>
                <option value="events">Event Centre</option>
                <option value="room_service">Room Service</option>
                <option value="security">Security</option>
                <option value="maintenance">Maintenance</option>
                <option value="custom">Custom Department</option>
              </select>
              <button type="submit" className="w-full rounded-xl bg-sky-600 text-white py-2 font-semibold">
                Add Department
              </button>
            </form>
          </div>
        )}

        {/* EMPLOYEES & PERFORMANCE TRACKING */}
        {activeTab === 'employees' && (
          <div className="space-y-6 text-xs">
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 overflow-x-auto space-y-3">
              <h3 className="text-sm font-semibold">Employee Performance & Accountability Scorecard</h3>
              <table className="w-full text-left">
                <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                  <tr>
                    <th className="py-2 pr-3">Employee</th>
                    <th className="py-2 pr-3">Branch / Dept</th>
                    <th className="py-2 pr-3">Orders Processed</th>
                    <th className="py-2 pr-3">Transactions</th>
                    <th className="py-2 pr-3">Sales Recorded</th>
                    <th className="py-2 pr-3">Refunds</th>
                    <th className="py-2">Discrepancies</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {metrics.salesByEmployee.map((ep) => (
                    <tr key={ep.userId}>
                      <td className="py-2 pr-3">
                        <div className="font-semibold">{ep.fullName}</div>
                        <div className="text-[11px] uppercase text-[var(--text-secondary)]">{ep.role}</div>
                      </td>
                      <td className="py-2 pr-3">{ep.branchName} / {ep.departmentName}</td>
                      <td className="py-2 pr-3 tabular-nums font-semibold">{ep.ordersProcessed}</td>
                      <td className="py-2 pr-3 tabular-nums">{ep.txCount}</td>
                      <td className="py-2 pr-3 tabular-nums font-bold text-emerald-400">{formatMoney(ep.total, currency)}</td>
                      <td className="py-2 pr-3 tabular-nums text-amber-400">
                        {ep.refundsCount} ({formatMoney(ep.refundsTotal, currency)})
                      </td>
                      <td className={`py-2 tabular-nums font-bold ${ep.discrepanciesCount > 0 ? 'text-rose-400' : 'text-emerald-400'}`}>
                        {ep.discrepanciesCount} ({formatMoney(ep.discrepanciesValue, currency)})
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
              <div className="lg:col-span-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 overflow-x-auto">
                <h3 className="text-sm font-semibold mb-3">Individual Staff Accounts ({employees.length})</h3>
              <table className="w-full text-left">
                <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                  <tr>
                    <th className="py-2 pr-3">Employee</th>
                    <th className="py-2 pr-3">Role / Branch & Dept</th>
                    <th className="py-2 pr-3">Status</th>
                    <th className="py-2">Control</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {employees.map((e) => {
                    const delegatedIds = Array.isArray(e.delegatedBranchIds)
                      ? (e.delegatedBranchIds as string[])
                      : [];
                    return (
                    <tr key={String(e.id)}>
                      <td className="py-2 pr-3">
                        <div className="font-semibold">{String(e.full_name)}</div>
                        <div className="text-[11px] text-[var(--text-secondary)]">{String(e.email)} • {String(e.employee_code)}</div>
                      </td>
                      <td className="py-2 pr-3">
                        <div className="uppercase font-medium">{String(e.role)}</div>
                        <div className="text-[11px] text-[var(--text-secondary)]">
                          {String(e.branch_name || 'Primary Branch')} • {String(e.department_name || 'All Departments')}
                        </div>
                        {delegatedIds.length > 0 && (
                          <div className="text-[10px] text-purple-300 mt-0.5">
                            +{delegatedIds.length} delegated branch(es)
                          </div>
                        )}
                      </td>
                      <td className="py-2 pr-3">
                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${e.status === 'active' ? 'bg-emerald-500/15 text-emerald-400' : 'bg-rose-500/15 text-rose-400'}`}>
                          {String(e.status)}
                        </span>
                      </td>
                      <td className="py-2">
                        {e.role !== 'ceo' && (
                          <div className="flex flex-wrap gap-1.5">
                            <button
                              type="button"
                              onClick={() => {
                                setEditingEmployee(e);
                                setEmpTransferForm({
                                  branchId: String(e.branch_id || ''),
                                  departmentId: String(e.department_id || ''),
                                  role: String(e.role || 'waiter'),
                                  status: String(e.status || 'active'),
                                  delegatedBranchIds: delegatedIds,
                                });
                              }}
                              className="px-2.5 py-1 rounded-lg border border-sky-500/40 text-sky-400 hover:bg-sky-500/15"
                            >
                              Transfer / Edit
                            </button>
                            <button
                              type="button"
                              onClick={async () => {
                                try {
                                  const res = await fetch('/api/manager/employees', {
                                    method: 'PATCH',
                                    headers: { 'Content-Type': 'application/json' },
                                    body: JSON.stringify({ id: e.id, status: e.status === 'active' ? 'suspended' : 'active' }),
                                  });
                                  const json = await res.json().catch(() => ({}));
                                  if (!res.ok) {
                                    showMsg(json.error || 'Could not update employee status.', true);
                                    return;
                                  }
                                  showMsg(e.status === 'active' ? 'Employee suspended.' : 'Employee reactivated.');
                                  loadAll();
                                } catch {
                                  showMsg('Network error while updating employee status.', true);
                                }
                              }}
                              className="px-2.5 py-1 rounded-lg border border-[var(--border-subtle)]"
                            >
                              {e.status === 'active' ? 'Suspend' : 'Reactivate'}
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <form
              onSubmit={async (e) => {
                e.preventDefault();
                try {
                  const res = await fetch('/api/manager/employees', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ ...empForm, departmentId: empForm.departmentId || null }),
                  });
                  const json = await res.json().catch(() => ({}));
                  showMsg(res.ok ? `Staff account created for ${json.fullName}` : json.error || 'Could not create employee.', !res.ok);
                  if (res.ok) {
                    setEmpForm((f) => ({ ...f, fullName: '', email: '', phone: '', password: '' }));
                    loadAll();
                  }
                } catch {
                  showMsg('Network error while creating employee account.', true);
                }
              }}
              className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 h-fit"
            >
              <h3 className="text-sm font-semibold">Create Individual Staff Account</h3>
              <input required placeholder="Full Name" value={empForm.fullName} onChange={(e) => setEmpForm((f) => ({ ...f, fullName: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
              <input type="email" required placeholder="Unique Staff Email" value={empForm.email} onChange={(e) => setEmpForm((f) => ({ ...f, email: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
              <input type="password" required minLength={6} placeholder="Initial Password (min 6)" value={empForm.password} onChange={(e) => setEmpForm((f) => ({ ...f, password: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
              <select value={empForm.role} onChange={(e) => setEmpForm((f) => ({ ...f, role: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2">
                <option value="receptionist">Receptionist</option>
                <option value="kitchen">Kitchen Staff</option>
                <option value="bar">Bar Attendant</option>
                <option value="waiter">Waiter / Waitress</option>
                <option value="cashier">Cashier</option>
                <option value="housekeeping">Housekeeping / Laundry</option>
                <option value="storekeeper">Storekeeper</option>
                <option value="inventory_officer">Inventory Officer</option>
                <option value="accountant">Accountant</option>
                <option value="security">Security Personnel</option>
                <option value="supervisor">Supervisor</option>
                <option value="branch_manager">Branch Manager</option>
                <option value="manager">General Manager</option>
              </select>
              <select
                value={empForm.branchId}
                onChange={(e) => {
                  const nextBranchId = e.target.value;
                  setEmpForm((f) => ({
                    ...f,
                    branchId: nextBranchId,
                    departmentId:
                      departments.some((d) => d.id === f.departmentId && d.branch_id === nextBranchId)
                        ? f.departmentId
                        : '',
                  }));
                }}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              >
                {nonArchivedBranches.map((b) => (
                  <option key={b.id} value={b.id}>{b.name}</option>
                ))}
              </select>
              <select value={empForm.departmentId} onChange={(e) => setEmpForm((f) => ({ ...f, departmentId: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2">
                <option value="">All Departments (Management)</option>
                {departments
                  .filter((d) => !empForm.branchId || d.branch_id === empForm.branchId)
                  .map((d) => (
                    <option key={d.id} value={d.id}>{d.name} ({d.branch_name})</option>
                  ))}
              </select>
              <button type="submit" className="w-full rounded-xl bg-emerald-600 text-white py-2 font-semibold">
                Create Employee Account
              </button>
            </form>
            </div>

            {/* EMPLOYEE BRANCH TRANSFER & DELEGATION MODAL */}
            {editingEmployee && (
              <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4 overflow-y-auto">
                <form
                  onSubmit={async (e) => {
                    e.preventDefault();
                    try {
                      const res = await fetch('/api/manager/employees', {
                        method: 'PATCH',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                          id: editingEmployee.id,
                          branchId: empTransferForm.branchId,
                          departmentId: empTransferForm.departmentId || null,
                          role: empTransferForm.role,
                          status: empTransferForm.status,
                          ...(canDelegateBranches ? { delegatedBranchIds: empTransferForm.delegatedBranchIds } : {}),
                        }),
                      });
                      const json = await res.json().catch(() => ({}));
                      showMsg(
                        res.ok
                          ? `Updated branch assignment for ${String(editingEmployee.full_name)}. Active sessions rotated cleanly.`
                          : json.error || 'Could not update employee assignment.',
                        !res.ok
                      );
                      if (res.ok) {
                        setEditingEmployee(null);
                        loadAll();
                      }
                    } catch {
                      showMsg('Network error while updating employee assignment.', true);
                    }
                  }}
                  className="w-full max-w-lg rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 space-y-4 max-h-[90vh] overflow-y-auto"
                >
                  <div className="flex items-center justify-between">
                    <h3 className="text-sm font-bold">
                      Edit / Transfer Staff — {String(editingEmployee.full_name)}
                    </h3>
                    <button type="button" onClick={() => setEditingEmployee(null)} className="text-[var(--text-secondary)]">
                      Close
                    </button>
                  </div>
                  <div className="rounded-xl border border-sky-500/30 bg-sky-500/10 p-3 text-[11px] text-sky-200">
                    Transferring an employee&apos;s primary branch or multi-branch delegations updates their access scope immediately and rotates active sessions for security.
                  </div>
                  <div className="space-y-3">
                    <div>
                      <label className="block text-[11px] text-[var(--text-secondary)] mb-1">Primary Branch</label>
                      <select
                        value={empTransferForm.branchId}
                        onChange={(e) => {
                          const nextBr = e.target.value;
                          setEmpTransferForm((f) => ({
                            ...f,
                            branchId: nextBr,
                            departmentId: departments.some((d) => d.id === f.departmentId && d.branch_id === nextBr)
                              ? f.departmentId
                              : '',
                            delegatedBranchIds: f.delegatedBranchIds.filter((id) => id !== nextBr),
                          }));
                        }}
                        className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                      >
                        {nonArchivedBranches.map((b) => (
                          <option key={b.id} value={b.id}>{b.name} ({b.city})</option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-[11px] text-[var(--text-secondary)] mb-1">Department</label>
                      <select
                        value={empTransferForm.departmentId}
                        onChange={(e) => setEmpTransferForm((f) => ({ ...f, departmentId: e.target.value }))}
                        className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                      >
                        <option value="">All Departments in Branch (Management / Floating)</option>
                        {departments
                          .filter((d) => !empTransferForm.branchId || d.branch_id === empTransferForm.branchId)
                          .map((d) => (
                            <option key={d.id} value={d.id}>{d.name}</option>
                          ))}
                      </select>
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="block text-[11px] text-[var(--text-secondary)] mb-1">Role</label>
                        <select
                          value={empTransferForm.role}
                          onChange={(e) => setEmpTransferForm((f) => ({ ...f, role: e.target.value }))}
                          className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                        >
                          <option value="receptionist">Receptionist</option>
                          <option value="kitchen">Kitchen Staff</option>
                          <option value="bar">Bar Attendant</option>
                          <option value="waiter">Waiter / Waitress</option>
                          <option value="cashier">Cashier</option>
                          <option value="housekeeping">Housekeeping</option>
                          <option value="storekeeper">Storekeeper</option>
                          <option value="inventory_officer">Inventory Officer</option>
                          <option value="accountant">Accountant</option>
                          <option value="security">Security</option>
                          <option value="supervisor">Supervisor</option>
                          <option value="branch_manager">Branch Manager</option>
                          <option value="manager">General Manager</option>
                        </select>
                      </div>
                      <div>
                        <label className="block text-[11px] text-[var(--text-secondary)] mb-1">Account Status</label>
                        <select
                          value={empTransferForm.status}
                          onChange={(e) => setEmpTransferForm((f) => ({ ...f, status: e.target.value }))}
                          className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                        >
                          <option value="active">Active</option>
                          <option value="suspended">Suspended</option>
                          <option value="archived">Archived</option>
                        </select>
                      </div>
                    </div>

                    {canDelegateBranches && (
                      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-3 space-y-2">
                        <div className="font-semibold text-[11px]">
                          Additional Delegated Branches (Multi-Branch Access)
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-36 overflow-y-auto">
                          {nonArchivedBranches
                            .filter((b) => b.id !== empTransferForm.branchId)
                            .map((b) => {
                              const checked = empTransferForm.delegatedBranchIds.includes(b.id);
                              return (
                                <label key={b.id} className="inline-flex items-center gap-2 cursor-pointer text-[11px]">
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onChange={(e) => {
                                      setEmpTransferForm((f) => ({
                                        ...f,
                                        delegatedBranchIds: e.target.checked
                                          ? [...f.delegatedBranchIds, b.id]
                                          : f.delegatedBranchIds.filter((id) => id !== b.id),
                                      }));
                                    }}
                                  />
                                  <span className="truncate">{b.name}</span>
                                </label>
                              );
                            })}
                        </div>
                      </div>
                    )}
                  </div>
                  <div className="flex justify-end gap-2 pt-2">
                    <button
                      type="button"
                      onClick={() => setEditingEmployee(null)}
                      className="px-4 py-2 rounded-xl border border-[var(--border-subtle)]"
                    >
                      Cancel
                    </button>
                    <button type="submit" className="px-4 py-2 rounded-xl bg-sky-600 text-white font-semibold">
                      Save Changes
                    </button>
                  </div>
                </form>
              </div>
            )}
          </div>
        )}

        {/* SMART MENU & 7-DAY PLANNER */}
        {activeTab === 'smart-menu' && (
          <SmartMenuManagerPanel
            currency={currency}
            branchId={branchFilter}
            branches={branches}
            departments={departments}
            onChanged={loadAll}
          />
        )}

        {/* INVENTORY & ROOMS & QR */}
        {activeTab === 'inventory' && (
          <InventoryManagerPanel
            currency={currency}
            branchId={branchFilter}
            branches={branches}
            departments={departments}
            employees={employees.map((e) => ({
              user_id: String(e.user_id),
              full_name: String(e.full_name),
              role: String(e.role),
            }))}
            onChanged={loadAll}
          />
        )}

        {/* CASHIERS & STOCK AUDITS */}
        {activeTab === 'cashiers' && (
          <CashiersAndStockAuditsPanel currency={currency} branchId={branchFilter} />
        )}

        {/* MANAGEMENT APPROVALS */}
        {activeTab === 'approvals' && (
          <ApprovalsManagerPanel currency={currency} branchId={branchFilter} onChanged={loadAll} />
        )}

        {/* SALES & ORDERS */}
        {activeTab === 'sales' && (
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 sm:p-5 space-y-3">
            <h3 className="text-sm font-semibold">Recent Master Orders</h3>
            <div className="md:hidden space-y-2.5 text-xs">
              {recentOrders.map((o) => (
                <div key={String(o.id)} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-3 space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono font-bold text-sky-400">{String(o.order_ref)}</span>
                    <span className="uppercase text-[10px] font-bold">{String(o.status)}</span>
                  </div>
                  <div className="font-semibold">{String(o.customer_name)} • {String(o.branch_name)}</div>
                  <div className="text-[11px] tabular-nums">
                    Paid {formatMoney(Number(o.amount_paid), currency)} / {formatMoney(Number(o.total_amount), currency)}
                  </div>
                </div>
              ))}
            </div>
            <div className="hidden md:block overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                <tr>
                  <th className="py-2 pr-3">Order Ref</th>
                  <th className="py-2 pr-3">Guest</th>
                  <th className="py-2 pr-3">Branch</th>
                  <th className="py-2 pr-3">Total / Paid</th>
                  <th className="py-2">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {recentOrders.map((o) => (
                  <tr key={String(o.id)}>
                    <td className="py-2 pr-3 font-mono font-bold text-sky-400">{String(o.order_ref)}</td>
                    <td className="py-2 pr-3">{String(o.customer_name)}</td>
                    <td className="py-2 pr-3">{String(o.branch_name)}</td>
                    <td className="py-2 pr-3 tabular-nums">
                      {formatMoney(Number(o.amount_paid), currency)} / {formatMoney(Number(o.total_amount), currency)}
                    </td>
                    <td className="py-2 uppercase text-[11px]">{String(o.status)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
          </div>
        )}

        {/* BOOKINGS */}
        {activeTab === 'bookings' && (
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 overflow-x-auto">
            <h3 className="text-sm font-semibold mb-3">Property Room Reservations</h3>
            <table className="w-full text-xs text-left">
              <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                <tr>
                  <th className="py-2 pr-3">Booking Ref</th>
                  <th className="py-2 pr-3">Guest</th>
                  <th className="py-2 pr-3">Room / Branch</th>
                  <th className="py-2 pr-3">Stay</th>
                  <th className="py-2 pr-3">Total / Balance</th>
                  <th className="py-2">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {recentBookings.map((b) => (
                  <tr key={String(b.id)}>
                    <td className="py-2 pr-3 font-mono font-bold text-sky-400">{String(b.booking_ref)}</td>
                    <td className="py-2 pr-3">{String(b.guest_name)}</td>
                    <td className="py-2 pr-3">Room {String(b.room_number)} ({String(b.branch_name)})</td>
                    <td className="py-2 pr-3">{String(b.check_in_date)} → {String(b.check_out_date)}</td>
                    <td className="py-2 pr-3 tabular-nums">
                      {formatMoney(Number(b.total_amount), currency)} (Bal: {formatMoney(Number(b.balance_due), currency)})
                    </td>
                    <td className="py-2 uppercase text-[11px]">{String(b.status)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/* EXPENSES & ACCOUNTING P&L */}
        {activeTab === 'accounting' && (
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 text-xs">
            <div className="lg:col-span-2 space-y-4">
              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 grid grid-cols-2 sm:grid-cols-3 gap-4">
                <div><div className="text-[var(--text-secondary)]">Total Sales Revenue</div><div className="text-base font-bold tabular-nums">{formatMoney(metrics.totalRevenue, currency)}</div></div>
                <div><div className="text-[var(--text-secondary)]">Cost of Goods Sold (COGS)</div><div className="text-base font-bold tabular-nums text-amber-400">{formatMoney(metrics.cogs, currency)}</div></div>
                <div><div className="text-[var(--text-secondary)]">Gross Profit</div><div className="text-base font-bold tabular-nums text-sky-400">{formatMoney(metrics.grossProfit, currency)}</div></div>
                <div><div className="text-[var(--text-secondary)]">Operating Expenses</div><div className="text-base font-bold tabular-nums text-rose-400">{formatMoney(metrics.operatingExpenses, currency)}</div></div>
                <div><div className="text-[var(--text-secondary)]">Net Profit</div><div className="text-base font-bold tabular-nums text-emerald-400">{formatMoney(metrics.netProfit, currency)}</div></div>
                <div><div className="text-[var(--text-secondary)]">Payment Channels</div><div className="text-[11px] mt-1">{metrics.paymentReconciliation.map((p) => `${p.method}: ${formatMoney(p.total, currency)}`).join(' • ') || 'None'}</div></div>
              </div>

              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 overflow-x-auto">
                <h3 className="text-sm font-semibold mb-3 flex items-center gap-2"><Wallet className="w-4 h-4 text-rose-400" /> Recorded Operating Expenses</h3>
                <table className="w-full text-left">
                  <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                    <tr><th className="py-2 pr-3">Date</th><th className="py-2 pr-3">Category</th><th className="py-2 pr-3">Description</th><th className="py-2">Amount</th></tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-subtle)]">
                    {expenses.map((ex) => (
                      <tr key={String(ex.id)}>
                        <td className="py-2 pr-3">{String(ex.expense_date)}</td>
                        <td className="py-2 pr-3 font-medium">{String(ex.category)}</td>
                        <td className="py-2 pr-3">{String(ex.description)}</td>
                        <td className="py-2 font-bold tabular-nums text-rose-400">{formatMoney(Number(ex.amount), currency)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <form
              onSubmit={async (e) => {
                e.preventDefault();
                try {
                  const res = await fetch('/api/manager/expenses', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ ...expForm, amount: Number(expForm.amount) }),
                  });
                  const json = await res.json().catch(() => ({}));
                  if (!res.ok) {
                    showMsg(json.error || 'Could not record operating expense.', true);
                    return;
                  }
                  setExpForm((f) => ({ ...f, description: '', amount: '' }));
                  showMsg('Operating expense recorded.');
                  loadAll();
                } catch {
                  showMsg('Network error while recording operating expense.', true);
                }
              }}
              className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 h-fit"
            >
              <h3 className="text-sm font-semibold flex items-center gap-2"><Receipt className="w-4 h-4 text-sky-400" /> Record Operating Expense</h3>
              <select value={expForm.category} onChange={(e) => setExpForm((f) => ({ ...f, category: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2">
                <option value="Utilities">Utilities / Power / Diesel</option>
                <option value="Payroll">Staff Salaries & Wages</option>
                <option value="Maintenance">Repairs & Maintenance</option>
                <option value="Rent">Property Rent / Lease</option>
                <option value="Marketing">Marketing & Promotions</option>
                <option value="Supplies">General Supplies</option>
              </select>
              <input required placeholder="Expense Description" value={expForm.description} onChange={(e) => setExpForm((f) => ({ ...f, description: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
              <input type="number" required min="1" step="0.01" placeholder="Amount" value={expForm.amount} onChange={(e) => setExpForm((f) => ({ ...f, amount: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
              <button type="submit" className="w-full rounded-xl bg-rose-600 text-white py-2 font-semibold">
                Log Expense
              </button>
            </form>
          </div>
        )}

        {/* REPORTS */}
        {activeTab === 'reports' && (
          <ReportsPanel currency={currency} branches={branches} departments={departments} />
        )}

        {/* LOSS PREVENTION */}
        {activeTab === 'loss-prevention' && <LossPreventionPanel currency={currency} branchId={branchFilter} />}

        {/* DELIVERIES & HYBRID RIDER CONTROL CENTRE */}
        {activeTab === 'deliveries' && (
          <DeliveryControlCentrePanel
            currency={currency}
            departments={departments as Array<{ id: string; name: string; default_prep_minutes?: number; response_sla_minutes?: number }>}
            onUpdated={loadAll}
          />
        )}

        {/* HR, PROCUREMENT & HOTEL OPERATIONS */}
        {activeTab === 'enterprise-ops' && (
          <EnterpriseOperationsPanel currency={currency} branches={branches} />
        )}

        {/* PAYMENT SETTINGS */}
        {activeTab === 'payment-settings' && <PaymentSettingsPanel branches={branches} onChanged={loadAll} />}

        {/* SUBSCRIPTION & LICENSING */}
        {activeTab === 'subscription' && (
          <SubscriptionManagementPanel
            initialSection="subscription"
            onNavigateTab={setActiveTab}
            onStatusUpdated={loadAll}
          />
        )}

        {/* ONBOARDING CHECKLIST */}
        {activeTab === 'onboarding' && (
          <SubscriptionManagementPanel
            initialSection="onboarding"
            onNavigateTab={setActiveTab}
            onStatusUpdated={loadAll}
          />
        )}

        {/* SETTINGS & DEVICE SECURITY & COMMUNICATION PREFERENCES */}
        {activeTab === 'settings' && (
          <div className="space-y-6">
            <SettingsPanel onSaved={loadAll} />
            <BusinessEmailPreferencesPanel />
            <div className="max-w-3xl">
              <DeviceSessionsPanel showTeamSessions />
            </div>
          </div>
        )}
      </div>
    </PortalShell>
  );
}
