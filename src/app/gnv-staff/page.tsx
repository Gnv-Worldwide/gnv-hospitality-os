'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import {
  Activity,
  BarChart3,
  Bell,
  CheckCircle2,
  CreditCard,
  FileCheck2,
  LifeBuoy,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import { PortalShell, NavItem } from '@/components/ui/PortalShell';
import { BrandLoadingScreen } from '@/components/ui/BrandLoadingScreen';
import { checkClientAuthMe } from '@/lib/auth/client-session';
import { resolveAuthorizedPortalPath } from '@/lib/auth/session-config';
import {
  PlatformAuditSecurityAndAccountPanel,
  PlatformEscalationsAndGovernancePanel,
  PlatformTicketWorkspace,
} from '@/components/platform/PlatformGovernanceSubpanels';
import { EnterpriseVerificationPanel } from '@/components/platform/EnterpriseVerificationPanel';
import { GnvFinancialIntelligencePanel } from '@/components/platform/GnvFinancialIntelligencePanel';
import { PlatformAnalyticsAndMonitoringPanel } from '@/components/platform/PlatformAnalyticsAndMonitoringPanel';

export default function GnvStaffPortalPage() {
  const router = useRouter();
  const [activeTab, setActiveTab] = useState('dashboard');
  const [workspace, setWorkspace] = useState<Record<string, unknown> | null>(null);
  const [healthInfo, setHealthInfo] = useState<Record<string, unknown> | null>(null);
  const [billingOverview, setBillingOverview] = useState<Record<string, unknown> | null>(null);
  const [userId, setUserId] = useState<string | null>(null);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');

  const notify = useCallback((text: string, isErr = false) => {
    if (isErr) {
      setErr(text);
      setMsg('');
    } else {
      setMsg(text);
      setErr('');
    }
  }, []);

  const loadWorkspace = useCallback(async () => {
    const auth = await checkClientAuthMe();
    if (auth.status === 'unauthenticated') {
      router.replace('/gnv-staff/login');
      return;
    }
    if (auth.status === 'transient_error') {
      setErr('Temporary connection interruption. Please refresh.');
      return;
    }
    if (auth.user.mustChangePassword) {
      router.replace('/change-password');
      return;
    }
    if (auth.user.portalType !== 'platform_admin' || !auth.user.mfaVerifiedAt) {
      router.replace(
        auth.user.portalType === 'platform_admin'
          ? '/gnv-staff/login'
          : resolveAuthorizedPortalPath(auth.user)
      );
      return;
    }
    setUserId(String(auth.user.userId || auth.user.id || ''));

    const res = await fetch('/api/root-control/overview', { cache: 'no-store' });
    if (!res.ok) {
      setErr('Unable to load GNV Staff workspace.');
      return;
    }
    const ws = await res.json();
    setWorkspace(ws);

    const perms = new Set<string>(ws.authority?.permissions || []);
    if (perms.has('platform.health.view') || ws.authority?.isRootAdmin) {
      const hRes = await fetch('/api/super-admin/health', { cache: 'no-store' }).catch(() => null);
      if (hRes?.ok) setHealthInfo(await hRes.json());
    }
    if (perms.has('billing.view') || perms.has('subscription.view') || ws.authority?.isRootAdmin) {
      const bRes = await fetch('/api/super-admin/overview', { cache: 'no-store' }).catch(() => null);
      if (bRes?.ok) setBillingOverview(await bRes.json());
    }
  }, [router]);

  useEffect(() => {
    loadWorkspace();
  }, [loadWorkspace]);

  if (!workspace) {
    return (
      <BrandLoadingScreen
        label="Loading GNV Staff Workspace..."
        sublabel="Role-Based Platform Operations & Support"
      />
    );
  }

  const authority = workspace.authority as {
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
  };
  const perms = new Set(authority.permissions);
  const stats = (workspace.stats || {}) as Record<string, number>;
  const businesses = (workspace.businesses || []) as Array<Record<string, unknown>>;
  const staff = (workspace.staff || []) as Array<Record<string, unknown>>;
  const tickets = (workspace.tickets || []) as Array<Record<string, unknown>>;
  const escalations = (workspace.escalations || []) as Array<Record<string, unknown>>;
  const riskAssessments = (workspace.riskAssessments || []) as Array<Record<string, unknown>>;
  const restrictions = (workspace.restrictions || []) as Array<Record<string, unknown>>;
  const deletionRequests = (workspace.deletionRequests || []) as Array<Record<string, unknown>>;
  const notifications = (workspace.notifications || []) as Array<Record<string, unknown>>;
  const auditLogs = (workspace.auditLogs || []) as Array<Record<string, unknown>>;
  const securityLogs = (workspace.securityLogs || []) as Array<Record<string, unknown>>;
  const unreadNotifs = notifications.filter((n) => Number(n.is_read) === 0).length;

  const canTickets = perms.has('support.ticket.view') || authority.isRootAdmin;
  const canOnboardingOps = perms.has('business.verify') || authority.isRootAdmin;
  const canBillingDesk = perms.has('billing.view') || perms.has('subscription.view') || perms.has('finance.reconcile') || authority.isRootAdmin;
  const canTechHealth = perms.has('platform.health.view') || perms.has('monitoring.manage') || authority.isRootAdmin;
  const canAnalytics = perms.has('analytics.view') || authority.isRootAdmin;
  const canRiskOrEsc =
    perms.has('fraud.flag') ||
    perms.has('compliance.manage') ||
    perms.has('business.restrict') ||
    perms.has('business.support_access') ||
    authority.isSuperAdmin ||
    authority.isRootAdmin;

  const navItems: NavItem[] = [
    { id: 'dashboard', label: `${authority.roleName} Desk`, icon: <BarChart3 className="w-4 h-4" /> },
    ...(canTickets ? [{ id: 'tickets', label: 'Support Tickets', icon: <LifeBuoy className="w-4 h-4" />, badge: tickets.length }] : []),
    ...(canOnboardingOps
      ? [{ id: 'operations', label: 'Business Verification', icon: <FileCheck2 className="w-4 h-4" />, badge: businesses.length }]
      : []),
    ...(canBillingDesk
      ? [{ id: 'billing', label: 'Billing & Finance', icon: <CreditCard className="w-4 h-4" /> }]
      : []),
    ...(canAnalytics
      ? [{ id: 'analytics', label: 'Performance Analytics', icon: <BarChart3 className="w-4 h-4" /> }]
      : []),
    ...(canTechHealth
      ? [{ id: 'technical', label: 'Health & Incidents', icon: <Activity className="w-4 h-4" /> }]
      : []),
    ...(canRiskOrEsc
      ? [{ id: 'escalations', label: 'Governance & Risk', icon: <CheckCircle2 className="w-4 h-4" />, badge: escalations.length }]
      : []),
    { id: 'notifications', label: 'Notifications', icon: <Bell className="w-4 h-4" />, badge: unreadNotifs || undefined },
    { id: 'account', label: 'My Account & Sessions', icon: <ShieldCheck className="w-4 h-4" /> },
  ];

  const handleToggleVerification = async (biz: Record<string, unknown>, verificationStatus: 'verified' | 'pending' | 'rejected', publish: boolean) => {
    const res = await fetch('/api/super-admin/enterprise', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'business_verification',
        businessId: biz.id,
        verificationStatus,
        isMarketplacePublished: publish,
      }),
    });
    const j = await res.json();
    if (!res.ok) {
      notify(j.error || 'Could not update verification status.', true);
      return;
    }
    notify(`Updated ${String(biz.name)}: verification=${verificationStatus}, published=${publish ? 'YES' : 'HIDDEN'}.`);
    await loadWorkspace();
  };

  return (
    <PortalShell
      portalTitle="GNV Platform Staff Portal"
      subtitle={`${authority.department} • ${authority.jobTitle || authority.roleName}`}
      userId={userId}
      userName={authority.fullName}
      userRoleLabel={`Level ${authority.hierarchyLevel} • ${authority.roleName}`}
      logoutRedirectPath="/gnv-staff/login"
      navItems={navItems}
      activeTab={activeTab}
      onSelectTab={setActiveTab}
    >
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-sky-500/30 bg-sky-500/10 px-4 py-3 text-xs">
          <div>
            Signed in as <strong>{authority.fullName}</strong> ({authority.roleName}) •{' '}
            <span className="font-mono text-sky-300">{authority.permissions.length} authorized permissions</span>
          </div>
          <div className="flex items-center gap-2">
            {authority.isRootAdmin && (
              <Link href="/root-control" className="rounded-xl border border-purple-400/40 px-3 py-1 font-semibold text-purple-200">
                Root Control →
              </Link>
            )}
            {(authority.isSuperAdmin || authority.isRootAdmin) && (
              <Link href="/super-admin" className="rounded-xl border border-sky-400/40 px-3 py-1 font-semibold text-sky-200">
                Super Admin Console →
              </Link>
            )}
            <button type="button" onClick={loadWorkspace} className="rounded-xl border border-[var(--border-subtle)] px-3 py-1 inline-flex items-center gap-1">
              <RefreshCw className="w-3.5 h-3.5" /> Refresh
            </button>
          </div>
        </div>

        {(msg || err) && (
          <div
            className={`rounded-xl border px-4 py-2.5 text-xs ${
              err
                ? 'border-rose-500/40 bg-rose-500/10 text-rose-300'
                : 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
            }`}
          >
            {err || msg}
          </div>
        )}

        {activeTab === 'dashboard' && (
          <div className="space-y-5 text-xs">
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
                <div className="text-[11px] text-[var(--text-secondary)]">Role Specialization</div>
                <div className="text-base font-bold mt-1">{authority.roleName}</div>
                <div className="text-[10px] text-[var(--text-secondary)]">{authority.department}</div>
              </div>
              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
                <div className="text-[11px] text-[var(--text-secondary)]">My Ticket Queue</div>
                <div className="text-2xl font-bold mt-1">{tickets.length}</div>
                <div className="text-[10px] text-[var(--text-secondary)]">{stats.open_tickets ?? 0} total platform open</div>
              </div>
              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
                <div className="text-[11px] text-[var(--text-secondary)]">Escalations Tracked</div>
                <div className="text-2xl font-bold mt-1">{escalations.length}</div>
                <div className="text-[10px] text-[var(--text-secondary)]">Escalated cases involving you</div>
              </div>
              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
                <div className="text-[11px] text-[var(--text-secondary)]">Unread Alerts</div>
                <div className="text-2xl font-bold mt-1">{unreadNotifs}</div>
                <div className="text-[10px] text-[var(--text-secondary)]">Notifications &amp; security notices</div>
              </div>
            </div>

            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-2">
              <div className="font-bold text-sm">Authorized Server Permissions</div>
              <div className="flex flex-wrap gap-1.5">
                {authority.permissions.map((perm) => (
                  <span key={perm} className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-1 font-mono text-[10px]">
                    {perm}
                  </span>
                ))}
              </div>
            </div>
          </div>
        )}

        {activeTab === 'tickets' && canTickets && (
          <PlatformTicketWorkspace
            callerAuthority={authority}
            tickets={tickets}
            staff={staff}
            onRefresh={loadWorkspace}
            onNotify={notify}
          />
        )}

        {activeTab === 'operations' && canOnboardingOps && (
          <EnterpriseVerificationPanel
            canVerify={perms.has('business.verify') || authority.isRootAdmin}
            onNotify={notify}
          />
        )}

        {activeTab === 'billing' && canBillingDesk && (
          <GnvFinancialIntelligencePanel
            canManageBilling={perms.has('billing.manage') || authority.isRootAdmin}
            canManageSubscriptions={perms.has('subscription.manage') || authority.isRootAdmin}
            canReconcile={perms.has('finance.reconcile') || perms.has('billing.manage') || authority.isRootAdmin}
            onNotify={notify}
          />
        )}

        {activeTab === 'analytics' && canAnalytics && (
          <PlatformAnalyticsAndMonitoringPanel mode="analytics" onNotify={notify} />
        )}

        {activeTab === 'technical' && canTechHealth && (
          <PlatformAnalyticsAndMonitoringPanel
            mode="monitoring"
            canManageMonitoring={perms.has('monitoring.manage') || authority.isRootAdmin}
            onNotify={notify}
          />
        )}

        {activeTab === 'escalations' && canRiskOrEsc && (
          <PlatformEscalationsAndGovernancePanel
            callerAuthority={authority}
            escalations={escalations}
            businesses={businesses}
            riskAssessments={riskAssessments}
            complianceCases={(workspace.complianceCases as Array<Record<string, unknown>>) || []}
            supportAccessGrants={(workspace.supportAccessGrants as Array<Record<string, unknown>>) || []}
            restrictions={restrictions}
            deletionRequests={deletionRequests}
            slaPolicies={(workspace.slaPolicies as Array<Record<string, unknown>>) || []}
            staff={staff}
            onRefresh={loadWorkspace}
            onNotify={notify}
          />
        )}

        {activeTab === 'notifications' && (
          <PlatformAuditSecurityAndAccountPanel
            mode="notifications"
            callerAuthority={authority}
            notifications={notifications}
            auditLogs={auditLogs}
            securityLogs={securityLogs}
            activeSessions={[]}
            platformSettings={null}
            onRefresh={loadWorkspace}
            onNotify={notify}
          />
        )}

        {activeTab === 'account' && (
          <PlatformAuditSecurityAndAccountPanel
            mode="account"
            callerAuthority={authority}
            notifications={notifications}
            auditLogs={auditLogs}
            securityLogs={securityLogs}
            activeSessions={[]}
            platformSettings={null}
            onRefresh={loadWorkspace}
            onNotify={notify}
          />
        )}
      </div>
    </PortalShell>
  );
}
