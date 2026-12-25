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
  const canBillingDesk = perms.has('billing.view') || perms.has('subscription.view') || authority.isRootAdmin;
  const canTechHealth = perms.has('platform.health.view') || authority.isRootAdmin;
  const canRiskOrEsc =
    perms.has('fraud.flag') || perms.has('business.restrict') || authority.isSuperAdmin || authority.isRootAdmin;

  const navItems: NavItem[] = [
    { id: 'dashboard', label: `${authority.roleName} Desk`, icon: <BarChart3 className="w-4 h-4" /> },
    ...(canTickets ? [{ id: 'tickets', label: 'Support Tickets', icon: <LifeBuoy className="w-4 h-4" />, badge: tickets.length }] : []),
    ...(canOnboardingOps
      ? [{ id: 'operations', label: 'Business Verification', icon: <FileCheck2 className="w-4 h-4" />, badge: businesses.length }]
      : []),
    ...(canBillingDesk
      ? [{ id: 'billing', label: 'Billing & Subscriptions', icon: <CreditCard className="w-4 h-4" /> }]
      : []),
    ...(canTechHealth
      ? [{ id: 'technical', label: 'Technical Health & System', icon: <Activity className="w-4 h-4" /> }]
      : []),
    ...(canRiskOrEsc
      ? [{ id: 'escalations', label: 'Escalations & Risk', icon: <CheckCircle2 className="w-4 h-4" />, badge: escalations.length }]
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
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 text-xs">
            <h3 className="text-sm font-bold flex items-center gap-2">
              <FileCheck2 className="w-4 h-4 text-emerald-400" /> Onboarding &amp; Business Verification Queue
            </h3>
            <div className="space-y-2.5">
              {businesses.map((b) => (
                <div key={String(b.id)} className="rounded-xl bg-[var(--bg-app)] p-3.5 flex flex-wrap justify-between items-center gap-3">
                  <div>
                    <strong className="text-sm">{String(b.name)}</strong> ({String(b.category)})
                    <div className="text-[11px] text-[var(--text-secondary)]">
                      Status: <strong className="uppercase">{String(b.status)}</strong> • Verification:{' '}
                      <strong className="uppercase text-sky-300">{String(b.verification_status || 'verified')}</strong> • Published:{' '}
                      <strong>{Number(b.is_marketplace_published ?? 1) === 1 ? 'YES' : 'HIDDEN'}</strong>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => handleToggleVerification(b, 'verified', true)}
                      className="rounded-lg bg-emerald-600 text-white px-3 py-1.5 font-semibold"
                    >
                      Verify &amp; Publish
                    </button>
                    <button
                      type="button"
                      onClick={() => handleToggleVerification(b, 'pending', false)}
                      className="rounded-lg border border-amber-500/40 text-amber-300 px-3 py-1.5"
                    >
                      Hold Review
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {activeTab === 'billing' && canBillingDesk && (
          <div className="space-y-4 text-xs">
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
              <h3 className="text-sm font-bold flex items-center gap-2">
                <CreditCard className="w-4 h-4 text-sky-400" /> Billing &amp; Subscription Inquiry Desk
              </h3>
              {!billingOverview ? (
                <div className="text-[var(--text-secondary)]">Loading subscription ledger...</div>
              ) : (
                <>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                    <div className="rounded-xl bg-[var(--bg-app)] p-3">
                      <div className="text-[10px] text-[var(--text-secondary)]">Active Businesses</div>
                      <div className="text-lg font-bold">{String((billingOverview.kpis as Record<string, number>)?.activeSubscriptions ?? 0)}</div>
                    </div>
                    <div className="rounded-xl bg-[var(--bg-app)] p-3">
                      <div className="text-[10px] text-[var(--text-secondary)]">Pending Transfers</div>
                      <div className="text-lg font-bold">{String((billingOverview.kpis as Record<string, number>)?.pendingTransfersCount ?? 0)}</div>
                    </div>
                    <div className="rounded-xl bg-[var(--bg-app)] p-3">
                      <div className="text-[10px] text-[var(--text-secondary)]">Outstanding Invoices</div>
                      <div className="text-lg font-bold">{String(((billingOverview.outstandingInvoices as unknown[]) || []).length)}</div>
                    </div>
                    <div className="rounded-xl bg-[var(--bg-app)] p-3">
                      <div className="text-[10px] text-[var(--text-secondary)]">Active Trials</div>
                      <div className="text-lg font-bold">{String((billingOverview.kpis as Record<string, number>)?.activeTrials ?? 0)}</div>
                    </div>
                  </div>
                  <div className="space-y-1.5">
                    {((billingOverview.outstandingInvoices as Array<Record<string, unknown>>) || []).slice(0, 12).map((inv) => (
                      <div key={String(inv.id)} className="rounded-xl bg-[var(--bg-app)] p-2.5 flex justify-between">
                        <span>
                          <strong className="font-mono text-sky-400">{String(inv.invoice_number)}</strong> — {String(inv.business_name)}
                        </span>
                        <span className="uppercase font-semibold text-amber-300">
                          {String(inv.status)} • {String(inv.currency || 'NGN')} {Number(inv.amount || 0).toLocaleString()}
                        </span>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </div>
          </div>
        )}

        {activeTab === 'technical' && canTechHealth && (
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 text-xs">
            <h3 className="text-sm font-bold flex items-center gap-2">
              <Activity className="w-4 h-4 text-emerald-400" /> Technical Health &amp; Security Diagnostics
            </h3>
            {!healthInfo ? (
              <div className="text-[var(--text-secondary)]">Loading diagnostics...</div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="rounded-xl bg-[var(--bg-app)] p-3">
                  <div className="text-[10px] text-[var(--text-secondary)]">Readiness Verdict</div>
                  <div className="text-lg font-bold uppercase text-emerald-300">{String(healthInfo.verdict || 'ok')}</div>
                </div>
                <div className="rounded-xl bg-[var(--bg-app)] p-3">
                  <div className="text-[10px] text-[var(--text-secondary)]">Database Dialect</div>
                  <div className="text-lg font-bold">{String(healthInfo.dialect || 'sqlite')}</div>
                </div>
                <div className="rounded-xl bg-[var(--bg-app)] p-3">
                  <div className="text-[10px] text-[var(--text-secondary)]">RLS Role Enforced</div>
                  <div className="text-lg font-bold">{String(Boolean(healthInfo.databaseRlsRoleEnforced))}</div>
                </div>
              </div>
            )}
          </div>
        )}

        {activeTab === 'escalations' && canRiskOrEsc && (
          <PlatformEscalationsAndGovernancePanel
            callerAuthority={authority}
            escalations={escalations}
            businesses={businesses}
            riskAssessments={riskAssessments}
            restrictions={restrictions}
            deletionRequests={deletionRequests}
            slaPolicies={(workspace.slaPolicies as Array<Record<string, unknown>>) || []}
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
