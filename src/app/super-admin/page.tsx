'use client';

import React, { useCallback, useEffect, useState } from 'react';
import dynamic from 'next/dynamic';
import { useRouter } from 'next/navigation';
import {
  Award,
  BarChart3,
  Bike,
  Building2,
  CheckCircle2,
  CreditCard,
  Download,
  FileText,
  Landmark,
  Layers,
  LifeBuoy,
  Mail,
  Play,
  QrCode,
  RefreshCw,
  Search,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Tag,
  UtensilsCrossed,
  XCircle,
} from 'lucide-react';
import { PortalShell, NavItem } from '@/components/ui/PortalShell';
import { BrandLoadingScreen } from '@/components/ui/BrandLoadingScreen';
import { PanelSkeleton } from '@/components/ui/PanelSkeleton';
import { checkClientAuthMe } from '@/lib/auth/client-session';
import { resolveAuthorizedPortalPath } from '@/lib/auth/session-config';
import { formatMoney } from '@/lib/utils/format';

const HorizontalBarChart = dynamic(() => import('@/components/ui/Charts').then((m) => m.HorizontalBarChart), { loading: () => <PanelSkeleton /> });
const EmailCommunicationCentre = dynamic(() => import('@/components/super-admin/EmailCommunicationCentre').then((m) => m.EmailCommunicationCentre), { loading: () => <PanelSkeleton /> });
const ExternalRiderPoolPanel = dynamic(() => import('@/components/super-admin/ExternalRiderPoolPanel').then((m) => m.ExternalRiderPoolPanel), { loading: () => <PanelSkeleton /> });
const EnterpriseGovernancePanel = dynamic(() => import('@/components/super-admin/EnterpriseGovernancePanel').then((m) => m.EnterpriseGovernancePanel), { loading: () => <PanelSkeleton /> });
const PlatformWorkforcePanel = dynamic(() => import('@/components/platform/PlatformWorkforcePanel').then((m) => m.PlatformWorkforcePanel), { loading: () => <PanelSkeleton /> });
const PlatformTicketWorkspace = dynamic(() => import('@/components/platform/PlatformGovernanceSubpanels').then((m) => m.PlatformTicketWorkspace), { loading: () => <PanelSkeleton /> });
const PlatformEscalationsAndGovernancePanel = dynamic(() => import('@/components/platform/PlatformGovernanceSubpanels').then((m) => m.PlatformEscalationsAndGovernancePanel), { loading: () => <PanelSkeleton /> });
const PlatformAuditSecurityAndAccountPanel = dynamic(() => import('@/components/platform/PlatformGovernanceSubpanels').then((m) => m.PlatformAuditSecurityAndAccountPanel), { loading: () => <PanelSkeleton /> });
const EnterpriseVerificationPanel = dynamic(() => import('@/components/platform/EnterpriseVerificationPanel').then((m) => m.EnterpriseVerificationPanel), { loading: () => <PanelSkeleton /> });
const GnvFinancialIntelligencePanel = dynamic(() => import('@/components/platform/GnvFinancialIntelligencePanel').then((m) => m.GnvFinancialIntelligencePanel), { loading: () => <PanelSkeleton /> });
const PlatformAnalyticsAndMonitoringPanel = dynamic(() => import('@/components/platform/PlatformAnalyticsAndMonitoringPanel').then((m) => m.PlatformAnalyticsAndMonitoringPanel), { loading: () => <PanelSkeleton /> });

export default function GnvSuperAdminPage() {
  const router = useRouter();
  const [activeTab, setActiveTab] = useState('overview');
  const [data, setData] = useState<Record<string, unknown> | null>(null);
  const [govWorkspace, setGovWorkspace] = useState<Record<string, unknown> | null>(null);
  const [adminUser, setAdminUser] = useState<{ fullName: string; platformRole?: string } | null>(null);
  const [filters, setFilters] = useState({ search: '', plan: '', status: '', paymentMethod: '', dateFrom: '', dateTo: '' });
  const [selectedBizId, setSelectedBizId] = useState<string | null>(null);
  const [bizDetail, setBizDetail] = useState<Record<string, unknown> | null>(null);
  const [bizEmailHistory, setBizEmailHistory] = useState<Array<Record<string, unknown>>>([]);
  const [actionForm, setActionForm] = useState({
    action: 'extend',
    planCode: 'professional',
    extendDays: '365',
    reviewDecision: 'approve' as 'approve' | 'reject',
    reason: '',
  });
  const [planForm, setPlanForm] = useState({
    id: '',
    code: '',
    name: '',
    description: '',
    annualPrice: '250000',
    maxStaff: '3',
    maxBranches: '1',
    featuresText: '',
    promoDiscountPct: '0',
    promoLabel: '',
  });
  const [promoForm, setPromoForm] = useState({
    code: '',
    title: '',
    discountType: 'percentage',
    discountValue: '10',
    applicablePlanCode: '',
    maxRedemptions: '100',
  });
  const [bankForm, setBankForm] = useState({
    companyName: '',
    bankName: '',
    accountName: '',
    accountNumber: '',
    swiftCode: '',
    instructions: '',
    supportEmail: '',
    supportPhone: '',
    defaultGraceDays: '7',
  });
  const [gwForm, setGwForm] = useState({
    provider: 'paystack' as const,
    mode: 'test' as 'test' | 'live',
    publicKey: '',
    secretKey: '',
    webhookSecret: '',
  });
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [catData, setCatData] = useState<{
    catalogue: Array<Record<string, unknown>>;
    superCategories: Record<string, string>;
    domainConfig: { centralQrDomain: string; updatedAt: string | null };
    qrStats: Array<Record<string, unknown>>;
  } | null>(null);
  const [catSearch, setCatSearch] = useState('');
  const [centralDomainInput, setCentralDomainInput] = useState('');
  const [newCatItem, setNewCatItem] = useState({
    name: '',
    superCategory: 'nigerian_foods',
    subCategory: 'Rice Dishes',
    countryOfOrigin: 'Nigeria',
    departmentType: 'kitchen',
    meatFishType: '',
    preparationOptions: 'Fried, Grilled, Peppered',
    ingredients: '',
    isAlcoholic: false,
  });

  const loadCatalogueAdmin = useCallback(async (search = '') => {
    const qs = search ? `?q=${encodeURIComponent(search)}` : '';
    const res = await fetch(`/api/super-admin/catalogue${qs}`);
    if (res.ok) {
      const json = await res.json();
      setCatData(json);
      if (json.domainConfig?.centralQrDomain) {
        setCentralDomainInput(json.domainConfig.centralQrDomain);
      }
    }
  }, []);

  const loadAll = useCallback(async () => {
    const authCheck = await checkClientAuthMe();
    if (authCheck.status === 'unauthenticated') {
      router.push('/login?next=/super-admin');
      return;
    }
    if (authCheck.status === 'transient_error') {
      setErr('Temporary connection interruption while loading admin overview. Your session remains active.');
      return;
    }
    if (authCheck.user.mustChangePassword) {
      router.replace('/change-password');
      return;
    }
    if (authCheck.user.portalType !== 'platform_admin' || !authCheck.user.mfaVerifiedAt) {
      router.push(
        authCheck.user.portalType === 'platform_admin'
          ? '/login?next=/super-admin&mfa=required'
          : resolveAuthorizedPortalPath(authCheck.user)
      );
      return;
    }
    if (
      authCheck.user.platformRole !== 'root_admin' &&
      authCheck.user.platformRole !== 'super_admin'
    ) {
      router.replace('/gnv-staff');
      return;
    }
    setAdminUser({
      fullName: String(authCheck.user.fullName || 'GNV Super Admin'),
      platformRole: authCheck.user.platformRole ? String(authCheck.user.platformRole) : undefined,
    });

    const qs = new URLSearchParams();
    if (filters.search) qs.set('search', filters.search);
    if (filters.plan) qs.set('plan', filters.plan);
    if (filters.status) qs.set('status', filters.status);
    if (filters.paymentMethod) qs.set('paymentMethod', filters.paymentMethod);
    if (filters.dateFrom) qs.set('dateFrom', filters.dateFrom);
    if (filters.dateTo) qs.set('dateTo', filters.dateTo);

    const [res, govRes] = await Promise.all([
      fetch(`/api/super-admin/overview?${qs.toString()}`),
      fetch('/api/root-control/overview', { cache: 'no-store' }),
    ]);
    if (govRes.ok) {
      setGovWorkspace(await govRes.json());
    }
    if (res.ok) {
      const json = await res.json();
      setData(json);
      if (json.platformBank) {
        setBankForm({
          companyName: json.platformBank.companyName || '',
          bankName: json.platformBank.bankName || '',
          accountName: json.platformBank.accountName || '',
          accountNumber: json.platformBank.accountNumber || '',
          swiftCode: json.platformBank.swiftCode || '',
          instructions: json.platformBank.instructions || '',
          supportEmail: json.platformBank.supportEmail || '',
          supportPhone: json.platformBank.supportPhone || '',
          defaultGraceDays: String(json.platformBank.defaultGraceDays ?? 7),
        });
      }
      if (json.platformGateways?.paystack && !gwForm.publicKey) {
        setGwForm((g) => ({
          ...g,
          mode: (json.platformGateways.paystack.mode === 'live' ? 'live' : 'test'),
          publicKey: json.platformGateways.paystack.publicKey || '',
        }));
      }
    }
  }, [filters, router]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  useEffect(() => {
    if (!adminUser) return;
    loadCatalogueAdmin(catSearch);
  }, [adminUser, loadCatalogueAdmin, catSearch]);

  const loadBizDetail = async (id: string) => {
    setSelectedBizId(id);
    const [res, emailRes] = await Promise.all([
      fetch(`/api/super-admin/businesses/${id}`),
      fetch(`/api/super-admin/emails?businessId=${encodeURIComponent(id)}`),
    ]);
    if (res.ok) {
      setBizDetail(await res.json());
    }
    if (emailRes.ok) {
      setBizEmailHistory((await emailRes.json()).logs || []);
    }
  };

  const handleBusinessAction = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedBizId) return;
    setErr('');
    setMsg('');
    const res = await fetch(`/api/super-admin/businesses/${selectedBizId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: actionForm.action,
        planCode: actionForm.planCode,
        extendDays: Number(actionForm.extendDays),
        reviewDecision: actionForm.reviewDecision,
        reason: actionForm.reason,
      }),
    });
    const json = await res.json();
    if (!res.ok) {
      setErr(json.error || 'Action failed');
      return;
    }
    setActionForm((f) => ({ ...f, reason: '' }));
    setMsg(`Business subscription updated (${actionForm.action}).`);
    await Promise.all([loadBizDetail(selectedBizId), loadAll()]);
  };

  const handleReviewTransfer = async (paymentId: string, decision: 'approve' | 'reject') => {
    setErr('');
    setMsg('');
    const notes =
      decision === 'reject'
        ? window.prompt('Enter rejection reason to notify the business:') || 'Transfer unconfirmed'
        : 'Verified in GNV bank statement';
    const res = await fetch('/api/super-admin/payments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'review_transfer', paymentId, decision, notes }),
    });
    const json = await res.json();
    if (!res.ok) {
      setErr(json.error || 'Transfer review failed');
      return;
    }
    setMsg(
      decision === 'approve'
        ? `Transfer verified! Licence ${json.licenceNumber || ''} activated and receipt ${json.receiptNumber || ''} issued.`
        : 'Bank transfer rejected and business notified.'
    );
    await loadAll();
  };

  const handleSavePlan = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    setMsg('');
    const res = await fetch('/api/super-admin/plans', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: planForm.id || undefined,
        code: planForm.code,
        name: planForm.name,
        description: planForm.description,
        annualPrice: Number(planForm.annualPrice),
        maxStaff: Number(planForm.maxStaff),
        maxBranches: Number(planForm.maxBranches),
        features: planForm.featuresText
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        promoDiscountPct: Number(planForm.promoDiscountPct || 0),
        promoLabel: planForm.promoLabel,
        isCustom: planForm.code === 'custom_enterprise',
      }),
    });
    const json = await res.json();
    if (!res.ok) {
      setErr(json.error || 'Failed to save subscription plan');
      return;
    }
    setMsg(`Subscription plan "${json.plan.name}" saved.`);
    setPlanForm({
      id: '',
      code: '',
      name: '',
      description: '',
      annualPrice: '250000',
      maxStaff: '3',
      maxBranches: '1',
      featuresText: '',
      promoDiscountPct: '0',
      promoLabel: '',
    });
    await loadAll();
  };

  const handleCreatePromo = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    setMsg('');
    const res = await fetch('/api/super-admin/plans', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'promo', ...promoForm }),
    });
    const json = await res.json();
    if (!res.ok) {
      setErr(json.error || 'Failed to create promo');
      return;
    }
    setMsg(`Promo offer "${json.promo.code}" created.`);
    setPromoForm({
      code: '',
      title: '',
      discountType: 'percentage',
      discountValue: '10',
      applicablePlanCode: '',
      maxRedemptions: '100',
    });
    await loadAll();
  };

  const handleSaveBankSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    setMsg('');
    const res = await fetch('/api/super-admin/payments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'update_platform_bank',
        ...bankForm,
        defaultGraceDays: Number(bankForm.defaultGraceDays || 7),
      }),
    });
    if (!res.ok) {
      setErr('Failed to update GNV bank settings');
      return;
    }
    setMsg('GNV Worldwide platform bank transfer & billing settings updated.');
    await loadAll();
  };

  const handleSavePlatformGateway = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    setMsg('');
    const res = await fetch('/api/super-admin/payments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'update_platform_gateway',
        ...gwForm,
      }),
    });
    const json = await res.json();
    if (!res.ok) {
      setErr(json.error || 'Could not verify/save GNV subscription gateway keys');
      return;
    }
    setGwForm((g) => ({ ...g, secretKey: '', webhookSecret: '' }));
    setMsg(json.validation?.message || `GNV ${gwForm.provider.toUpperCase()} subscription gateway saved & encrypted.`);
    await loadAll();
  };

  const handleRunMaintenanceSweep = async () => {
    setErr('');
    setMsg('');
    const res = await fetch('/api/cron/subscriptions', { method: 'POST' });
    const json = await res.json();
    if (!res.ok) {
      setErr(json.error || 'Maintenance sweep failed');
      return;
    }
    setMsg(
      `Subscription lifecycle sweep completed: ${json.lifecycle.checked} checked, ${json.lifecycle.reminders30d} (30d), ${json.lifecycle.reminders14d} (14d), ${json.lifecycle.reminders7d} (7d), ${json.lifecycle.movedToGrace} grace, ${json.lifecycle.movedToExpired} expired.`
    );
    await loadAll();
  };

  if (!data) {
    return (
      <BrandLoadingScreen
        label="Loading HOSPITALITY OS Super Admin Portal..."
        sublabel="GNV Worldwide Platform Governance & Licensing"
      />
    );
  }

  const kpis = data.kpis as Record<string, number>;
  const saRevenueByCurrency = ((data.kpis as Record<string, unknown>)?.revenueByCurrency || []) as Array<{
    currency: string;
    grossRevenue: number;
    refundedAmount: number;
    netRevenue: number;
  }>;
  const nonNgnSubCurrencies = saRevenueByCurrency.filter((c) => c.currency !== 'NGN' && (c.grossRevenue > 0 || c.refundedAmount > 0));
  const businessOwnedVolume = (data.businessOwnedVolume || {}) as Record<string, number | string>;
  const businessVolByCurrency = ((data.businessOwnedVolume as Record<string, unknown>)?.volumeByCurrency || []) as Array<{
    currency: string;
    totalSales: number;
    totalRefunds: number;
    txCount: number;
  }>;
  const nonNgnBizCurrencies = businessVolByCurrency.filter((c) => c.currency !== 'NGN' && c.totalSales > 0);
  const businesses = (data.businesses || []) as Array<Record<string, unknown>>;
  const payments = (data.payments || []) as Array<Record<string, unknown>>;
  const pendingTransfers = (data.pendingTransfers || []) as Array<Record<string, unknown>>;
  const outstandingInvoices = (data.outstandingInvoices || []) as Array<Record<string, unknown>>;
  const plans = (data.plans || []) as Array<Record<string, unknown>>;
  const promos = (data.promos || []) as Array<Record<string, unknown>>;
  const auditLogs = (data.auditLogs || []) as Array<Record<string, unknown>>;
  const revenueByPlan = (data.revenueByPlan || []) as Array<{ planName: string; total: number }>;
  const monthlyRevenue = (data.monthlyRevenue || []) as Array<{ month: string; total: number }>;

  const navItems: NavItem[] = [
    { id: 'overview', label: 'Overview & Revenue', icon: <BarChart3 className="w-4 h-4" /> },
    { id: 'businesses', label: 'Hospitality Businesses', icon: <Building2 className="w-4 h-4" />, badge: kpis.totalBusinesses },
    {
      id: 'team-workforce',
      label: 'Specialist Team & Staff',
      icon: <ShieldCheck className="w-4 h-4" />,
      badge: ((govWorkspace?.staff as unknown[]) || []).length || undefined,
    },
    {
      id: 'team-escalations',
      label: 'Ticket Queue & Escalations',
      icon: <LifeBuoy className="w-4 h-4" />,
      badge: ((govWorkspace?.tickets as unknown[]) || []).length || undefined,
    },
    { id: 'emails', label: 'Email Communication Centre', icon: <Mail className="w-4 h-4" /> },
    { id: 'transfers', label: 'Payments & Transfers', icon: <CreditCard className="w-4 h-4" />, badge: kpis.pendingTransfersCount },
    { id: 'plans', label: 'Plans & Promo Offers', icon: <Layers className="w-4 h-4" /> },
    { id: 'licences', label: 'GNV Licences', icon: <Award className="w-4 h-4" /> },
    { id: 'rider-pool', label: 'External Rider Pool', icon: <Bike className="w-4 h-4" /> },
    { id: 'enterprise-gov', label: 'KB & Marketplace Controls', icon: <FileText className="w-4 h-4" /> },
    { id: 'catalogue', label: 'Catalogue & QR Domain', icon: <UtensilsCrossed className="w-4 h-4" /> },
    { id: 'verification', label: 'Business Verification', icon: <Award className="w-4 h-4" /> },
    { id: 'finance', label: 'Financial Intelligence', icon: <BarChart3 className="w-4 h-4" /> },
    { id: 'analytics', label: 'Performance Analytics', icon: <Building2 className="w-4 h-4" /> },
    { id: 'monitoring', label: 'Platform Monitoring', icon: <Settings className="w-4 h-4" /> },
    { id: 'settings', label: 'GNV Settings & Audit', icon: <Settings className="w-4 h-4" /> },
    { id: 'my-account', label: 'My Account & Devices', icon: <ShieldAlert className="w-4 h-4" /> },
  ];

  const saAuthority = (govWorkspace?.authority || null) as {
    userId: string;
    fullName: string;
    email: string;
    roleSlug: string;
    roleName: string;
    hierarchyLevel: number;
    department: string;
    jobTitle: string;
    permissions: string[];
    isRootAdmin: boolean;
    isSuperAdmin: boolean;
  } | null;

  const notifyGov = (text: string, isErr = false) => {
    if (isErr) {
      setErr(text);
      setMsg('');
    } else {
      setMsg(text);
      setErr('');
    }
  };

  return (
    <PortalShell
      portalTitle="GNV Worldwide • Platform Admin"
      subtitle="SaaS Licensing, Annual Subscriptions & Tenant Governance"
      userName={adminUser?.fullName || 'GNV Super Admin'}
      userRoleLabel={adminUser?.platformRole === 'super_admin' ? 'GNV Super Admin' : 'GNV Support Admin'}
      navItems={navItems}
      activeTab={activeTab}
      onSelectTab={setActiveTab}
    >
      <div className="space-y-6">
        {(msg || err) && (
          <div
            className={`rounded-xl border px-4 py-3 text-xs ${
              err
                ? 'border-rose-500/40 bg-rose-500/10 text-rose-300'
                : 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
            }`}
          >
            {err || msg}
          </div>
        )}

        {/* OVERVIEW & REVENUE */}
        {activeTab === 'overview' && (
          <div className="space-y-6">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="text-xs text-[var(--text-secondary)]">
                Platform subscription revenue is 100% isolated from hotel & restaurant guest transactions.
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={handleRunMaintenanceSweep}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-sky-500/40 bg-sky-500/10 text-sky-400 px-3 py-1.5 text-xs font-semibold"
                >
                  <Play className="w-3.5 h-3.5" />
                  Run Renewal & Expiry Sweep
                </button>
                <a
                  href="/api/super-admin/overview?format=csv"
                  className="inline-flex items-center gap-1.5 rounded-xl bg-sky-600 text-white px-3 py-1.5 text-xs font-semibold"
                >
                  <Download className="w-3.5 h-3.5" />
                  Export Revenue CSV
                </a>
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-4">
              {[
                ['Registered Businesses', kpis.totalBusinesses, Number(kpis.archivedBusinesses || 0) > 0 ? `${Number(kpis.archivedBusinesses || 0)} archived hidden` : 'Multi-tenant workspaces', 'text-[var(--text-primary)]'],
                ['Active Subscriptions', kpis.activeSubscriptions, `${kpis.approachingExpiryCount} expiring <=30d`, 'text-emerald-400'],
                ['Active 7-Day Trials', Number(kpis.activeTrials || 0), `${Number(kpis.expiringTrials || 0)} ending <=3d • ${Number(kpis.expiredTrials || 0)} expired`, 'text-sky-400'],
                ['Trial Conversion Rate', `${Number(kpis.trialConversionRatePct || 0)}%`, `${Number(kpis.convertedTrialsCount || 0)} converted • ${Number(kpis.flaggedTrialClaims || 0)} flagged`, 'text-amber-300'],
                ['Awaiting Verification', kpis.pendingVerificationCount, `${kpis.pendingTransfersCount} bank transfer(s)`, 'text-sky-400'],
                ['Expired / Suspended', `${kpis.expiredSubscriptions} / ${kpis.suspendedBusinesses}`, `${kpis.outstandingInvoicesCount} open invoice(s)`, 'text-rose-400'],
                [
                  'Net Subscription Revenue (NGN)',
                  formatMoney(kpis.netRevenue, 'NGN'),
                  `Gross: ${formatMoney(kpis.grossRevenue, 'NGN')} • Refunds: ${formatMoney(kpis.refundedAmount, 'NGN')}${
                    nonNgnSubCurrencies.length > 0
                      ? ` • Other: ${nonNgnSubCurrencies.map((c) => `${formatMoney(c.netRevenue, c.currency)} (${c.currency})`).join(', ')}`
                      : ''
                  }`,
                  'text-emerald-400',
                ],
              ].map(([label, val, sub, cls]) => (
                <div key={String(label)} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
                  <div className="text-[11px] text-[var(--text-secondary)]">{label}</div>
                  <div className={`text-xl font-bold tabular-nums mt-1 ${cls}`}>{String(val)}</div>
                  <div className="text-[11px] text-[var(--text-secondary)] mt-0.5">{sub}</div>
                </div>
              ))}
            </div>

            <div className="rounded-2xl border border-amber-500/30 bg-amber-500/5 p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-xs font-bold uppercase tracking-wider text-amber-300">
                    Aggregate Business-Owned Customer Transaction Volume (Not GNV Revenue)
                  </h3>
                  <p className="text-[11px] text-[var(--text-secondary)]">
                    Direct settlements belonging exclusively to registered hotels, restaurants &amp; bars. GNV earns ₦0 commission on business customer sales.
                  </p>
                </div>
                <span className="rounded-full border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-0.5 text-[10px] font-bold text-emerald-300">
                  GNV Share: {formatMoney(Number(businessOwnedVolume.gnvRevenueShare || 0), 'NGN')} (Subscriptions Only)
                </span>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                <div className="rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-3">
                  <div className="text-[11px] text-[var(--text-secondary)]">Total Business Customer Volume (NGN)</div>
                  <div className="text-base font-bold tabular-nums mt-0.5">
                    {formatMoney(Number(businessOwnedVolume.totalBusinessCustomerSales || 0), 'NGN')}
                  </div>
                  <div className="text-[10px] text-[var(--text-secondary)]">
                    {Number(businessOwnedVolume.completedTransactionsCount || 0)} settled tx across {Number(businessOwnedVolume.transactingBusinessesCount || 0)} biz
                    {nonNgnBizCurrencies.length > 0
                      ? ` • Other: ${nonNgnBizCurrencies.map((c) => `${formatMoney(c.totalSales, c.currency)} (${c.currency})`).join(', ')}`
                      : ''}
                  </div>
                </div>
                <div className="rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-3">
                  <div className="text-[11px] text-[var(--text-secondary)]">Accommodation Settlements</div>
                  <div className="text-base font-bold tabular-nums mt-0.5">
                    {formatMoney(Number(businessOwnedVolume.accommodationVolume || 0), 'NGN')}
                  </div>
                  <div className="text-[10px] text-[var(--text-secondary)]">Paid directly to hotels</div>
                </div>
                <div className="rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-3">
                  <div className="text-[11px] text-[var(--text-secondary)]">Food, Bar &amp; Service Volume</div>
                  <div className="text-base font-bold tabular-nums mt-0.5">
                    {formatMoney(Number(businessOwnedVolume.ordersAndServicesVolume || 0), 'NGN')}
                  </div>
                  <div className="text-[10px] text-[var(--text-secondary)]">Paid directly to outlets</div>
                </div>
                <div className="rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-3">
                  <div className="text-[11px] text-[var(--text-secondary)]">By Business Rail (Paystack / Direct)</div>
                  <div className="text-[11px] font-semibold tabular-nums mt-1">
                    Paystack: {formatMoney(Number(businessOwnedVolume.paystackBusinessVolume || 0), 'NGN')}
                  </div>
                  <div className="text-[10px] text-[var(--text-secondary)]">
                    Bank/POS/Cash: {formatMoney(Number(businessOwnedVolume.directBankPosCashVolume || 0), 'NGN')}
                  </div>
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
              <HorizontalBarChart
                title="Verified Subscription Revenue by Plan"
                subtitle="New subscriptions vs annual renewals"
                data={revenueByPlan.map((r) => ({ id: r.planName, label: r.planName, value: r.total }))}
                formatValue={(v) => formatMoney(v, 'NGN')}
              />
              <HorizontalBarChart
                title="Monthly Subscription Revenue Collection"
                subtitle={`New: ${formatMoney(kpis.newSubscriptionRevenue, 'NGN')} • Renewals: ${formatMoney(kpis.renewalRevenue, 'NGN')}`}
                accentClass="bg-emerald-500"
                data={monthlyRevenue.map((m) => ({ id: m.month, label: m.month, value: m.total }))}
                formatValue={(v) => formatMoney(v, 'NGN')}
              />
            </div>

            {outstandingInvoices.length > 0 && (
              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 text-xs">
                <h3 className="text-sm font-bold flex items-center gap-2">
                  <FileText className="w-4 h-4 text-amber-400" />
                  Outstanding / Pending Subscription Invoices ({outstandingInvoices.length})
                </h3>
                <div className="overflow-x-auto">
                  <table className="w-full text-left">
                    <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                      <tr>
                        <th className="py-2 pr-3">Invoice #</th>
                        <th className="py-2 pr-3">Business</th>
                        <th className="py-2 pr-3">Plan</th>
                        <th className="py-2 pr-3">Amount</th>
                        <th className="py-2">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--border-subtle)]">
                      {outstandingInvoices.map((inv) => (
                        <tr key={String(inv.id)}>
                          <td className="py-2 pr-3 font-mono">{String(inv.invoice_number)}</td>
                          <td className="py-2 pr-3 font-medium">{String(inv.business_name)}</td>
                          <td className="py-2 pr-3">{String(inv.plan_name)}</td>
                          <td className="py-2 pr-3 tabular-nums font-bold">
                            {formatMoney(Number(inv.total_amount), String(inv.currency || 'NGN'))}
                          </td>
                          <td className="py-2 uppercase text-amber-400 font-semibold">{String(inv.status)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        )}

        {/* REGISTERED BUSINESSES DIRECTORY & MANAGEMENT */}
        {activeTab === 'businesses' && (
          <div className="space-y-5">
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 grid grid-cols-1 sm:grid-cols-4 gap-3 text-xs">
              <div className="relative sm:col-span-2">
                <Search className="w-4 h-4 text-[var(--text-secondary)] absolute left-3 top-2.5" />
                <input
                  value={filters.search}
                  onChange={(e) => setFilters((f) => ({ ...f, search: e.target.value }))}
                  placeholder="Search business name, email, phone, or GNV-HM licence..."
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] pl-9 pr-3 py-2"
                />
              </div>
              <select
                value={filters.plan}
                onChange={(e) => setFilters((f) => ({ ...f, plan: e.target.value }))}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              >
                <option value="">All Plans</option>
                {plans.map((p) => (
                  <option key={String(p.id)} value={String(p.code)}>
                    {String(p.name)}
                  </option>
                ))}
              </select>
              <select
                value={filters.status}
                onChange={(e) => setFilters((f) => ({ ...f, status: e.target.value }))}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              >
                <option value="">All Statuses</option>
                <option value="active">Active</option>
                <option value="trial_active">7-Day Trials (Active)</option>
                <option value="trial_expired">7-Day Trials (Expired)</option>
                <option value="trial_flagged">Flagged Duplicate Trials</option>
                <option value="trial_converted">Converted Trials</option>
                <option value="expiring_soon">Expiring Soon</option>
                <option value="pending_payment">Pending Payment</option>
                <option value="grace_period">Grace Period</option>
                <option value="expired">Expired</option>
                <option value="suspended">Suspended</option>
                <option value="archived">Archived Businesses</option>
              </select>
              <button
                type="button"
                onClick={() =>
                  setFilters((f) => ({
                    ...f,
                    status: f.status === 'archived' ? '' : 'archived',
                  }))
                }
                className={`rounded-xl border px-3 py-2 text-xs font-semibold transition ${
                  filters.status === 'archived'
                    ? 'border-amber-500/60 bg-amber-500/15 text-amber-300'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-app)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                {filters.status === 'archived'
                  ? 'Viewing Archived (Show Active)'
                  : `Archived Businesses (${Number(kpis.archivedBusinesses || 0)})`}
              </button>
            </div>

            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 overflow-x-auto text-xs">
              <table className="w-full text-left">
                <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                  <tr>
                    <th className="py-2 pr-3">Business</th>
                    <th className="py-2 pr-3">Licence #</th>
                    <th className="py-2 pr-3">Plan</th>
                    <th className="py-2 pr-3">Status</th>
                    <th className="py-2 pr-3">Usage</th>
                    <th className="py-2 pr-3">Expires</th>
                    <th className="py-2 pr-3">Paid</th>
                    <th className="py-2">Manage</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {businesses.map((b) => (
                    <tr key={String(b.id)}>
                      <td className="py-2.5 pr-3">
                        <div className="font-semibold flex flex-wrap items-center gap-1.5">
                          <span>{String(b.name)}</span>
                          {Number(b.is_trial || 0) === 1 && (
                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-sky-500/20 text-sky-300 font-bold">
                              7D TRIAL
                            </span>
                          )}
                          {String(b.trial_claim_review_status || b.trial_review_status || '') === 'flagged_duplicate' && (
                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 font-bold">
                              FLAGGED
                            </span>
                          )}
                          {Boolean(b.trial_converted_at) && (
                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 font-bold">
                              CONVERTED
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-[var(--text-secondary)]">
                          {String(b.category)} • {String(b.business_email || '—')}
                          {Number(b.is_trial || 0) === 1 && b.trial_remaining_label ? ` • ${String(b.trial_remaining_label)}` : ''}
                        </div>
                      </td>
                      <td className="py-2.5 pr-3 font-mono text-sky-400">{String(b.licence_number || 'Pending')}</td>
                      <td className="py-2.5 pr-3">{String(b.plan_name || '—')}</td>
                      <td className="py-2.5 pr-3 uppercase font-semibold">{String(b.subscription_status || b.business_status)}</td>
                      <td className="py-2.5 pr-3 tabular-nums">
                        {String(b.staff_count)}/{String(b.max_staff)} staff • {String(b.branch_count)}/{String(b.max_branches)} br
                      </td>
                      <td className="py-2.5 pr-3">{b.expires_at ? String(b.expires_at).slice(0, 10) : '—'}</td>
                      <td className="py-2.5 pr-3 tabular-nums font-semibold">
                        {formatMoney(Number(b.total_paid_subscription || 0), 'NGN')}
                      </td>
                      <td className="py-2.5">
                        <button
                          type="button"
                          onClick={() => loadBizDetail(String(b.id))}
                          className="rounded-lg bg-sky-600/20 text-sky-400 border border-sky-500/30 px-2.5 py-1 font-semibold hover:bg-sky-600 hover:text-white"
                        >
                          Manage
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {bizDetail && (
              <div className="rounded-2xl border-2 border-sky-500/40 bg-[var(--bg-surface)] p-5 space-y-5 text-xs">
                <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[var(--border-subtle)] pb-3">
                  <div>
                    <div className="text-[11px] uppercase text-sky-400 font-bold">Business Governance Console</div>
                    <h3 className="text-lg font-bold">
                      {String((bizDetail.business as Record<string, unknown>).name)} (
                      {String((bizDetail.licence as Record<string, unknown>)?.licence_number || 'No Licence')})
                    </h3>
                    <div className="text-[var(--text-secondary)]">
                      Licence Server Integrity:{' '}
                      {(bizDetail.licenceVerification as Record<string, unknown>)?.valid ? (
                        <span className="text-emerald-400 font-bold">VERIFIED VALID</span>
                      ) : (
                        <span className="text-rose-400 font-bold">
                          RESTRICTED ({String((bizDetail.licenceVerification as Record<string, unknown>)?.reason || '')})
                        </span>
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedBizId(null);
                      setBizDetail(null);
                    }}
                    className="px-3 py-1 rounded-lg border border-[var(--border-subtle)]"
                  >
                    Close
                  </button>
                </div>

                <form onSubmit={handleBusinessAction} className="grid grid-cols-1 sm:grid-cols-5 gap-3 items-end">
                  <div>
                    <label className="block text-[var(--text-secondary)] mb-1">Admin Action</label>
                    <select
                      value={actionForm.action}
                      onChange={(e) => setActionForm((f) => ({ ...f, action: e.target.value }))}
                      className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
                    >
                      <option value="activate">Activate Subscription</option>
                      <option value="reactivate">Reactivate Subscription</option>
                      <option value="extend">Extend Subscription (Days)</option>
                      <option value="extend_trial">Extend 7-Day Free Trial (Days)</option>
                      <option value="review_trial">Review Flagged Trial Claim</option>
                      <option value="change_plan">Change Plan</option>
                      <option value="suspend">Suspend Business</option>
                      <option value="cancel">Cancel Subscription</option>
                    </select>
                  </div>

                  {actionForm.action === 'review_trial' && (
                    <div>
                      <label className="block text-[var(--text-secondary)] mb-1">Trial Review Decision</label>
                      <select
                        value={actionForm.reviewDecision}
                        onChange={(e) =>
                          setActionForm((f) => ({
                            ...f,
                            reviewDecision: e.target.value === 'reject' ? 'reject' : 'approve',
                          }))
                        }
                        className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
                      >
                        <option value="approve">Approve Multi-Property Trial</option>
                        <option value="reject">Reject Abuse &amp; Restrict Trial</option>
                      </select>
                    </div>
                  )}

                  {actionForm.action === 'change_plan' && (
                    <div>
                      <label className="block text-[var(--text-secondary)] mb-1">Target Plan</label>
                      <select
                        value={actionForm.planCode}
                        onChange={(e) => setActionForm((f) => ({ ...f, planCode: e.target.value }))}
                        className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
                      >
                        {plans.map((p) => (
                          <option key={String(p.id)} value={String(p.code)}>
                            {String(p.name)}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}

                  {(actionForm.action === 'extend' || actionForm.action === 'extend_trial') && (
                    <div>
                      <label className="block text-[var(--text-secondary)] mb-1">
                        {actionForm.action === 'extend_trial' ? 'Trial Extension Days (1-30)' : 'Extension Days'}
                      </label>
                      <input
                        type="number"
                        min="1"
                        max={actionForm.action === 'extend_trial' ? '30' : '730'}
                        value={actionForm.extendDays}
                        onChange={(e) => setActionForm((f) => ({ ...f, extendDays: e.target.value }))}
                        className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
                      />
                    </div>
                  )}

                  <div className="sm:col-span-2">
                    <label className="block text-[var(--text-secondary)] mb-1">Recorded Reason *</label>
                    <input
                      required
                      placeholder="Mandatory audit reason (e.g. Verified corporate agreement)"
                      value={actionForm.reason}
                      onChange={(e) => setActionForm((f) => ({ ...f, reason: e.target.value }))}
                      className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
                    />
                  </div>

                  <button
                    type="submit"
                    className="rounded-xl bg-sky-600 hover:bg-sky-500 text-white py-2 px-4 font-semibold"
                  >
                    Apply & Audit
                  </button>
                </form>

                <div className="pt-3 border-t border-[var(--border-subtle)] space-y-2">
                  <div className="font-semibold flex items-center gap-1.5">
                    <Mail className="w-3.5 h-3.5 text-sky-400" /> Business Email Communication History ({bizEmailHistory.length})
                  </div>
                  {bizEmailHistory.length === 0 ? (
                    <div className="text-[var(--text-secondary)]">No emails logged for this business yet.</div>
                  ) : (
                    <div className="space-y-1.5 max-h-48 overflow-y-auto">
                      {bizEmailHistory.map((el) => (
                        <div key={String(el.id)} className="rounded-lg bg-[var(--bg-elevated)]/60 px-3 py-2 flex items-center justify-between gap-2">
                          <div className="min-w-0">
                            <div className="font-medium truncate">{String(el.subject)}</div>
                            <div className="text-[10px] text-[var(--text-secondary)]">
                              {String(el.category)} • {String(el.recipient_email)} • {new Date(String(el.created_at)).toLocaleString()}
                            </div>
                          </div>
                          <span className="px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-400 uppercase text-[10px] font-bold shrink-0">
                            {String(el.status)}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        {/* EMAIL COMMUNICATION CENTRE */}
        {activeTab === 'emails' && <EmailCommunicationCentre />}

        {/* BANK TRANSFERS & SUBSCRIPTION PAYMENTS */}
        {activeTab === 'transfers' && (
          <div className="space-y-6 text-xs">
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
              <h3 className="text-sm font-bold flex items-center gap-2">
                <Landmark className="w-4 h-4 text-amber-400" />
                Pending Bank Transfer Verification Queue ({pendingTransfers.length})
              </h3>
              {pendingTransfers.length === 0 ? (
                <div className="py-6 text-center text-[var(--text-secondary)]">
                  No bank transfers awaiting Super Admin verification.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left">
                    <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                      <tr>
                        <th className="py-2 pr-3">Payment Ref</th>
                        <th className="py-2 pr-3">Business</th>
                        <th className="py-2 pr-3">Plan / Invoice</th>
                        <th className="py-2 pr-3">Sender & Bank</th>
                        <th className="py-2 pr-3">Amount</th>
                        <th className="py-2">Verification Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--border-subtle)]">
                      {pendingTransfers.map((t) => (
                        <tr key={String(t.id)}>
                          <td className="py-2.5 pr-3 font-mono font-bold text-sky-400">{String(t.payment_ref)}</td>
                          <td className="py-2.5 pr-3 font-semibold">{String(t.business_name)}</td>
                          <td className="py-2.5 pr-3">
                            {String(t.plan_name)} ({String(t.invoice_number)})
                          </td>
                          <td className="py-2.5 pr-3">
                            {String(t.transfer_sender_name)} • {String(t.transfer_bank_name)}
                          </td>
                          <td className="py-2.5 pr-3 tabular-nums font-bold">
                            {formatMoney(Number(t.amount), String(t.currency || 'NGN'))}
                          </td>
                          <td className="py-2.5 flex gap-2">
                            <button
                              type="button"
                              onClick={() => handleReviewTransfer(String(t.id), 'approve')}
                              className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 text-white px-2.5 py-1 font-semibold"
                            >
                              <CheckCircle2 className="w-3.5 h-3.5" />
                              Verify & Activate
                            </button>
                            <button
                              type="button"
                              onClick={() => handleReviewTransfer(String(t.id), 'reject')}
                              className="inline-flex items-center gap-1 rounded-lg border border-rose-500/40 text-rose-400 px-2.5 py-1 font-semibold"
                            >
                              <XCircle className="w-3.5 h-3.5" />
                              Reject
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 overflow-x-auto">
              <h3 className="text-sm font-bold">All GNV Subscription Transactions</h3>
              <table className="w-full text-left">
                <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                  <tr>
                    <th className="py-2 pr-3">Ref</th>
                    <th className="py-2 pr-3">Business</th>
                    <th className="py-2 pr-3">Plan</th>
                    <th className="py-2 pr-3">Method</th>
                    <th className="py-2 pr-3">Amount</th>
                    <th className="py-2 pr-3">Status</th>
                    <th className="py-2">Verified By</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {payments.map((p) => (
                    <tr key={String(p.id)}>
                      <td className="py-2 pr-3 font-mono">{String(p.payment_ref)}</td>
                      <td className="py-2 pr-3">{String(p.business_name)}</td>
                      <td className="py-2 pr-3">{String(p.plan_name)}</td>
                      <td className="py-2 pr-3 capitalize">{String(p.provider).replace('_', ' ')}</td>
                      <td className="py-2 pr-3 tabular-nums font-bold">
                        {formatMoney(Number(p.amount), String(p.currency || 'NGN'))}
                      </td>
                      <td className="py-2 pr-3 uppercase font-semibold">{String(p.status)}</td>
                      <td className="py-2">{String(p.verified_by_name || '—')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* PLANS & PROMOTIONS */}
        {activeTab === 'plans' && (
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 text-xs">
            <div className="lg:col-span-2 space-y-4">
              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
                <h3 className="text-sm font-bold">Configurable Subscription Plans</h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {plans.map((p) => (
                    <div key={String(p.id)} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-4 space-y-2">
                      <div className="flex justify-between items-start">
                        <div>
                          <div className="font-bold text-sm">{String(p.name)}</div>
                          <div className="font-mono text-[11px] text-[var(--text-secondary)]">{String(p.code)}</div>
                        </div>
                        <button
                          type="button"
                          onClick={() =>
                            setPlanForm({
                              id: String(p.id),
                              code: String(p.code),
                              name: String(p.name),
                              description: String(p.description || ''),
                              annualPrice: String(p.annualPrice),
                              maxStaff: String(p.maxStaff),
                              maxBranches: String(p.maxBranches),
                              featuresText: ((p.features as string[]) || []).join(', '),
                              promoDiscountPct: String(p.promoDiscountPct || 0),
                              promoLabel: String(p.promoLabel || ''),
                            })
                          }
                          className="text-sky-400 font-semibold hover:underline"
                        >
                          Edit Plan
                        </button>
                      </div>
                      <div className="text-base font-bold text-sky-400">
                        {formatMoney(Number(p.annualPrice), String(p.currency || 'NGN'))}/yr
                      </div>
                      <div>
                        Max Staff: <strong>{String(p.maxStaff)}</strong> • Max Branches:{' '}
                        <strong>{String(p.maxBranches)}</strong>
                      </div>
                      <div className="text-[11px] text-[var(--text-secondary)]">
                        {((p.features as string[]) || []).length} feature entitlements •{' '}
                        {p.isArchived ? 'ARCHIVED' : p.isActive ? 'ACTIVE' : 'INACTIVE'}
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
                <h3 className="text-sm font-bold flex items-center gap-2">
                  <Tag className="w-4 h-4 text-emerald-400" />
                  Promotional Offers & Introductory Codes
                </h3>
                <div className="space-y-2">
                  {promos.map((pr) => (
                    <div key={String(pr.id)} className="flex justify-between items-center rounded-xl bg-[var(--bg-elevated)] p-3">
                      <div>
                        <span className="font-mono font-bold text-emerald-400">{String(pr.code)}</span> — {String(pr.title)} (
                        {pr.discount_type === 'percentage' ? `${pr.discount_value}% off` : formatMoney(Number(pr.discount_value), 'NGN')})
                      </div>
                      <span className="text-[var(--text-secondary)]">
                        Used: {String(pr.redemptions_count)}/{String(pr.max_redemptions || '∞')}
                      </span>
                    </div>
                  ))}
                  {promos.length === 0 && <div className="text-[var(--text-secondary)]">No promotional codes configured yet.</div>}
                </div>
              </div>
            </div>

            <div className="space-y-4">
              <form onSubmit={handleSavePlan} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
                <h3 className="text-sm font-bold">{planForm.id ? `Edit Plan: ${planForm.name}` : 'Create / Update Plan'}</h3>
                <input required placeholder="Plan Code (e.g. hospitality_plus)" value={planForm.code} onChange={(e) => setPlanForm((f) => ({ ...f, code: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
                <input required placeholder="Display Name" value={planForm.name} onChange={(e) => setPlanForm((f) => ({ ...f, name: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
                <input type="number" required placeholder="Annual Price (NGN)" value={planForm.annualPrice} onChange={(e) => setPlanForm((f) => ({ ...f, annualPrice: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
                <div className="grid grid-cols-2 gap-2">
                  <input type="number" min="1" required placeholder="Max Staff" value={planForm.maxStaff} onChange={(e) => setPlanForm((f) => ({ ...f, maxStaff: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
                  <input type="number" min="1" required placeholder="Max Branches" value={planForm.maxBranches} onChange={(e) => setPlanForm((f) => ({ ...f, maxBranches: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
                </div>
                <textarea rows={2} placeholder="Comma-separated feature keys" value={planForm.featuresText} onChange={(e) => setPlanForm((f) => ({ ...f, featuresText: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
                <div className="grid grid-cols-2 gap-2">
                  <input type="number" min="0" max="90" placeholder="Promo %" value={planForm.promoDiscountPct} onChange={(e) => setPlanForm((f) => ({ ...f, promoDiscountPct: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
                  <input placeholder="Promo Label" value={planForm.promoLabel} onChange={(e) => setPlanForm((f) => ({ ...f, promoLabel: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
                </div>
                <button type="submit" className="w-full rounded-xl bg-sky-600 text-white py-2 font-semibold">
                  Save Plan Configuration
                </button>
              </form>

              <form onSubmit={handleCreatePromo} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
                <h3 className="text-sm font-bold">Create Promo Code</h3>
                <input required placeholder="Code (e.g. GNVLAUNCH20)" value={promoForm.code} onChange={(e) => setPromoForm((f) => ({ ...f, code: e.target.value.toUpperCase() }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 uppercase" />
                <input required placeholder="Offer Title" value={promoForm.title} onChange={(e) => setPromoForm((f) => ({ ...f, title: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
                <div className="grid grid-cols-2 gap-2">
                  <select value={promoForm.discountType} onChange={(e) => setPromoForm((f) => ({ ...f, discountType: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2">
                    <option value="percentage">Percentage (%)</option>
                    <option value="fixed">Fixed Amount</option>
                  </select>
                  <input type="number" min="1" required value={promoForm.discountValue} onChange={(e) => setPromoForm((f) => ({ ...f, discountValue: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
                </div>
                <button type="submit" className="w-full rounded-xl bg-emerald-600 text-white py-2 font-semibold">
                  Create Promo Code
                </button>
              </form>
            </div>
          </div>
        )}

        {/* LICENCES REGISTRY */}
        {activeTab === 'licences' && (
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 overflow-x-auto text-xs space-y-3">
            <h3 className="text-sm font-bold flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-sky-400" />
              GNV Software Licence Registry
            </h3>
            <table className="w-full text-left">
              <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                <tr>
                  <th className="py-2 pr-3">Licence Number</th>
                  <th className="py-2 pr-3">Business</th>
                  <th className="py-2 pr-3">Plan</th>
                  <th className="py-2 pr-3">Staff / Branch Cap</th>
                  <th className="py-2 pr-3">Expiry Date</th>
                  <th className="py-2">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {businesses.map((b) => (
                  <tr key={String(b.id)}>
                    <td className="py-2 pr-3 font-mono font-bold text-sky-400">{String(b.licence_number || 'Pending')}</td>
                    <td className="py-2 pr-3 font-semibold">{String(b.name)}</td>
                    <td className="py-2 pr-3">{String(b.plan_name)}</td>
                    <td className="py-2 pr-3">
                      {String(b.max_staff)} staff • {String(b.max_branches)} branch(es)
                    </td>
                    <td className="py-2 pr-3">{b.expires_at ? String(b.expires_at).slice(0, 10) : '—'}</td>
                    <td className="py-2 uppercase font-semibold">{String(b.licence_status || 'pending')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/* GLOBAL FOOD CATALOGUE & CENTRAL QR DOMAIN */}
        {activeTab === 'catalogue' && catData && (
          <div className="space-y-6 text-xs">
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  setErr('');
                  setMsg('');
                  const res = await fetch('/api/super-admin/catalogue', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ action: 'update_central_domain', centralQrDomain: centralDomainInput }),
                  });
                  const json = await res.json();
                  if (!res.ok) {
                    setErr(json.error || 'Could not update Central QR Domain');
                    return;
                  }
                  setMsg(`Updated Central HOSPITALITY OS QR Domain to ${json.domainConfig?.centralQrDomain || 'request origin fallback'}`);
                  loadCatalogueAdmin(catSearch);
                }}
                className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3"
              >
                <h3 className="text-sm font-bold flex items-center gap-2">
                  <QrCode className="w-4 h-4 text-sky-400" />
                  Central HOSPITALITY OS QR Routing Domain
                </h3>
                <p className="text-[var(--text-secondary)]">
                  All newly generated table and room QR codes encode this central platform base URL (unless a business sets an approved custom domain). Leave empty to dynamically use the deployed request origin.
                </p>
                <input
                  placeholder="https://hospitalityos.ng"
                  value={centralDomainInput}
                  onChange={(e) => setCentralDomainInput(e.target.value)}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 font-mono"
                />
                <button type="submit" className="rounded-xl bg-sky-600 text-white px-4 py-2 font-semibold">
                  Save Central QR Domain
                </button>
              </form>

              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 overflow-x-auto space-y-2">
                <h3 className="text-sm font-bold">Multi-Business QR & Domain Telemetry</h3>
                <table className="w-full text-left">
                  <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                    <tr>
                      <th className="py-1.5 pr-2">Business</th>
                      <th className="py-1.5 pr-2">Table / Room QRs</th>
                      <th className="py-1.5 pr-2">QR Orders</th>
                      <th className="py-1.5">White-Label Domain</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-subtle)]">
                    {catData.qrStats.map((qs) => (
                      <tr key={String(qs.id)}>
                        <td className="py-1.5 pr-2 font-semibold">{String(qs.name)}</td>
                        <td className="py-1.5 pr-2 tabular-nums">
                          {String(qs.table_qrs || 0)} tables • {String(qs.room_qrs || 0)} rooms
                        </td>
                        <td className="py-1.5 pr-2 tabular-nums text-emerald-400 font-semibold">{String(qs.qr_orders || 0)}</td>
                        <td className="py-1.5 font-mono text-[11px]">{String(qs.custom_domain || `/b/${qs.slug}`)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
              <div className="lg:col-span-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-bold">GNV Global Food & Drinks Catalogue ({catData.catalogue.length})</h3>
                  <input
                    placeholder="Filter global catalogue..."
                    value={catSearch}
                    onChange={(e) => setCatSearch(e.target.value)}
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-1.5"
                  />
                </div>
                <div className="max-h-[420px] overflow-y-auto divide-y divide-[var(--border-subtle)] pr-1">
                  {catData.catalogue.map((c) => (
                    <div key={String(c.id)} className="py-2 flex items-center justify-between gap-2">
                      <div>
                        <div className="font-semibold">
                          {String(c.name)}{' '}
                          <span className="text-[10px] text-sky-400 font-normal">
                            ({String(c.subCategory || '')} • {String(c.countryOfOrigin || '')})
                          </span>
                        </div>
                        <div className="text-[10px] text-[var(--text-secondary)]">
                          {String(c.superCategory || '')} • {String(c.departmentType || '')}
                          {c.meatFishType ? ` • ${String(c.meatFishType)}` : ''}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={async () => {
                          await fetch('/api/super-admin/catalogue', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                              id: c.id,
                              name: c.name,
                              superCategory: c.superCategory,
                              subCategory: c.subCategory,
                              countryOfOrigin: c.countryOfOrigin,
                              departmentType: c.departmentType,
                              isActive: !Boolean(c.isActive),
                            }),
                          });
                          loadCatalogueAdmin(catSearch);
                        }}
                        className={`px-2.5 py-1 rounded-full text-[10px] font-bold ${
                          Boolean(c.isActive) ? 'bg-emerald-500/15 text-emerald-400' : 'bg-rose-500/15 text-rose-400'
                        }`}
                      >
                        {Boolean(c.isActive) ? 'Active' : 'Disabled'}
                      </button>
                    </div>
                  ))}
                </div>
              </div>

              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  setErr('');
                  setMsg('');
                  const res = await fetch('/api/super-admin/catalogue', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(newCatItem),
                  });
                  const json = await res.json();
                  if (!res.ok) {
                    setErr(json.error || 'Could not add catalogue item');
                    return;
                  }
                  setMsg(`Added "${newCatItem.name}" to GNV Global Catalogue.`);
                  setNewCatItem((n) => ({ ...n, name: '', meatFishType: '', ingredients: '' }));
                  loadCatalogueAdmin(catSearch);
                }}
                className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 h-fit"
              >
                <h3 className="text-sm font-bold">Add Global Catalogue Meal / Drink</h3>
                <input
                  required
                  placeholder="Item Name (e.g. Ofe Aku / Banga)"
                  value={newCatItem.name}
                  onChange={(e) => setNewCatItem((n) => ({ ...n, name: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
                <select
                  value={newCatItem.superCategory}
                  onChange={(e) => setNewCatItem((n) => ({ ...n, superCategory: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                >
                  {Object.entries(catData.superCategories).map(([k, v]) => (
                    <option key={k} value={k}>{v}</option>
                  ))}
                </select>
                <div className="grid grid-cols-2 gap-2">
                  <input
                    placeholder="Sub-category"
                    value={newCatItem.subCategory}
                    onChange={(e) => setNewCatItem((n) => ({ ...n, subCategory: e.target.value }))}
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                  />
                  <input
                    placeholder="Country"
                    value={newCatItem.countryOfOrigin}
                    onChange={(e) => setNewCatItem((n) => ({ ...n, countryOfOrigin: e.target.value }))}
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                  />
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <select
                    value={newCatItem.departmentType}
                    onChange={(e) => setNewCatItem((n) => ({ ...n, departmentType: e.target.value }))}
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                  >
                    <option value="kitchen">Kitchen</option>
                    <option value="bar">Bar</option>
                  </select>
                  <input
                    placeholder="Meat / Fish Type"
                    value={newCatItem.meatFishType}
                    onChange={(e) => setNewCatItem((n) => ({ ...n, meatFishType: e.target.value }))}
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                  />
                </div>
                <input
                  placeholder="Ingredients (comma-separated)"
                  value={newCatItem.ingredients}
                  onChange={(e) => setNewCatItem((n) => ({ ...n, ingredients: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
                <input
                  placeholder="Preparations (Fried, Grilled...)"
                  value={newCatItem.preparationOptions}
                  onChange={(e) => setNewCatItem((n) => ({ ...n, preparationOptions: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
                <button type="submit" className="w-full rounded-xl bg-sky-600 text-white py-2 font-semibold">
                  Publish to Global Catalogue
                </button>
              </form>
            </div>
          </div>
        )}

        {/* PLATFORM SETTINGS & AUDIT LOGS */}
        {activeTab === 'settings' && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 text-xs">
            <form onSubmit={handleSaveBankSettings} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 h-fit">
              <h3 className="text-sm font-bold flex items-center gap-2">
                <Landmark className="w-4 h-4 text-sky-400" />
                GNV Worldwide Bank Account (For SaaS Subscription Transfers)
              </h3>
              <p className="text-[var(--text-secondary)]">
                Shown to hospitality businesses paying annual GNV subscription invoices via Bank Transfer. Separate from business customer payments.
              </p>
              <input placeholder="Company Name" value={bankForm.companyName} onChange={(e) => setBankForm((f) => ({ ...f, companyName: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
              <div className="grid grid-cols-2 gap-2">
                <input required placeholder="Bank Name" value={bankForm.bankName} onChange={(e) => setBankForm((f) => ({ ...f, bankName: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
                <input placeholder="SWIFT / BIC Code" value={bankForm.swiftCode} onChange={(e) => setBankForm((f) => ({ ...f, swiftCode: e.target.value.toUpperCase() }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 uppercase font-mono" />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <input required placeholder="Account Name" value={bankForm.accountName} onChange={(e) => setBankForm((f) => ({ ...f, accountName: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
                <input required placeholder="Account Number" value={bankForm.accountNumber} onChange={(e) => setBankForm((f) => ({ ...f, accountNumber: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 font-mono" />
              </div>
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3 space-y-1 text-[11px]">
                <div className="font-semibold text-sky-400">GNV Paystack Subscription Settlement</div>
                <div>
                  Paystack Mode: <strong className="uppercase">{String((data.platformGateways as Record<string, Record<string, unknown>>)?.paystack?.mode || 'test')}</strong>{' '}
                  • Public: <span className="font-mono">{String((data.platformGateways as Record<string, Record<string, unknown>>)?.paystack?.publicKey || 'Not set')}</span>{' '}
                  • Secret: <strong>{String((data.platformGateways as Record<string, Record<string, unknown>>)?.paystack?.secretMask || 'Not configured')}</strong>
                </div>
                <div className="text-[var(--text-secondary)]">
                  Ensure your Paystack merchant dashboard has UBA <strong>{bankForm.accountNumber || '1032106454'}</strong> ({bankForm.accountName || 'GNV WORLDWIDE LIMITED'}) set as your payout settlement account.
                </div>
              </div>
              <textarea rows={2} placeholder="Transfer instructions" value={bankForm.instructions} onChange={(e) => setBankForm((f) => ({ ...f, instructions: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
              <div className="grid grid-cols-3 gap-2">
                <input placeholder="Billing Support Email" value={bankForm.supportEmail} onChange={(e) => setBankForm((f) => ({ ...f, supportEmail: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
                <input placeholder="Support Phone" value={bankForm.supportPhone} onChange={(e) => setBankForm((f) => ({ ...f, supportPhone: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
                <input type="number" min="0" max="30" placeholder="Grace Days" value={bankForm.defaultGraceDays} onChange={(e) => setBankForm((f) => ({ ...f, defaultGraceDays: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
              </div>
              <button type="submit" className="w-full rounded-xl bg-sky-600 text-white py-2.5 font-semibold">
                Save GNV Billing Configuration
              </button>
            </form>

            <form onSubmit={handleSavePlatformGateway} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 h-fit">
              <h3 className="text-sm font-bold flex items-center gap-2">
                <CreditCard className="w-4 h-4 text-emerald-400" />
                GNV Subscription Gateway Keys (Paystack Only)
              </h3>
              <p className="text-[var(--text-secondary)]">
                Configure GNV Worldwide&apos;s Paystack merchant keys exclusively for hotel/restaurant annual plan subscriptions. Encrypted at rest (AES-256-GCM) and never shared with tenant hotels or returned to frontend browsers.
              </p>
              <div className="grid grid-cols-2 gap-2">
                <select
                  value={gwForm.provider}
                  disabled
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 opacity-90"
                >
                  <option value="paystack">Paystack (Subscriptions Only)</option>
                </select>
                <select
                  value={gwForm.mode}
                  onChange={(e) => setGwForm((g) => ({ ...g, mode: e.target.value === 'live' ? 'live' : 'test' }))}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                >
                  <option value="test">Test Mode (Sandbox)</option>
                  <option value="live">Live Mode (Production)</option>
                </select>
              </div>
              <div>
                <label className="block text-[11px] text-[var(--text-secondary)] mb-1">
                  Paystack Public Key (pk_test_... / pk_live_...)
                </label>
                <input
                  required
                  placeholder="pk_test_..."
                  value={gwForm.publicKey}
                  onChange={(e) => setGwForm((g) => ({ ...g, publicKey: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 font-mono"
                />
              </div>
              <div>
                <label className="block text-[11px] text-[var(--text-secondary)] mb-1">
                  Paystack Secret Key (sk_test_... / sk_live_...)
                </label>
                <input
                  type="password"
                  placeholder={
                    (data.platformGateways as Record<string, Record<string, unknown>>)?.paystack?.hasSecretKey
                      ? `Saved (${String((data.platformGateways as Record<string, Record<string, unknown>>)?.paystack?.secretMask)}) — enter new secret to rotate`
                      : 'sk_test_...'
                  }
                  value={gwForm.secretKey}
                  onChange={(e) => setGwForm((g) => ({ ...g, secretKey: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 font-mono"
                />
              </div>
              <div>
                <label className="block text-[11px] text-[var(--text-secondary)] mb-1">
                  Webhook Secret (Optional — defaults to Secret Key)
                </label>
                <input
                  type="password"
                  placeholder="Optional dedicated webhook secret"
                  value={gwForm.webhookSecret}
                  onChange={(e) => setGwForm((g) => ({ ...g, webhookSecret: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 font-mono"
                />
              </div>
              <button type="submit" className="w-full rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white py-2.5 font-semibold">
                Verify &amp; Save Subscription Gateway Keys
              </button>
              <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-3 space-y-1 text-[11px]">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-bold text-amber-300">Flutterwave Subscription Gateway</span>
                  <span className="px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-300 text-[10px] font-bold uppercase">
                    {String((data.platformGateways as Record<string, Record<string, unknown>>)?.flutterwave?.status || 'dormant')}
                  </span>
                </div>
                <p className="text-[var(--text-secondary)]">
                  {String(
                    (data.platformGateways as Record<string, Record<string, unknown>>)?.flutterwave?.notice ||
                      'Flutterwave integration is prepared but currently inactive. Contact GNV platform administration for activation.'
                  )}
                </p>
              </div>
            </form>

            <div className="lg:col-span-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
              <h3 className="text-sm font-bold flex items-center gap-2">
                <ShieldAlert className="w-4 h-4 text-emerald-400" />
                GNV Administrative Audit Logs
              </h3>
              <div className="space-y-2 max-h-[420px] overflow-y-auto pr-1">
                {auditLogs.map((a) => (
                  <div key={String(a.id)} className="rounded-xl bg-[var(--bg-elevated)] p-3 space-y-1">
                    <div className="flex justify-between font-semibold">
                      <span className="text-sky-400">{String(a.action)}</span>
                      <span className="text-[var(--text-secondary)]">{String(a.created_at).slice(0, 19)}</span>
                    </div>
                    <div className="text-[11px] text-[var(--text-secondary)]">
                      Actor: {String(a.actor_name)} • Entity: {String(a.entity_type)} ({String(a.entity_id)})
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* EXTERNAL SHARED RIDER POOL */}
        {activeTab === 'rider-pool' && <ExternalRiderPoolPanel />}

        {/* SUPPORT, KNOWLEDGE BASE & MARKETPLACE GOVERNANCE */}
        {activeTab === 'enterprise-gov' && <EnterpriseGovernancePanel />}

        {/* SUPER ADMIN TEAM WORKFORCE & SPECIALIST RECRUITMENT */}
        {activeTab === 'team-workforce' && saAuthority && govWorkspace && (
          <PlatformWorkforcePanel
            callerAuthority={saAuthority}
            staff={(govWorkspace.staff as Array<Record<string, unknown>>) || []}
            roles={(govWorkspace.roles as Array<Record<string, unknown>>) || []}
            invitations={(govWorkspace.invitations as Array<Record<string, unknown>>) || []}
            transfers={(govWorkspace.transfers as Array<Record<string, unknown>>) || []}
            onRefresh={loadAll}
            onNotify={notifyGov}
          />
        )}

        {/* SUPER ADMIN TICKET QUEUE, ASSIGNMENT & ESCALATION TO ROOT ADMIN */}
        {activeTab === 'team-escalations' && saAuthority && govWorkspace && (
          <div className="space-y-6">
            <PlatformTicketWorkspace
              callerAuthority={saAuthority}
              tickets={(govWorkspace.tickets as Array<Record<string, unknown>>) || []}
              staff={(govWorkspace.staff as Array<Record<string, unknown>>) || []}
              teamWorkloads={
                (govWorkspace.teamWorkloads as Array<{
                  userId: string;
                  fullName: string;
                  roleSlug: string;
                  openCount: number;
                  escalatedCount: number;
                  breachedCount: number;
                }>) || []
              }
              onRefresh={loadAll}
              onNotify={notifyGov}
            />
            <PlatformEscalationsAndGovernancePanel
              callerAuthority={saAuthority}
              escalations={(govWorkspace.escalations as Array<Record<string, unknown>>) || []}
              businesses={(govWorkspace.businesses as Array<Record<string, unknown>>) || businesses}
              riskAssessments={(govWorkspace.riskAssessments as Array<Record<string, unknown>>) || []}
              restrictions={(govWorkspace.restrictions as Array<Record<string, unknown>>) || []}
              deletionRequests={(govWorkspace.deletionRequests as Array<Record<string, unknown>>) || []}
              slaPolicies={(govWorkspace.slaPolicies as Array<Record<string, unknown>>) || []}
              complianceCases={(govWorkspace.complianceCases as Array<Record<string, unknown>>) || []}
              supportAccessGrants={(govWorkspace.supportAccessGrants as Array<Record<string, unknown>>) || []}
              staff={(govWorkspace.staff as Array<Record<string, unknown>>) || []}
              onRefresh={loadAll}
              onNotify={notifyGov}
            />
          </div>
        )}

        {/* STAGE 4A: BUSINESS VERIFICATION & KYC */}
        {activeTab === 'verification' && (
          <EnterpriseVerificationPanel canVerify onNotify={(m, isErr) => notifyGov(m, Boolean(isErr))} />
        )}

        {/* STAGE 4B/4C: GNV SAAS FINANCIAL INTELLIGENCE & RECONCILIATION */}
        {activeTab === 'finance' && (
          <GnvFinancialIntelligencePanel canManageBilling canManageSubscriptions canReconcile onNotify={(m, isErr) => notifyGov(m, Boolean(isErr))} />
        )}

        {/* STAGE 4D: PLATFORM & BRANCH PERFORMANCE ANALYTICS */}
        {activeTab === 'analytics' && (
          <PlatformAnalyticsAndMonitoringPanel mode="analytics" onNotify={(m, isErr) => notifyGov(m, Boolean(isErr))} />
        )}

        {/* STAGE 4E: PLATFORM MONITORING, CRONS & INCIDENTS */}
        {activeTab === 'monitoring' && (
          <PlatformAnalyticsAndMonitoringPanel mode="monitoring" canManageMonitoring onNotify={(m, isErr) => notifyGov(m, Boolean(isErr))} />
        )}

        {/* ACCOUNT & DEVICE SESSIONS */}
        {activeTab === 'my-account' && saAuthority && govWorkspace && (
          <PlatformAuditSecurityAndAccountPanel
            mode="account"
            callerAuthority={saAuthority}
            notifications={(govWorkspace.notifications as Array<Record<string, unknown>>) || []}
            auditLogs={(govWorkspace.auditLogs as Array<Record<string, unknown>>) || []}
            securityLogs={(govWorkspace.securityLogs as Array<Record<string, unknown>>) || []}
            activeSessions={(govWorkspace.activeSessions as Array<Record<string, unknown>>) || []}
            platformSettings={null}
            onRefresh={loadAll}
            onNotify={notifyGov}
          />
        )}
      </div>
    </PortalShell>
  );
}
