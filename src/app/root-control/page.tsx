'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import {
  Activity,
  AlertTriangle,
  BarChart3,
  Bell,
  Building2,
  Crown,
  FileText,
  LifeBuoy,
  RefreshCw,
  Settings,
  ShieldCheck,
  TrendingUp,
  Users,
} from 'lucide-react';
import { PortalShell, NavItem } from '@/components/ui/PortalShell';
import { BrandLoadingScreen } from '@/components/ui/BrandLoadingScreen';
import { checkClientAuthMe } from '@/lib/auth/client-session';
import { resolveAuthorizedPortalPath } from '@/lib/auth/session-config';
import { PlatformWorkforcePanel } from '@/components/platform/PlatformWorkforcePanel';
import {
  PlatformAuditSecurityAndAccountPanel,
  PlatformEscalationsAndGovernancePanel,
  PlatformTicketWorkspace,
} from '@/components/platform/PlatformGovernanceSubpanels';
import { EnterpriseVerificationPanel } from '@/components/platform/EnterpriseVerificationPanel';
import { GnvFinancialIntelligencePanel } from '@/components/platform/GnvFinancialIntelligencePanel';
import { PlatformAnalyticsAndMonitoringPanel } from '@/components/platform/PlatformAnalyticsAndMonitoringPanel';

export default function RootControlCentrePage() {
  const router = useRouter();
  const [activeTab, setActiveTab] = useState('overview');
  const [workspace, setWorkspace] = useState<Record<string, unknown> | null>(null);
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
      router.replace('/root-control/login');
      return;
    }
    if (auth.status === 'transient_error') {
      setErr('Temporary connection interruption. Please retry.');
      return;
    }
    if (auth.user.mustChangePassword) {
      router.replace('/change-password');
      return;
    }
    if (
      auth.user.portalType !== 'platform_admin' ||
      auth.user.platformRole !== 'root_admin' ||
      !auth.user.mfaVerifiedAt
    ) {
      router.replace(
        auth.user.portalType === 'platform_admin' && !auth.user.mfaVerifiedAt
          ? '/root-control/login'
          : resolveAuthorizedPortalPath(auth.user)
      );
      return;
    }
    setUserId(String(auth.user.userId || auth.user.id || ''));

    const res = await fetch('/api/root-control/overview', { cache: 'no-store' });
    if (!res.ok) {
      setErr('Unable to load Root Control governance workspace.');
      return;
    }
    setWorkspace(await res.json());
  }, [router]);

  useEffect(() => {
    loadWorkspace();
  }, [loadWorkspace]);

  if (!workspace) {
    return (
      <BrandLoadingScreen
        label="Loading GNV Root Control Centre..."
        sublabel="Level 1 Platform Governance & Security Oversight"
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
  const stats = (workspace.stats || {}) as Record<string, number>;
  const businesses = (workspace.businesses || []) as Array<Record<string, unknown>>;
  const staff = (workspace.staff || []) as Array<Record<string, unknown>>;
  const roles = (workspace.roles || []) as Array<Record<string, unknown>>;
  const invitations = (workspace.invitations || []) as Array<Record<string, unknown>>;
  const transfers = (workspace.transfers || []) as Array<Record<string, unknown>>;
  const tickets = (workspace.tickets || []) as Array<Record<string, unknown>>;
  const escalations = (workspace.escalations || []) as Array<Record<string, unknown>>;
  const auditLogs = (workspace.auditLogs || []) as Array<Record<string, unknown>>;
  const securityLogs = (workspace.securityLogs || []) as Array<Record<string, unknown>>;
  const riskAssessments = (workspace.riskAssessments || []) as Array<Record<string, unknown>>;
  const restrictions = (workspace.restrictions || []) as Array<Record<string, unknown>>;
  const deletionRequests = (workspace.deletionRequests || []) as Array<Record<string, unknown>>;
  const notifications = (workspace.notifications || []) as Array<Record<string, unknown>>;
  const activeSessions = (workspace.activeSessions || []) as Array<Record<string, unknown>>;
  const platformSettings = (workspace.platformSettings || null) as {
    opsConfig?: { supportEmail?: string; supportPhone?: string; maintenanceBanner?: string; enforceStrictVerification?: boolean };
    gatewayControl?: NonNullable<React.ComponentProps<typeof PlatformAuditSecurityAndAccountPanel>['platformSettings']>['gatewayControl'];
  } | null;

  const unreadNotifs = notifications.filter((n) => Number(n.is_read) === 0).length;

  const navItems: NavItem[] = [
    { id: 'overview', label: 'Overview & Platform Stats', icon: <BarChart3 className="w-4 h-4" /> },
    { id: 'finance', label: 'GNV Financial Intelligence', icon: <TrendingUp className="w-4 h-4" /> },
    { id: 'analytics', label: 'Business Analytics', icon: <BarChart3 className="w-4 h-4" /> },
    { id: 'businesses', label: 'Businesses & Verification', icon: <Building2 className="w-4 h-4" />, badge: stats.active_businesses },
    { id: 'monitoring', label: 'Health & Incidents', icon: <Activity className="w-4 h-4" /> },
    { id: 'workforce', label: 'Admins, Staff & Roles', icon: <Users className="w-4 h-4" />, badge: staff.length },
    {
      id: 'escalations',
      label: 'Escalations & Deletions',
      icon: <AlertTriangle className="w-4 h-4" />,
      badge: Number(stats.pending_escalations || 0) + Number(stats.pending_deletions || 0),
    },
    { id: 'tickets', label: 'All Support Tickets', icon: <LifeBuoy className="w-4 h-4" />, badge: stats.open_tickets },
    { id: 'notifications', label: 'Security & Alerts', icon: <Bell className="w-4 h-4" />, badge: unreadNotifs || undefined },
    { id: 'audit', label: 'Audit History', icon: <FileText className="w-4 h-4" /> },
    { id: 'settings', label: 'Platform Settings & Sessions', icon: <Settings className="w-4 h-4" /> },
    { id: 'account', label: 'My Root Account & 2FA', icon: <ShieldCheck className="w-4 h-4" /> },
  ];

  return (
    <PortalShell
      portalTitle="GNV Root Control Centre"
      subtitle="Level 1 Platform Owner Governance, RBAC & Audit"
      userId={userId}
      userName={authority.fullName}
      userRoleLabel="Level 1 • Root Admin"
      logoutRedirectPath="/root-control/login"
      navItems={navItems}
      activeTab={activeTab}
      onSelectTab={setActiveTab}
    >
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-purple-500/30 bg-purple-500/10 px-4 py-3 text-xs">
          <div className="flex items-center gap-2">
            <Crown className="w-4 h-4 text-purple-300" />
            <span className="font-semibold text-purple-100">
              Root Governance Authority Active • Hardware/TOTP MFA Verified
            </span>
          </div>
          <div className="flex items-center gap-2">
            <Link
              href="/super-admin"
              className="rounded-xl border border-purple-400/40 px-3 py-1.5 font-semibold text-purple-200 hover:bg-purple-500/20"
            >
              Open Commercial Super Admin View →
            </Link>
            <button
              type="button"
              onClick={loadWorkspace}
              className="rounded-xl border border-[var(--border-subtle)] px-3 py-1.5 inline-flex items-center gap-1"
            >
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

        {activeTab === 'overview' && (
          <div className="space-y-5">
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
              {[
                { label: 'Active Businesses', value: stats.active_businesses ?? 0, sub: `${stats.archived_businesses ?? 0} archived` },
                { label: 'Active Subscriptions', value: stats.paid_subscriptions ?? 0, sub: `${stats.active_trials ?? 0} free trials` },
                { label: 'Internal GNV Staff', value: staff.length, sub: `${invitations.filter((i) => i.status === 'pending').length} pending invites` },
                {
                  label: 'Escalations & Deletions',
                  value: Number(stats.pending_escalations || 0) + Number(stats.pending_deletions || 0),
                  sub: `${stats.open_tickets ?? 0} open support tickets`,
                },
              ].map((card) => (
                <div key={card.label} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
                  <div className="text-[11px] text-[var(--text-secondary)]">{card.label}</div>
                  <div className="text-2xl font-bold mt-1">{card.value}</div>
                  <div className="text-[10px] text-[var(--text-secondary)] mt-0.5">{card.sub}</div>
                </div>
              ))}
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 text-xs">
              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2.5">
                <div className="flex justify-between items-center">
                  <h3 className="font-bold text-sm">Recent Administrative Audit Events</h3>
                  <button type="button" onClick={() => setActiveTab('audit')} className="text-sky-400 hover:underline">
                    View all →
                  </button>
                </div>
                {auditLogs.slice(0, 6).map((a) => (
                  <div key={String(a.id)} className="rounded-xl bg-[var(--bg-app)] p-2.5 flex justify-between gap-2">
                    <div>
                      <span className="font-mono text-sky-400 font-semibold">{String(a.action)}</span> — {String(a.actor_name)}
                    </div>
                    <span className="text-[10px] text-[var(--text-secondary)]">
                      {new Date(String(a.created_at)).toLocaleTimeString()}
                    </span>
                  </div>
                ))}
              </div>

              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2.5">
                <div className="flex justify-between items-center">
                  <h3 className="font-bold text-sm">Pending Escalations &amp; Governance Queue</h3>
                  <button type="button" onClick={() => setActiveTab('escalations')} className="text-amber-300 hover:underline">
                    Review queue →
                  </button>
                </div>
                {escalations.slice(0, 5).map((e) => (
                  <div key={String(e.id)} className="rounded-xl bg-[var(--bg-app)] p-2.5 flex justify-between gap-2">
                    <span>
                      <strong className="font-mono text-sky-400">{String(e.ticket_ref)}</strong> — {String(e.ticket_subject)}
                    </span>
                    <span className="uppercase text-[10px] font-bold text-amber-300">{String(e.decision_status)}</span>
                  </div>
                ))}
                {escalations.length === 0 && (
                  <div className="text-[var(--text-secondary)] py-4">All escalated cases are clear.</div>
                )}
              </div>
            </div>
          </div>
        )}

        {activeTab === 'workforce' && (
          <PlatformWorkforcePanel
            callerAuthority={authority}
            staff={staff}
            roles={roles}
            invitations={invitations}
            transfers={transfers}
            onRefresh={loadWorkspace}
            onNotify={notify}
          />
        )}

        {activeTab === 'finance' && (
          <GnvFinancialIntelligencePanel
            canManageBilling
            canManageSubscriptions
            canReconcile
            onNotify={notify}
          />
        )}

        {activeTab === 'analytics' && (
          <PlatformAnalyticsAndMonitoringPanel mode="analytics" onNotify={notify} />
        )}

        {activeTab === 'monitoring' && (
          <PlatformAnalyticsAndMonitoringPanel mode="monitoring" canManageMonitoring onNotify={notify} />
        )}

        {activeTab === 'escalations' && (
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

        {activeTab === 'tickets' && (
          <PlatformTicketWorkspace
            callerAuthority={authority}
            tickets={tickets}
            staff={staff}
            teamWorkloads={
              (workspace.teamWorkloads as Array<{
                userId: string;
                fullName: string;
                roleSlug: string;
                openCount: number;
                escalatedCount: number;
                breachedCount: number;
              }>) || []
            }
            onRefresh={loadWorkspace}
            onNotify={notify}
          />
        )}

        {activeTab === 'businesses' && (
          <EnterpriseVerificationPanel canVerify onNotify={notify} />
        )}

        {activeTab === 'notifications' && (
          <PlatformAuditSecurityAndAccountPanel
            mode="notifications"
            callerAuthority={authority}
            notifications={notifications}
            auditLogs={auditLogs}
            securityLogs={securityLogs}
            activeSessions={activeSessions}
            platformSettings={platformSettings}
            onRefresh={loadWorkspace}
            onNotify={notify}
          />
        )}

        {activeTab === 'audit' && (
          <PlatformAuditSecurityAndAccountPanel
            mode="audit"
            callerAuthority={authority}
            notifications={notifications}
            auditLogs={auditLogs}
            securityLogs={securityLogs}
            activeSessions={activeSessions}
            platformSettings={platformSettings}
            onRefresh={loadWorkspace}
            onNotify={notify}
          />
        )}

        {activeTab === 'settings' && (
          <PlatformAuditSecurityAndAccountPanel
            mode="settings"
            callerAuthority={authority}
            notifications={notifications}
            auditLogs={auditLogs}
            securityLogs={securityLogs}
            activeSessions={activeSessions}
            platformSettings={platformSettings}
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
            activeSessions={activeSessions}
            platformSettings={platformSettings}
            onRefresh={loadWorkspace}
            onNotify={notify}
          />
        )}
      </div>
    </PortalShell>
  );
}
