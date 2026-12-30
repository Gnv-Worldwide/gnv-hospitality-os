'use client';

import React, { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { useRouter, useSearchParams } from 'next/navigation';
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
  FileText,
  KeyRound,
  Layers,
  PackageX,
  RefreshCw,
  Settings,
  ShieldAlert,
  ShieldCheck,
  ShoppingBag,
  Sparkles,
  Truck,
  Users,
} from 'lucide-react';
import { PortalShell, NavItem } from '@/components/ui/PortalShell';
import { BrandLoadingScreen } from '@/components/ui/BrandLoadingScreen';
import { PanelSkeleton } from '@/components/ui/PanelSkeleton';
import { checkClientAuthMe, confirmSessionStillAuthenticated } from '@/lib/auth/client-session';
import { resolveAuthorizedPortalPath, type ClientSessionPolicy } from '@/lib/auth/session-config';
import { subscribeRealtimeChannels } from '@/lib/events/realtime-client';
import { clearSensitiveOfflineCache } from '@/lib/offline/idb';
import { formatMoney } from '@/lib/utils/format';
import type {
  WorkforceEmployeeRow,
  WorkforceSummaryData,
} from '@/components/workforce/WorkforceManagementPanel';

const ComparisonPairChart = dynamic(() => import('@/components/ui/Charts').then((m) => m.ComparisonPairChart), { loading: () => <PanelSkeleton /> });
const HorizontalBarChart = dynamic(() => import('@/components/ui/Charts').then((m) => m.HorizontalBarChart), { loading: () => <PanelSkeleton /> });
const WorkforceManagementPanel = dynamic(() => import('@/components/workforce/WorkforceManagementPanel').then((m) => m.WorkforceManagementPanel), { loading: () => <PanelSkeleton /> });
const OwnershipTransferPanel = dynamic(() => import('@/components/ceo/OwnershipTransferPanel').then((m) => m.OwnershipTransferPanel), { loading: () => <PanelSkeleton /> });
const AuditLogsPanel = dynamic(() => import('@/components/ceo/AuditLogsPanel').then((m) => m.AuditLogsPanel), { loading: () => <PanelSkeleton /> });
const BranchManagementPanel = dynamic(() => import('@/components/manager/BranchManagementPanel').then((m) => m.BranchManagementPanel), { loading: () => <PanelSkeleton /> });
const LossPreventionPanel = dynamic(() => import('@/components/manager/LossPreventionPanel').then((m) => m.LossPreventionPanel), { loading: () => <PanelSkeleton /> });
const ReportsPanel = dynamic(() => import('@/components/manager/ReportsAndSettingsPanel').then((m) => m.ReportsPanel), { loading: () => <PanelSkeleton /> });
const SettingsPanel = dynamic(() => import('@/components/manager/ReportsAndSettingsPanel').then((m) => m.SettingsPanel), { loading: () => <PanelSkeleton /> });
const PaymentSettingsPanel = dynamic(() => import('@/components/manager/PaymentSettingsPanel').then((m) => m.PaymentSettingsPanel), { loading: () => <PanelSkeleton /> });
const CashiersAndStockAuditsPanel = dynamic(() => import('@/components/manager/ApprovalsAndCashiersPanel').then((m) => m.CashiersAndStockAuditsPanel), { loading: () => <PanelSkeleton /> });
const SubscriptionManagementPanel = dynamic(() => import('@/components/manager/SubscriptionManagementPanel').then((m) => m.SubscriptionManagementPanel), { loading: () => <PanelSkeleton /> });
const EnterpriseVerificationPanel = dynamic(() => import('@/components/platform/EnterpriseVerificationPanel').then((m) => m.EnterpriseVerificationPanel), { loading: () => <PanelSkeleton /> });
const BusinessEmailPreferencesPanel = dynamic(() => import('@/components/manager/BusinessEmailPreferencesPanel').then((m) => m.BusinessEmailPreferencesPanel), { loading: () => <PanelSkeleton /> });
const DeviceSessionsPanel = dynamic(() => import('@/components/ui/DeviceSessionsPanel').then((m) => m.DeviceSessionsPanel), { loading: () => <PanelSkeleton /> });
const DeliveryControlCentrePanel = dynamic(() => import('@/components/manager/DeliveryControlCentrePanel').then((m) => m.DeliveryControlCentrePanel), { loading: () => <PanelSkeleton /> });
const CeoApprovalCentrePanel = dynamic(() => import('@/components/ceo/CeoApprovalCentrePanel').then((m) => m.CeoApprovalCentrePanel), { loading: () => <PanelSkeleton /> });
const DamagedGoodsApprovalPanel = dynamic(() => import('@/components/ceo/DamagedGoodsApprovalPanel').then((m) => m.DamagedGoodsApprovalPanel), { loading: () => <PanelSkeleton /> });
const CeoProfileCard = dynamic(() => import('@/components/ceo/CeoProfileCard').then((m) => m.CeoProfileCard), { loading: () => <PanelSkeleton /> });
import type { DamagedGoodsReportRow, DamagedGoodsSummary } from '@/components/ceo/DamagedGoodsApprovalPanel';

function CeoPortalContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const initialTab = searchParams.get('tab') || 'overview';
  const [activeTab, setActiveTab] = useState(initialTab);
  const [branchFilter, setBranchFilter] = useState('');
  const [ceoData, setCeoData] = useState<Record<string, unknown> | null>(null);
  const [sessionUserId, setSessionUserId] = useState<string | null>(null);
  const [sessionUserName, setSessionUserName] = useState('Business Owner / CEO');
  const [sessionPermissions, setSessionPermissions] = useState<string[]>([]);
  const [sessionPolicy, setSessionPolicy] = useState<ClientSessionPolicy | null>(null);
  const [msg, setMsg] = useState('');
  const [msgTone, setMsgTone] = useState<'ok' | 'err'>('ok');
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [accessError, setAccessError] = useState('');
  const [deptForm, setDeptForm] = useState({ branchId: '', name: '', type: 'custom', description: '' });
  const seededRef = useRef(false);
  const inFlightRef = useRef(false);
  const retryCountRef = useRef(0);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showMsg = (text: string, isErr = false) => {
    setMsg(text);
    setMsgTone(isErr ? 'err' : 'ok');
  };

  useEffect(() => {
    const qTab = searchParams.get('tab');
    if (qTab) setActiveTab(qTab);
  }, [searchParams]);

  const loadAll = useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 15000);
    try {
      const authCheck = await checkClientAuthMe();
      if (authCheck.status === 'unauthenticated') {
        await clearSensitiveOfflineCache();
        router.push('/login?next=/ceo');
        return;
      }
      if (authCheck.status === 'transient_error') {
        throw new Error('Temporary session validation issue');
      }

      if (authCheck.user.mustChangePassword) {
        router.replace('/change-password');
        return;
      }
      if (authCheck.user.portalType !== 'ceo' || authCheck.user.role !== 'ceo') {
        router.replace(resolveAuthorizedPortalPath(authCheck.user));
        return;
      }

      setSessionUserId(String(authCheck.user.userId || authCheck.user.id || ''));
      setSessionUserName(String(authCheck.user.fullName || 'Business Owner / CEO'));
      setSessionPermissions(
        Array.isArray(authCheck.user.permissions) ? authCheck.user.permissions.map(String) : []
      );
      if (authCheck.sessionPolicy) setSessionPolicy(authCheck.sessionPolicy);

      const qs = branchFilter ? `?branchId=${encodeURIComponent(branchFilter)}` : '';
      const ceoRes = await fetch(`/api/ceo/overview${qs}`, {
        cache: 'no-store',
        signal: controller.signal,
      });

      if (ceoRes.status === 401) {
        const verified = await confirmSessionStillAuthenticated();
        if (verified === 'invalid') {
          await clearSensitiveOfflineCache();
          router.push('/login?next=/ceo');
        }
        return;
      }
      if (ceoRes.status === 403) {
        setAccessError('CEO Portal access is strictly restricted to the verified Business Owner account.');
        return;
      }
      if (!ceoRes.ok) {
        throw new Error(`Overview HTTP ${ceoRes.status}`);
      }

      const payload = await ceoRes.json();
      setCeoData(payload);
      setRefreshError(null);
      retryCountRef.current = 0;
    } catch {
      retryCountRef.current += 1;
      if (retryCountRef.current <= 3) {
        const delayMs = 2000 * 2 ** (retryCountRef.current - 1);
        setRefreshError(`Dashboard sync delayed — retrying in ${Math.round(delayMs / 1000)}s (last data preserved).`);
        if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
        retryTimerRef.current = setTimeout(() => {
          loadAll();
        }, delayMs);
      } else {
        setRefreshError('Live refresh paused after 3 transient attempts. Click Retry Now to refresh.');
      }
    } finally {
      clearTimeout(timeoutId);
      inFlightRef.current = false;
    }
  }, [branchFilter, router]);

  useEffect(() => {
    loadAll();
    const intervalId = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        loadAll();
      }
    }, 60_000);
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        loadAll();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      clearInterval(intervalId);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
    };
  }, [loadAll]);

  const ceoBusinessId = String((ceoData?.business as { id?: string } | undefined)?.id || '');

  useEffect(() => {
    if (!ceoBusinessId) return;
    return subscribeRealtimeChannels({
      onEvent: () => {
        loadAll();
      },
    });
  }, [ceoBusinessId, loadAll]);

  useEffect(() => {
    if (!ceoData || seededRef.current) return;
    const br = (ceoData.branches || []) as Array<{ id: string; status?: string }>;
    const first = br.find((b) => (b.status || 'active') !== 'archived')?.id || br[0]?.id || '';
    if (first) {
      seededRef.current = true;
      setDeptForm((d) => ({ ...d, branchId: first }));
    }
  }, [ceoData]);

  if (accessError) {
    return (
      <div className="min-h-screen bg-[var(--bg-app)] flex items-center justify-center p-6">
        <div className="max-w-md rounded-2xl border border-rose-500/40 bg-[var(--bg-surface)] p-6 space-y-3 text-center">
          <ShieldAlert className="w-8 h-8 text-rose-400 mx-auto" />
          <h1 className="text-lg font-bold">Access Restricted</h1>
          <p className="text-xs text-[var(--text-secondary)]">{accessError}</p>
        </div>
      </div>
    );
  }

  if (!ceoData) {
    return <BrandLoadingScreen label="Loading CEO Owner Command Portal..." sublabel="Verified Business Ownership" />;
  }

  const business = ceoData.business as Record<string, unknown>;
  const workforceSummary = ceoData.workforceSummary as WorkforceSummaryData;
  const subSummary = ceoData.subscriptionSummary as {
    subscription?: Record<string, unknown>;
    usage?: Record<string, unknown>;
    licence?: Record<string, unknown>;
  };
  const employees = (ceoData.employees || []) as WorkforceEmployeeRow[];
  const expenses = (ceoData.expenses || []) as Array<Record<string, unknown>>;
  const damagedGoods = ceoData.damagedGoods as
    | { reports: DamagedGoodsReportRow[]; summary: DamagedGoodsSummary }
    | undefined;
  const pendingLeaveRequests = (ceoData.pendingLeaveRequests || []) as Array<Record<string, unknown>>;
  const pendingPurchaseRequests = (ceoData.pendingPurchaseRequests || []) as Array<Record<string, unknown>>;
  const draftPayrollRuns = (ceoData.draftPayrollRuns || []) as Array<Record<string, unknown>>;
  const pendingExpenses = expenses.filter((e) => String(e.status || '') === 'pending_approval');
  const branches = (ceoData.branches || []) as Array<{
    id: string;
    name: string;
    code: string;
    city: string;
    address: string;
    closing_time: string;
    is_active: number;
    status?: string;
  }>;
  const nonArchivedBranches = branches.filter((b) => (b.status || 'active') !== 'archived');
  const departments = (ceoData.departments || []) as Array<{
    id: string;
    name: string;
    type: string;
    branch_id: string;
    branch_name: string;
    is_active: number;
  }>;
  const metrics = ceoData.metrics as {
    totalRevenue: number;
    dailySales: number;
    weeklySales: number;
    monthlySales: number;
    accommodationRevenue: number;
    foodAndBeverageRevenue: number;
    grossProfit: number;
    netProfit: number;
    hasRecordedExpenses: boolean;
    totalInventoryValue: number;
    outstandingPayments: number;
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
      discrepanciesCount: number;
    }>;
    monthlyComparison: { currentMonth: number; previousMonth: number };
    paymentReconciliation: Array<{ method: string; total: number }>;
  };

  const openAlerts = (ceoData.openAlerts || ceoData.alerts || []) as Array<Record<string, unknown>>;
  const recentOrders = (ceoData.recentOrders || []) as Array<Record<string, unknown>>;
  const recentBookings = (ceoData.recentBookings || []) as Array<Record<string, unknown>>;
  const pendingApprovalsCount = Number(ceoData.pendingApprovalsCount || 0);
  const pendingMaintenanceCount = Number(ceoData.pendingMaintenanceCount || 0);
  const criticalMaintenanceCount = Number(ceoData.criticalMaintenanceCount || 0);
  const pendingDamagedGoodsCount = Number(
    ceoData.pendingDamagedGoodsCount ?? damagedGoods?.summary?.totalPending ?? 0
  );
  const totalApprovalCenterBadge =
    pendingApprovalsCount +
    pendingMaintenanceCount +
    pendingDamagedGoodsCount +
    pendingExpenses.length +
    pendingPurchaseRequests.length +
    pendingLeaveRequests.length +
    draftPayrollRuns.length;
  const currency = String(business?.currency || 'NGN');

  const kitchenSales = metrics.salesByDepartment.filter((d) => d.departmentType === 'kitchen').reduce((a, b) => a + b.total, 0);
  const barSales = metrics.salesByDepartment.filter((d) => d.departmentType === 'bar').reduce((a, b) => a + b.total, 0);

  const subObj = subSummary?.subscription as Record<string, unknown> | undefined;

  const navItems: NavItem[] = [
    { id: 'overview', label: 'CEO Overview', icon: <BarChart3 className="w-4 h-4" /> },
    { id: 'approvals', label: 'Approval Centre', icon: <ShieldCheck className="w-4 h-4" />, badge: totalApprovalCenterBadge },
    { id: 'damaged-goods', label: 'Damaged & Expired', icon: <PackageX className="w-4 h-4" />, badge: pendingDamagedGoodsCount },
    { id: 'workforce', label: 'Workforce & Seats', icon: <Users className="w-4 h-4" /> },
    { id: 'branches', label: 'Branches', icon: <Building2 className="w-4 h-4" /> },
    { id: 'departments', label: 'Dept Monitoring', icon: <Layers className="w-4 h-4" /> },
    { id: 'audit-logs', label: 'Audit History', icon: <FileText className="w-4 h-4" /> },
    { id: 'ownership', label: 'Ownership Transfer', icon: <KeyRound className="w-4 h-4" /> },
    { id: 'sales', label: 'Sales Monitor', icon: <ShoppingBag className="w-4 h-4" /> },
    { id: 'deliveries', label: 'Deliveries Monitor', icon: <Truck className="w-4 h-4" /> },
    { id: 'bookings', label: 'Bookings Monitor', icon: <BedDouble className="w-4 h-4" /> },
    { id: 'cashiers', label: 'Cashiers & Audits', icon: <ClipboardCheck className="w-4 h-4" /> },
    { id: 'accounting', label: 'Expenses & P&L', icon: <Calculator className="w-4 h-4" /> },
    { id: 'reports', label: 'Executive Reports', icon: <FileBarChart className="w-4 h-4" /> },
    { id: 'loss-prevention', label: 'Loss Prevention', icon: <ShieldAlert className="w-4 h-4" />, badge: openAlerts.length },
    { id: 'payment-settings', label: 'Payment Ownership', icon: <CreditCard className="w-4 h-4" /> },
    { id: 'subscription', label: 'Subscription & Seats', icon: <Award className="w-4 h-4" /> },
    { id: 'verification', label: 'KYC & Verification', icon: <ShieldCheck className="w-4 h-4" /> },
    { id: 'onboarding', label: 'Onboarding Setup', icon: <Sparkles className="w-4 h-4" /> },
    { id: 'settings', label: 'Business Settings', icon: <Settings className="w-4 h-4" /> },
  ];

  return (
    <PortalShell
      portalTitle={String(business?.name || 'CEO Command Portal')}
      subtitle="Verified Business Owner • Full Organization & Governance Authority"
      businessLogoUrl={String(business?.logo_url || '')}
      userId={sessionUserId}
      userName={sessionUserName}
      userRoleLabel="Verified Owner / CEO"
      sessionPolicy={sessionPolicy}
      logoutRedirectPath="/login"
      navItems={navItems}
      activeTab={activeTab}
      onSelectTab={setActiveTab}
      showOfflineBar
      onSynced={loadAll}
    >
      <div className="space-y-6">
        {subObj &&
          (Boolean(subObj.isTrial) ||
            ['pending_payment', 'expiring_soon', 'grace_period', 'expired', 'suspended', 'cancelled'].includes(
              String(subObj.status || '')
            )) && (
            <div className="rounded-2xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs text-amber-200">
              <div>
                <strong>{Boolean(subObj.isTrial) ? '7-Day Enterprise Free Trial:' : 'Subscription Notice:'}</strong>{' '}
                Plan {String(subObj.planName || 'Enterprise')} • Status: {String(subObj.status)} (
                {String(subObj.remainingLabel || `${subObj.remainingDays} days remaining`)})
              </div>
              <button
                type="button"
                onClick={() => setActiveTab('subscription')}
                className="px-3 py-1.5 rounded-lg bg-amber-500 text-slate-950 font-semibold"
              >
                Manage Subscription
              </button>
            </div>
          )}

        {Boolean(ceoData.ownerProfileNeedsDob) && (
          <div className="rounded-2xl border border-sky-500/40 bg-sky-500/10 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs text-sky-200">
            <div>
              <strong>Complete Your CEO Profile:</strong> Add your Date of Birth in Business Settings so GNV Worldwide &amp; Hospitality OS can send your annual birthday wishes at 7:00 AM Africa/Lagos.
            </div>
            <button
              type="button"
              onClick={() => setActiveTab('settings')}
              className="px-3 py-1.5 rounded-lg bg-sky-500 text-slate-950 font-semibold"
            >
              Complete CEO Profile
            </button>
          </div>
        )}

        {criticalMaintenanceCount > 0 && (
          <div className="rounded-2xl border border-rose-500/50 bg-rose-500/15 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs text-rose-200">
            <div>
              <strong>CRITICAL EMERGENCY MAINTENANCE:</strong> {criticalMaintenanceCount} urgent maintenance request(s) require immediate CEO authorization.
            </div>
            <button
              type="button"
              onClick={() => setActiveTab('maintenance')}
              className="px-3 py-1.5 rounded-lg bg-rose-600 text-white font-semibold"
            >
              Review Maintenance Queue
            </button>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={branchFilter}
              onChange={(e) => setBranchFilter(e.target.value)}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs font-medium"
            >
              <option value="">All Branches ({branches.length})</option>
              {branches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name} ({b.city})
                </option>
              ))}
            </select>
            {msg && (
              <span className={`text-xs font-medium ${msgTone === 'err' ? 'text-rose-400' : 'text-emerald-400'}`}>
                {msg}
              </span>
            )}
          </div>
          <div className="flex flex-wrap gap-2 text-xs">
            <a href="/accountant" className="px-3 py-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
              Accountant Monitor →
            </a>
            <a href="/support" className="px-3 py-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
              Support Desk →
            </a>
          </div>
        </div>

        {refreshError && (
          <div className="rounded-2xl border border-amber-500/40 bg-amber-500/10 px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-200">
            <span>{refreshError}</span>
            <button
              type="button"
              onClick={() => {
                retryCountRef.current = 0;
                loadAll();
              }}
              className="inline-flex items-center gap-1 px-3 py-1 rounded-lg bg-amber-500 text-slate-950 font-semibold"
            >
              <RefreshCw className="w-3.5 h-3.5" /> Retry Now
            </button>
          </div>
        )}

        {activeTab === 'overview' && (
          <div className="space-y-6">
            {/* CEO Workforce & Subscription Seat Snapshot */}
            <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-3">
              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
                <div className="text-[11px] text-[var(--text-secondary)]">Total Employees</div>
                <div className="text-xl font-bold mt-1">{workforceSummary.totalEmployees}</div>
              </div>
              <div className="rounded-2xl border border-emerald-500/30 bg-[var(--bg-surface)] p-4">
                <div className="text-[11px] text-[var(--text-secondary)]">Active Staff</div>
                <div className="text-xl font-bold text-emerald-400 mt-1">{workforceSummary.activeEmployees}</div>
              </div>
              <div className="rounded-2xl border border-amber-500/30 bg-[var(--bg-surface)] p-4">
                <div className="text-[11px] text-[var(--text-secondary)]">Suspended</div>
                <div className="text-xl font-bold text-amber-300 mt-1">{workforceSummary.suspendedEmployees}</div>
              </div>
              <div className="rounded-2xl border border-slate-500/30 bg-[var(--bg-surface)] p-4">
                <div className="text-[11px] text-[var(--text-secondary)]">Archived</div>
                <div className="text-xl font-bold mt-1">{workforceSummary.archivedEmployees}</div>
              </div>
              <div className="rounded-2xl border border-sky-500/30 bg-[var(--bg-surface)] p-4">
                <div className="text-[11px] text-[var(--text-secondary)]">Managers</div>
                <div className="text-xl font-bold text-sky-400 mt-1">{workforceSummary.managersCount}</div>
              </div>
              <div className="rounded-2xl border border-purple-500/30 bg-[var(--bg-surface)] p-4">
                <div className="text-[11px] text-[var(--text-secondary)]">Accountants</div>
                <div className="text-xl font-bold text-purple-300 mt-1">{workforceSummary.accountantsCount}</div>
              </div>
              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
                <div className="text-[11px] text-[var(--text-secondary)]">Used / Limit Seats</div>
                <div className="text-xl font-bold mt-1">
                  {workforceSummary.usedStaffSeats} / {workforceSummary.maxStaffSeats}
                </div>
              </div>
              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
                <div className="text-[11px] text-[var(--text-secondary)]">Available Seats</div>
                <div className="text-xl font-bold text-emerald-400 mt-1">{workforceSummary.availableStaffSeats}</div>
              </div>
            </div>

            {workforceSummary.seatLimitMessage && (
              <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-200 flex items-center justify-between gap-2">
                <span className="flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  {workforceSummary.seatLimitMessage}
                </span>
                <button
                  type="button"
                  onClick={() => setActiveTab('subscription')}
                  className="px-3 py-1 rounded-lg bg-amber-500 text-slate-950 font-semibold shrink-0"
                >
                  Upgrade / Free Seats
                </button>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5">
                <div className="text-xs text-[var(--text-secondary)]">Total Business Revenue</div>
                <div className="text-2xl font-bold mt-1">{formatMoney(metrics.totalRevenue, currency)}</div>
                <div className="text-[11px] text-emerald-400 mt-1">Today: {formatMoney(metrics.dailySales, currency)}</div>
              </div>
              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5">
                <div className="text-xs text-[var(--text-secondary)]">Net Profit / Loss</div>
                <div className={`text-2xl font-bold mt-1 ${metrics.netProfit >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                  {formatMoney(metrics.netProfit, currency)}
                </div>
                <div className="text-[11px] text-[var(--text-secondary)] mt-1">
                  Gross: {formatMoney(metrics.grossProfit, currency)}
                </div>
              </div>
              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5">
                <div className="text-xs text-[var(--text-secondary)]">Inventory &amp; Receivables</div>
                <div className="text-2xl font-bold mt-1">{formatMoney(metrics.totalInventoryValue, currency)}</div>
                <div className="text-[11px] text-amber-400 mt-1">
                  Receivables: {formatMoney(metrics.outstandingPayments, currency)}
                </div>
              </div>
              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5">
                <div className="text-xs text-[var(--text-secondary)]">Room Occupancy &amp; Alerts</div>
                <div className="text-2xl font-bold mt-1">{metrics.roomOccupancy.occupancyRatePct}%</div>
                <div className="text-[11px] text-rose-400 mt-1">Open Security/LP Alerts: {openAlerts.length}</div>
              </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              <ComparisonPairChart
                title="Accommodation vs Food & Beverage"
                leftLabel="Accommodation / Rooms"
                leftValue={metrics.accommodationRevenue}
                rightLabel="Food & Beverage"
                rightValue={metrics.foodAndBeverageRevenue}
                formatValue={(v) => formatMoney(v, currency)}
              />
              <ComparisonPairChart
                title="Kitchen vs Bar Revenue"
                leftLabel="Kitchen Sales"
                leftValue={kitchenSales}
                rightLabel="Bar Sales"
                rightValue={barSales}
                formatValue={(v) => formatMoney(v, currency)}
              />
              <HorizontalBarChart
                title="Branch Performance"
                data={metrics.salesByBranch.map((b) => ({ label: b.branchName, value: b.total }))}
                formatValue={(v) => formatMoney(v, currency)}
                accentClass="bg-emerald-500"
              />
              <HorizontalBarChart
                title="Payment Reconciliation"
                data={metrics.paymentReconciliation.map((p) => ({ label: p.method.toUpperCase(), value: p.total }))}
                formatValue={(v) => formatMoney(v, currency)}
                accentClass="bg-sky-500"
              />
            </div>

            <div className="rounded-2xl border border-amber-500/30 bg-[var(--bg-surface)] p-5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-bold flex items-center gap-2">
                    <PackageX className="w-4 h-4 text-amber-400" />
                    DAMAGED &amp; EXPIRED GOODS REPORTS ({pendingDamagedGoodsCount} Pending Review)
                  </h3>
                  <p className="text-[11px] text-[var(--text-secondary)]">
                    Stock deductions stay paused until verified and approved in the CEO Approval Centre.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setActiveTab('damaged-goods')}
                  className="px-3 py-1.5 rounded-xl bg-amber-500 text-slate-950 text-xs font-semibold"
                >
                  Open Damage Reports
                </button>
              </div>
              <DamagedGoodsApprovalPanel
                reports={(damagedGoods?.reports || []).slice(0, 8)}
                summary={damagedGoods?.summary}
                currency={currency}
                onChanged={loadAll}
                onNotify={showMsg}
              />
            </div>
          </div>
        )}

        {activeTab === 'workforce' && (
          <div className="space-y-6">
            <WorkforceManagementPanel
              isCeo
              callerUserId={sessionUserId || ''}
              callerRole="ceo"
              callerPermissions={sessionPermissions}
              branches={branches}
              departments={departments}
              initialEmployees={employees}
              initialSummary={workforceSummary}
              salesByEmployee={metrics.salesByEmployee}
              currency={currency}
              onNavigateSubscription={() => setActiveTab('subscription')}
              onChanged={loadAll}
            />

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 text-xs">
              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-semibold">CEO Workforce Notifications</h3>
                  <span className="text-[11px] text-[var(--text-secondary)]">
                    {((ceoData?.workforceNotifications as Array<Record<string, unknown>>) || []).length} alert(s)
                  </span>
                </div>
                <div className="space-y-2 max-h-72 overflow-y-auto">
                  {((ceoData?.workforceNotifications as Array<Record<string, unknown>>) || []).length === 0 ? (
                    <div className="py-4 text-[var(--text-secondary)]">
                      No manager recruitment or employee activation alerts yet.
                    </div>
                  ) : (
                    ((ceoData?.workforceNotifications as Array<Record<string, unknown>>) || []).map((n) => (
                      <div
                        key={String(n.id)}
                        className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3 space-y-1"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold text-sky-300">{String(n.title || '')}</span>
                          <span className="text-[10px] text-[var(--text-secondary)]">
                            {String(n.created_at || '').slice(0, 19).replace('T', ' ')}
                          </span>
                        </div>
                        <div className="text-[var(--text-secondary)]">{String(n.message || '')}</div>
                      </div>
                    ))
                  )}
                </div>
              </div>

              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-semibold">Recent Workforce Recruitment &amp; Activation Activity</h3>
                  <span className="text-[11px] text-[var(--text-secondary)]">Immutable Audit Feed</span>
                </div>
                <div className="space-y-2 max-h-72 overflow-y-auto">
                  {((ceoData?.workforceActivity as Array<Record<string, unknown>>) || []).length === 0 ? (
                    <div className="py-4 text-[var(--text-secondary)]">No workforce audit activity recorded yet.</div>
                  ) : (
                    ((ceoData?.workforceActivity as Array<Record<string, unknown>>) || []).map((a) => (
                      <div
                        key={String(a.id)}
                        className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3 space-y-1"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold capitalize">
                            {String(a.action || '').replace(/_/g, ' ')}
                          </span>
                          <span className="text-[10px] text-[var(--text-secondary)]">
                            {String(a.created_at || '').slice(0, 19).replace('T', ' ')}
                          </span>
                        </div>
                        <div className="text-[var(--text-secondary)]">
                          Actor: <strong className="text-[var(--text-primary)]">{String(a.actor_name || a.actor_user_id || 'System')}</strong>
                          {a.branch_name ? ` • Branch: ${String(a.branch_name)}` : ''}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

        {activeTab === 'branches' && (
          <BranchManagementPanel
            currency={currency}
            employees={employees.map((e) => ({
              user_id: String(e.user_id),
              full_name: String(e.full_name),
              role: String(e.role),
              status: String(e.status),
            }))}
            canManageBranches
            onNavigateTab={setActiveTab}
            onChanged={loadAll}
          />
        )}

        {activeTab === 'departments' && (
          <div className="space-y-6 text-xs">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              {departments.map((d) => {
                const rev = metrics.salesByDepartment.find((s) => s.departmentId === d.id)?.total || 0;
                const staffCount = Number((d as { staff_count?: number }).staff_count || 0);
                return (
                  <div key={d.id} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 flex items-start justify-between gap-2">
                    <div>
                      <div className="font-bold text-sm">{d.name}</div>
                      <div className="text-[var(--text-secondary)] capitalize mt-0.5">{d.type} • {d.branch_name}</div>
                      <div className="text-[11px] text-sky-300 mt-2">
                        Staff: <strong>{staffCount}</strong> • Revenue: <strong>{formatMoney(rev, currency)}</strong>
                      </div>
                    </div>
                    <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${d.is_active ? 'bg-emerald-500/15 text-emerald-400' : 'bg-rose-500/15 text-rose-400'}`}>
                      {d.is_active ? 'Active' : 'Disabled'}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {activeTab === 'audit-logs' && <AuditLogsPanel branches={branches} />}
        {activeTab === 'ownership' && (
          <OwnershipTransferPanel
            employees={employees}
            pendingTransfer={
              (ceoData.pendingOwnershipTransfer as {
                id: string;
                target_name?: string;
                target_email?: string;
                reason?: string;
                expires_at?: string;
              } | null) ?? null
            }
            onCompleted={loadAll}
          />
        )}
        {(activeTab === 'approvals' || activeTab === 'maintenance') && (
          <CeoApprovalCentrePanel
            currency={currency}
            branchId={branchFilter}
            pendingExpenses={pendingExpenses}
            pendingPurchaseRequests={pendingPurchaseRequests}
            pendingLeaveRequests={pendingLeaveRequests}
            draftPayrollRuns={draftPayrollRuns}
            damagedGoods={damagedGoods}
            onChanged={loadAll}
            onNotify={showMsg}
          />
        )}
        {activeTab === 'damaged-goods' && (
          <DamagedGoodsApprovalPanel
            reports={damagedGoods?.reports || []}
            summary={damagedGoods?.summary}
            currency={currency}
            onChanged={loadAll}
            onNotify={showMsg}
          />
        )}
        {activeTab === 'sales' && (
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 overflow-x-auto text-xs">
            <h3 className="text-sm font-semibold mb-3">Recent Orders ({recentOrders.length})</h3>
            <table className="w-full text-left">
              <thead>
                <tr className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                  <th className="py-2 pr-3">Order Ref</th>
                  <th className="py-2 pr-3">Branch</th>
                  <th className="py-2 pr-3">Customer</th>
                  <th className="py-2 pr-3">Total</th>
                  <th className="py-2">Status</th>
                </tr>
              </thead>
              <tbody>
                {recentOrders.map((o) => (
                  <tr key={String(o.id)} className="border-b border-[var(--border-subtle)]/50">
                    <td className="py-2 pr-3 font-mono">{String(o.order_ref)}</td>
                    <td className="py-2 pr-3">{String(o.branch_name || '')}</td>
                    <td className="py-2 pr-3">{String(o.customer_name || 'Guest')}</td>
                    <td className="py-2 pr-3 font-semibold">{formatMoney(Number(o.total_amount || 0), currency)}</td>
                    <td className="py-2 capitalize">{String(o.status)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {activeTab === 'deliveries' && (
          <DeliveryControlCentrePanel
            currency={currency}
            departments={departments as Array<{ id: string; name: string; default_prep_minutes?: number; response_sla_minutes?: number }>}
            onUpdated={loadAll}
          />
        )}
        {activeTab === 'bookings' && (
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 overflow-x-auto text-xs">
            <h3 className="text-sm font-semibold mb-3">Reservations ({recentBookings.length})</h3>
            <table className="w-full text-left">
              <thead>
                <tr className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                  <th className="py-2 pr-3">Ref</th>
                  <th className="py-2 pr-3">Room / Branch</th>
                  <th className="py-2 pr-3">Dates</th>
                  <th className="py-2">Status</th>
                </tr>
              </thead>
              <tbody>
                {recentBookings.map((b) => (
                  <tr key={String(b.id)} className="border-b border-[var(--border-subtle)]/50">
                    <td className="py-2 pr-3 font-mono">{String(b.reservation_ref)}</td>
                    <td className="py-2 pr-3">Room {String(b.room_number)} ({String(b.branch_name || '')})</td>
                    <td className="py-2 pr-3">{String(b.check_in_date)} → {String(b.check_out_date)}</td>
                    <td className="py-2 capitalize">{String(b.status)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {activeTab === 'cashiers' && <CashiersAndStockAuditsPanel currency={currency} branchId={branchFilter} />}
        {activeTab === 'accounting' && (
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 text-xs space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold">Operating Expenses Ledger ({expenses.length})</h3>
                <p className="text-[11px] text-[var(--text-secondary)]">
                  Expenses are submitted by authorized managers/accountants. Pending approvals are reviewed in CEO Approval Centre.
                </p>
              </div>
              {pendingExpenses.length > 0 && (
                <button
                  type="button"
                  onClick={() => setActiveTab('approvals')}
                  className="px-3 py-1.5 rounded-xl bg-amber-500 text-slate-950 font-semibold"
                >
                  Review {pendingExpenses.length} Pending Approval(s)
                </button>
              )}
            </div>
            <div className="space-y-2 max-h-96 overflow-y-auto">
              {expenses.map((ex) => (
                <div key={String(ex.id)} className="flex flex-wrap items-center justify-between gap-2 border border-[var(--border-subtle)] rounded-xl px-3 py-2">
                  <div>
                    <div className="font-semibold">{String(ex.category)}: {String(ex.description)}</div>
                    <div className="text-[11px] text-[var(--text-secondary)]">
                      {String(ex.branch_name || '')} • {String(ex.expense_date || '')} • Status: {String(ex.status || 'approved')}
                    </div>
                  </div>
                  <span className="font-bold text-amber-300">{formatMoney(Number(ex.amount || 0), currency)}</span>
                </div>
              ))}
            </div>
          </div>
        )}
        {activeTab === 'reports' && <ReportsPanel currency={currency} branches={branches} departments={departments} />}
        {activeTab === 'loss-prevention' && <LossPreventionPanel currency={currency} branchId={branchFilter} />}
        {activeTab === 'payment-settings' && <PaymentSettingsPanel branches={branches} onChanged={loadAll} />}
        {activeTab === 'subscription' && (
          <SubscriptionManagementPanel initialSection="subscription" onNavigateTab={setActiveTab} onStatusUpdated={loadAll} />
        )}
        {activeTab === 'verification' && (
          <EnterpriseVerificationPanel selfMode businessId={String(business?.id || '')} onNotify={(m, isErr) => showMsg(m, Boolean(isErr))} />
        )}
        {activeTab === 'onboarding' && (
          <SubscriptionManagementPanel initialSection="onboarding" onNavigateTab={setActiveTab} onStatusUpdated={loadAll} />
        )}
        {activeTab === 'settings' && (
          <div className="space-y-6">
            <CeoProfileCard onSaved={loadAll} />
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

export default function CeoPortalPage() {
  return (
    <Suspense fallback={<BrandLoadingScreen label="Loading CEO Command Portal..." sublabel="HOSPITALITY OS" />}>
      <CeoPortalContent />
    </Suspense>
  );
}
