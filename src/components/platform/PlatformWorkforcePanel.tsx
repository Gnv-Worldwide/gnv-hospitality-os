'use client';

import React, { useMemo, useState } from 'react';
import {
  ArrowRightLeft,
  Ban,
  CheckCircle2,
  KeyRound,
  Mail,
  Plus,
  RefreshCw,
  Shield,
  ShieldAlert,
  ShieldCheck,
  UserPlus,
  Users,
} from 'lucide-react';
import { ALL_PLATFORM_PERMISSIONS, ROOT_EXCLUSIVE_PERMISSIONS } from '@/lib/auth/platform-rbac-constants';

export interface PlatformWorkforcePanelProps {
  callerAuthority: {
    userId: string;
    roleSlug: string;
    hierarchyLevel: number;
    isRootAdmin: boolean;
    isSuperAdmin: boolean;
    permissions: string[];
  };
  staff: Array<Record<string, unknown>>;
  roles: Array<Record<string, unknown>>;
  invitations: Array<Record<string, unknown>>;
  transfers: Array<Record<string, unknown>>;
  onRefresh: () => Promise<void>;
  onNotify: (msg: string, isErr?: boolean) => void;
}

export function PlatformWorkforcePanel({
  callerAuthority,
  staff,
  roles,
  invitations,
  transfers,
  onRefresh,
  onNotify,
}: PlatformWorkforcePanelProps) {
  const perms = useMemo(() => new Set(callerAuthority.permissions), [callerAuthority.permissions]);
  const canCreateOrManageStaff = callerAuthority.isRootAdmin || perms.has('staff.manage');
  const canInviteStaff = callerAuthority.isRootAdmin || perms.has('staff.invite');
  const canManageRoles = callerAuthority.isRootAdmin || perms.has('roles.manage');
  const canTransfer = callerAuthority.isRootAdmin || perms.has('staff.transfer');
  const canRevokeSessions = callerAuthority.isRootAdmin || perms.has('staff.sessions.revoke');

  const [subTab, setSubTab] = useState<'directory' | 'recruit' | 'invitations' | 'roles' | 'transfers'>('directory');
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState(false);

  const superAdmins = useMemo(
    () => staff.filter((s) => Number(s.hierarchy_level) === 2 && String(s.account_status) === 'active'),
    [staff]
  );

  // Recruitment form (direct creation OR email invitation)
  const [recruitMode, setRecruitMode] = useState<'invite' | 'direct'>(canInviteStaff ? 'invite' : 'direct');
  const [recruitForm, setRecruitForm] = useState({
    email: '',
    fullName: '',
    phone: '',
    password: '',
    roleSlugOrId: 'support_admin',
    department: 'Customer & Business Support',
    jobTitle: 'Support Admin',
    managingSuperAdminId: '',
    supervisorUserId: '',
    requirePasswordChange: true,
    ttlHours: '48',
  });

  // Inline editing state
  const [editingUserId, setEditingUserId] = useState<string | null>(null);
  const [editForm, setEditForm] = useState({
    roleSlugOrId: '',
    department: '',
    jobTitle: '',
    supervisorUserId: '',
    grants: [] as string[],
    revokes: [] as string[],
  });

  // Transfer modal/inline state
  const [transferUserId, setTransferUserId] = useState<string | null>(null);
  const [transferForm, setTransferForm] = useState({ toSuperAdminId: '', reason: '' });

  // Custom Level 3 role builder
  const [roleForm, setRoleForm] = useState({
    slug: '',
    name: '',
    description: '',
    permissions: ['business.view', 'support.ticket.view', 'support.ticket.resolve'] as string[],
  });

  const assignableRoles = useMemo(() => {
    return roles.filter((r) => {
      const lvl = Number(r.hierarchy_level || 3);
      if (lvl === 1) return false;
      if (lvl === 2 && !callerAuthority.isRootAdmin) return false;
      return Number(r.is_active ?? 1) === 1;
    });
  }, [roles, callerAuthority.isRootAdmin]);

  const filteredStaff = useMemo(() => {
    const q = search.trim().toLowerCase();
    return staff.filter((s) => {
      if (!q) return true;
      return (
        String(s.full_name || '').toLowerCase().includes(q) ||
        String(s.email || '').toLowerCase().includes(q) ||
        String(s.role_name || s.platform_role || '').toLowerCase().includes(q) ||
        String(s.department || '').toLowerCase().includes(q)
      );
    });
  }, [staff, search]);

  const handleRecruitSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await fetch('/api/root-control/staff', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: recruitMode,
          email: recruitForm.email.trim(),
          fullName: recruitForm.fullName.trim(),
          phone: recruitForm.phone.trim(),
          password: recruitMode === 'direct' ? recruitForm.password : undefined,
          roleSlugOrId: recruitForm.roleSlugOrId,
          department: recruitForm.department.trim(),
          jobTitle: recruitForm.jobTitle.trim(),
          managingSuperAdminId: recruitForm.managingSuperAdminId || undefined,
          supervisorUserId: recruitForm.supervisorUserId || undefined,
          requirePasswordChange: recruitForm.requirePasswordChange,
          ttlHours: Number(recruitForm.ttlHours || 48),
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        onNotify(json.error || 'Could not create or invite employee.', true);
        return;
      }
      onNotify(
        recruitMode === 'invite'
          ? `Invitation dispatched to ${recruitForm.email}.`
          : `Platform staff account created for ${recruitForm.email}. Mandatory password change & TOTP enrollment enforced on first login.`
      );
      setRecruitForm((f) => ({ ...f, email: '', fullName: '', phone: '', password: '' }));
      await onRefresh();
      setSubTab(recruitMode === 'invite' ? 'invitations' : 'directory');
    } finally {
      setBusy(false);
    }
  };

  const handleStaffPatch = async (userId: string, payload: Record<string, unknown>, successMsg: string) => {
    setBusy(true);
    try {
      const res = await fetch(`/api/root-control/staff/${encodeURIComponent(userId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (!res.ok) {
        onNotify(json.error || 'Action failed.', true);
        return;
      }
      onNotify(successMsg);
      setEditingUserId(null);
      await onRefresh();
    } finally {
      setBusy(false);
    }
  };

  const handleInviteAction = async (invitationId: string, action: 'resend' | 'revoke') => {
    setBusy(true);
    try {
      const res = await fetch('/api/root-control/invitations', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action,
          invitationId,
          ...(action === 'revoke' ? { reason: 'Revoked via Governance Portal' } : { ttlHours: 48 }),
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        onNotify(json.error || 'Invitation action failed.', true);
        return;
      }
      onNotify(action === 'resend' ? 'Invitation refreshed & re-sent.' : 'Invitation revoked.');
      await onRefresh();
    } finally {
      setBusy(false);
    }
  };

  const handleTransferSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!transferUserId) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/root-control/staff/${encodeURIComponent(transferUserId)}/transfer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          toSuperAdminId: transferForm.toSuperAdminId || null,
          reason: transferForm.reason,
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        onNotify(json.error || 'Team transfer failed.', true);
        return;
      }
      onNotify('Employee transferred to new Super Admin team & active sessions rotated.');
      setTransferUserId(null);
      setTransferForm({ toSuperAdminId: '', reason: '' });
      await onRefresh();
    } finally {
      setBusy(false);
    }
  };

  const handleCreateCustomRole = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await fetch('/api/root-control/roles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          slug: roleForm.slug,
          name: roleForm.name,
          description: roleForm.description,
          hierarchyLevel: 3,
          permissions: roleForm.permissions,
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        onNotify(json.error || 'Role creation failed.', true);
        return;
      }
      onNotify(`Custom specialist role "${roleForm.name}" created.`);
      setRoleForm({
        slug: '',
        name: '',
        description: '',
        permissions: ['business.view', 'support.ticket.view', 'support.ticket.resolve'],
      });
      await onRefresh();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-3">
        <div className="flex flex-wrap gap-1.5">
          {[
            { id: 'directory', label: `Staff Directory (${staff.length})`, icon: <Users className="w-3.5 h-3.5" /> },
            ...(canCreateOrManageStaff || canInviteStaff
              ? [{ id: 'recruit', label: 'Create / Invite Employee', icon: <UserPlus className="w-3.5 h-3.5" /> }]
              : []),
            ...(canInviteStaff
              ? [{ id: 'invitations', label: `Invitations (${invitations.length})`, icon: <Mail className="w-3.5 h-3.5" /> }]
              : []),
            ...(canManageRoles
              ? [{ id: 'roles', label: `Roles & Permissions (${roles.length})`, icon: <Shield className="w-3.5 h-3.5" /> }]
              : []),
            ...(canTransfer
              ? [{ id: 'transfers', label: `Team Transfers (${transfers.length})`, icon: <ArrowRightLeft className="w-3.5 h-3.5" /> }]
              : []),
          ].map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setSubTab(t.id as typeof subTab)}
              className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 font-semibold border transition ${
                subTab === t.id
                  ? 'bg-sky-500/20 border-sky-400/50 text-sky-200'
                  : 'border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              {t.icon}
              {t.label}
            </button>
          ))}
        </div>
      </div>

      {subTab === 'directory' && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search GNV employees by name, email, role, or department..."
              className="w-full sm:w-80 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
          </div>

          <div className="space-y-2.5">
            {filteredStaff.map((s) => {
              const uid = String(s.user_id);
              const lvl = Number(s.hierarchy_level || 3);
              const isSelf = uid === callerAuthority.userId;
              const isSuspended = String(s.account_status) !== 'active';
              const totpOn = Number(s.totp_enabled ?? 0) === 1;
              const canEditThis =
                canCreateOrManageStaff &&
                !isSelf &&
                (callerAuthority.isRootAdmin || lvl > callerAuthority.hierarchyLevel);

              return (
                <div
                  key={uid}
                  className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-bold">{String(s.full_name)}</span>
                        <span
                          className={`rounded-full px-2 py-0.5 text-[10px] font-bold uppercase ${
                            lvl === 1
                              ? 'bg-purple-500/20 text-purple-300 border border-purple-400/30'
                              : lvl === 2
                              ? 'bg-sky-500/20 text-sky-300 border border-sky-400/30'
                              : 'bg-emerald-500/20 text-emerald-300 border border-emerald-400/30'
                          }`}
                        >
                          L{lvl}: {String(s.role_name || s.role_slug)}
                        </span>
                        <span
                          className={`rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase ${
                            isSuspended
                              ? 'bg-rose-500/20 text-rose-300'
                              : 'bg-emerald-500/15 text-emerald-300'
                          }`}
                        >
                          {String(s.account_status || 'active')}
                        </span>
                        <span
                          className={`rounded-full px-2 py-0.5 text-[10px] font-semibold inline-flex items-center gap-1 ${
                            totpOn ? 'bg-sky-500/15 text-sky-300' : 'bg-amber-500/15 text-amber-300'
                          }`}
                        >
                          {totpOn ? <ShieldCheck className="w-3 h-3" /> : <ShieldAlert className="w-3 h-3" />}
                          {totpOn ? 'MFA Enrolled' : 'MFA Pending'}
                        </span>
                      </div>
                      <div className="text-[11px] text-[var(--text-secondary)]">
                        {String(s.email)} • Dept: <strong>{String(s.department || 'General')}</strong> • Title:{' '}
                        <strong>{String(s.job_title || s.role_name)}</strong>
                        {s.managing_super_admin_name ? ` • Super Admin Team: ${String(s.managing_super_admin_name)}` : ''}
                      </div>
                      {s.last_login_at ? (
                        <div className="text-[10px] text-[var(--text-secondary)]">
                          Last MFA login: {new Date(String(s.last_login_at)).toLocaleString()}
                        </div>
                      ) : null}
                    </div>

                    <div className="flex flex-wrap gap-1.5">
                      {canEditThis && (
                        <>
                          <button
                            type="button"
                            onClick={() => {
                              let ov: { grants?: string[]; revokes?: string[] } = {};
                              try {
                                ov = JSON.parse(String(s.custom_permissions_json || '{}'));
                              } catch {
                                ov = {};
                              }
                              setEditingUserId(editingUserId === uid ? null : uid);
                              setEditForm({
                                roleSlugOrId: String(s.role_slug || ''),
                                department: String(s.department || ''),
                                jobTitle: String(s.job_title || ''),
                                supervisorUserId: String(s.supervisor_user_id || ''),
                                grants: Array.isArray(ov.grants) ? ov.grants : [],
                                revokes: Array.isArray(ov.revokes) ? ov.revokes : [],
                              });
                            }}
                            className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 hover:border-sky-400 font-semibold"
                          >
                            Edit Role &amp; Access
                          </button>

                          {isSuspended ? (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() =>
                                handleStaffPatch(
                                  uid,
                                  { action: 'update_status', status: 'active', reason: 'Reactivated by admin' },
                                  `${String(s.full_name)} reactivated.`
                                )
                              }
                              className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 text-emerald-300 px-2.5 py-1 font-semibold"
                            >
                              Activate
                            </button>
                          ) : (
                            <>
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() =>
                                  handleStaffPatch(
                                    uid,
                                    { action: 'update_status', status: 'suspended', reason: 'Suspended via Governance Portal' },
                                    `${String(s.full_name)} suspended and sessions revoked.`
                                  )
                                }
                                className="rounded-lg border border-amber-500/40 text-amber-300 px-2.5 py-1 font-semibold hover:bg-amber-500/10"
                              >
                                Suspend
                              </button>
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() =>
                                  handleStaffPatch(
                                    uid,
                                    { action: 'update_status', status: 'deactivated', reason: 'Deactivated by admin' },
                                    `${String(s.full_name)} deactivated and sessions revoked.`
                                  )
                                }
                                className="rounded-lg border border-rose-500/40 text-rose-300 px-2.5 py-1 font-semibold hover:bg-rose-500/10"
                              >
                                <Ban className="w-3 h-3 inline mr-1" /> Deactivate
                              </button>
                            </>
                          )}
                        </>
                      )}

                      {canRevokeSessions && !isSelf && (callerAuthority.isRootAdmin || lvl > 1) && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            handleStaffPatch(
                              uid,
                              { action: 'revoke_sessions', reason: 'Forced session revocation by governance admin' },
                              `All sessions revoked for ${String(s.full_name)}.`
                            )
                          }
                          className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-rose-300 hover:border-rose-400"
                        >
                          Revoke Sessions
                        </button>
                      )}

                      {canTransfer && lvl === 3 && (
                        <button
                          type="button"
                          onClick={() => {
                            setTransferUserId(transferUserId === uid ? null : uid);
                            setTransferForm({
                              toSuperAdminId: String(s.managing_super_admin_id || ''),
                              reason: '',
                            });
                          }}
                          className="rounded-lg border border-purple-500/40 text-purple-300 px-2.5 py-1 hover:bg-purple-500/10"
                        >
                          <ArrowRightLeft className="w-3 h-3 inline mr-1" /> Transfer Team
                        </button>
                      )}

                      {callerAuthority.isRootAdmin && !isSelf && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            handleStaffPatch(
                              uid,
                              { action: 'reset_mfa', reason: 'Root Admin MFA reset requested' },
                              `MFA reset for ${String(s.full_name)}; re-enrollment required on next login.`
                            )
                          }
                          className="rounded-lg border border-amber-500/40 text-amber-200 px-2.5 py-1 hover:bg-amber-500/10"
                        >
                          <KeyRound className="w-3 h-3 inline mr-1" /> Reset MFA
                        </button>
                      )}
                    </div>
                  </div>

                  {editingUserId === uid && (
                    <div className="rounded-xl border border-sky-500/30 bg-[var(--bg-app)] p-3.5 space-y-3">
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                        <div>
                          <label className="text-[11px] text-[var(--text-secondary)]">Role</label>
                          <select
                            value={editForm.roleSlugOrId}
                            onChange={(e) => setEditForm((f) => ({ ...f, roleSlugOrId: e.target.value }))}
                            className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 mt-1"
                          >
                            {assignableRoles.map((r) => (
                              <option key={String(r.id)} value={String(r.slug)}>
                                L{String(r.hierarchy_level)} — {String(r.name)}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div>
                          <label className="text-[11px] text-[var(--text-secondary)]">Department</label>
                          <input
                            type="text"
                            value={editForm.department}
                            onChange={(e) => setEditForm((f) => ({ ...f, department: e.target.value }))}
                            className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 mt-1"
                          />
                        </div>
                        <div>
                          <label className="text-[11px] text-[var(--text-secondary)]">Job Title</label>
                          <input
                            type="text"
                            value={editForm.jobTitle}
                            onChange={(e) => setEditForm((f) => ({ ...f, jobTitle: e.target.value }))}
                            className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 mt-1"
                          />
                        </div>
                      </div>

                      <div className="space-y-1.5">
                        <div className="text-[11px] font-semibold text-[var(--text-secondary)]">
                          Granular Permission Grants (Root-exclusive locked unless Root)
                        </div>
                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 max-h-40 overflow-y-auto p-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
                          {ALL_PLATFORM_PERMISSIONS.filter(
                            (perm) => callerAuthority.isRootAdmin || (!ROOT_EXCLUSIVE_PERMISSIONS.has(perm) && perms.has(perm))
                          ).map((perm) => {
                            const checked = editForm.grants.includes(perm);
                            return (
                              <label key={perm} className="flex items-center gap-1.5 text-[10px] cursor-pointer">
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={(e) =>
                                    setEditForm((f) => ({
                                      ...f,
                                      grants: e.target.checked
                                        ? [...f.grants, perm]
                                        : f.grants.filter((x) => x !== perm),
                                    }))
                                  }
                                />
                                <span className="font-mono">{perm}</span>
                              </label>
                            );
                          })}
                        </div>
                      </div>

                      <div className="flex gap-2">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            handleStaffPatch(
                              uid,
                              {
                                action: 'update_authority',
                                roleSlugOrId: editForm.roleSlugOrId,
                                department: editForm.department,
                                jobTitle: editForm.jobTitle,
                                permissionOverrides: {
                                  grants: editForm.grants,
                                  revokes: editForm.revokes,
                                },
                              },
                              `Updated authority for ${String(s.full_name)}.`
                            )
                          }
                          className="rounded-lg bg-sky-600 hover:bg-sky-500 text-white px-3 py-1.5 font-semibold"
                        >
                          Save Authority &amp; Rotate Sessions
                        </button>
                        <button
                          type="button"
                          onClick={() => setEditingUserId(null)}
                          className="rounded-lg border border-[var(--border-subtle)] px-3 py-1.5"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}

                  {transferUserId === uid && (
                    <form onSubmit={handleTransferSubmit} className="rounded-xl border border-purple-500/30 bg-[var(--bg-app)] p-3.5 space-y-2.5">
                      <div className="font-semibold text-purple-200">Transfer Specialist Between Super Admin Teams</div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                        <select
                          value={transferForm.toSuperAdminId}
                          onChange={(e) => setTransferForm((f) => ({ ...f, toSuperAdminId: e.target.value }))}
                          className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5"
                        >
                          <option value="">Direct Root Pool (Unassigned Team)</option>
                          {superAdmins.map((sa) => (
                            <option key={String(sa.user_id)} value={String(sa.user_id)}>
                              {String(sa.full_name)} ({String(sa.email)})
                            </option>
                          ))}
                        </select>
                        <input
                          type="text"
                          required
                          value={transferForm.reason}
                          onChange={(e) => setTransferForm((f) => ({ ...f, reason: e.target.value }))}
                          placeholder="Reason for team transfer"
                          className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5"
                        />
                      </div>
                      <div className="flex gap-2">
                        <button type="submit" disabled={busy} className="rounded-lg bg-purple-600 text-white px-3 py-1.5 font-semibold">
                          Confirm Team Transfer
                        </button>
                        <button type="button" onClick={() => setTransferUserId(null)} className="rounded-lg border border-[var(--border-subtle)] px-3 py-1.5">
                          Cancel
                        </button>
                      </div>
                    </form>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {subTab === 'recruit' && (
        <form onSubmit={handleRecruitSubmit} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-bold">Onboard GNV Internal Employee</h3>
            <div className="flex gap-2">
              {canInviteStaff && (
                <button
                  type="button"
                  onClick={() => setRecruitMode('invite')}
                  className={`rounded-xl px-3 py-1.5 font-semibold border ${
                    recruitMode === 'invite' ? 'bg-sky-500/20 border-sky-400 text-sky-200' : 'border-[var(--border-subtle)]'
                  }`}
                >
                  Send Email Invitation
                </button>
              )}
              {canCreateOrManageStaff && (
                <button
                  type="button"
                  onClick={() => setRecruitMode('direct')}
                  className={`rounded-xl px-3 py-1.5 font-semibold border ${
                    recruitMode === 'direct' ? 'bg-emerald-500/20 border-emerald-400 text-emerald-200' : 'border-[var(--border-subtle)]'
                  }`}
                >
                  Direct Account Creation
                </button>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            <div>
              <label className="text-[11px] text-[var(--text-secondary)]">Full Name</label>
              <input
                type="text"
                required
                value={recruitForm.fullName}
                onChange={(e) => setRecruitForm((f) => ({ ...f, fullName: e.target.value }))}
                placeholder="e.g. Chidi Okonkwo"
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 mt-1"
              />
            </div>
            <div>
              <label className="text-[11px] text-[var(--text-secondary)]">Work Email</label>
              <input
                type="email"
                required
                value={recruitForm.email}
                onChange={(e) => setRecruitForm((f) => ({ ...f, email: e.target.value }))}
                placeholder="staff@hospitalityos.ng"
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 mt-1"
              />
            </div>
            <div>
              <label className="text-[11px] text-[var(--text-secondary)]">Phone</label>
              <input
                type="text"
                value={recruitForm.phone}
                onChange={(e) => setRecruitForm((f) => ({ ...f, phone: e.target.value }))}
                placeholder="+234..."
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 mt-1"
              />
            </div>
            <div>
              <label className="text-[11px] text-[var(--text-secondary)]">Assigned Platform Role</label>
              <select
                value={recruitForm.roleSlugOrId}
                onChange={(e) => {
                  const sel = assignableRoles.find((r) => String(r.slug) === e.target.value);
                  setRecruitForm((f) => ({
                    ...f,
                    roleSlugOrId: e.target.value,
                    jobTitle: sel ? String(sel.name) : f.jobTitle,
                  }));
                }}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 mt-1"
              >
                {assignableRoles.map((r) => (
                  <option key={String(r.id)} value={String(r.slug)}>
                    Level {String(r.hierarchy_level)} — {String(r.name)}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="text-[11px] text-[var(--text-secondary)]">Department</label>
              <input
                type="text"
                value={recruitForm.department}
                onChange={(e) => setRecruitForm((f) => ({ ...f, department: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 mt-1"
              />
            </div>
            <div>
              <label className="text-[11px] text-[var(--text-secondary)]">Job Title</label>
              <input
                type="text"
                value={recruitForm.jobTitle}
                onChange={(e) => setRecruitForm((f) => ({ ...f, jobTitle: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 mt-1"
              />
            </div>

            {callerAuthority.isRootAdmin && recruitForm.roleSlugOrId !== 'super_admin' && (
              <div>
                <label className="text-[11px] text-[var(--text-secondary)]">Super Admin Team Assignment</label>
                <select
                  value={recruitForm.managingSuperAdminId}
                  onChange={(e) => setRecruitForm((f) => ({ ...f, managingSuperAdminId: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 mt-1"
                >
                  <option value="">Direct Root Oversight</option>
                  {superAdmins.map((sa) => (
                    <option key={String(sa.user_id)} value={String(sa.user_id)}>
                      {String(sa.full_name)} ({String(sa.email)})
                    </option>
                  ))}
                </select>
              </div>
            )}

            {recruitMode === 'direct' ? (
              <div>
                <label className="text-[11px] text-[var(--text-secondary)]">Temporary Password (12+ mixed chars)</label>
                <input
                  type="password"
                  required
                  value={recruitForm.password}
                  onChange={(e) => setRecruitForm((f) => ({ ...f, password: e.target.value }))}
                  placeholder="StrongTemp#Pass2027!"
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 mt-1"
                />
              </div>
            ) : (
              <div>
                <label className="text-[11px] text-[var(--text-secondary)]">Invitation Expiry Window</label>
                <select
                  value={recruitForm.ttlHours}
                  onChange={(e) => setRecruitForm((f) => ({ ...f, ttlHours: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 mt-1"
                >
                  <option value="24">24 hours</option>
                  <option value="48">48 hours (Recommended)</option>
                  <option value="72">72 hours</option>
                  <option value="168">7 days</option>
                </select>
              </div>
            )}
          </div>

          <button
            type="submit"
            disabled={busy}
            className="rounded-xl bg-sky-600 hover:bg-sky-500 text-white px-4 py-2 font-semibold inline-flex items-center gap-1.5 disabled:opacity-50"
          >
            <Plus className="w-4 h-4" />
            {busy ? 'Processing...' : recruitMode === 'invite' ? 'Send Invitation Email' : 'Create Platform Account'}
          </button>
        </form>
      )}

      {subTab === 'invitations' && (
        <div className="space-y-2.5">
          {invitations.length === 0 ? (
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 text-center text-[var(--text-secondary)]">
              No invitations issued yet.
            </div>
          ) : (
            invitations.map((inv) => {
              const st = String(inv.status);
              return (
                <div
                  key={String(inv.id)}
                  className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 flex flex-wrap items-center justify-between gap-3"
                >
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-2">
                      <span className="font-bold">{String(inv.full_name)}</span>
                      <span className="font-mono text-sky-400">{String(inv.email)}</span>
                      <span
                        className={`rounded-full px-2 py-0.5 text-[10px] font-bold uppercase ${
                          st === 'accepted'
                            ? 'bg-emerald-500/20 text-emerald-300'
                            : st === 'pending'
                            ? 'bg-sky-500/20 text-sky-300'
                            : 'bg-rose-500/20 text-rose-300'
                        }`}
                      >
                        {st}
                      </span>
                    </div>
                    <div className="text-[11px] text-[var(--text-secondary)]">
                      Role: {String(inv.role_name)} • Dept: {String(inv.department)} • Invited by:{' '}
                      {String(inv.invited_by_name)} • Expires: {new Date(String(inv.expires_at)).toLocaleString()}
                    </div>
                  </div>
                  {(st === 'pending' || st === 'expired') && canInviteStaff && (
                    <div className="flex gap-2">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => handleInviteAction(String(inv.id), 'resend')}
                        className="rounded-lg border border-sky-500/40 text-sky-300 px-2.5 py-1 hover:bg-sky-500/10 inline-flex items-center gap-1"
                      >
                        <RefreshCw className="w-3 h-3" /> Resend
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => handleInviteAction(String(inv.id), 'revoke')}
                        className="rounded-lg border border-rose-500/40 text-rose-300 px-2.5 py-1 hover:bg-rose-500/10"
                      >
                        Revoke
                      </button>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}

      {subTab === 'roles' && (
        <div className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {roles.map((r) => {
              let rolePerms: string[] = [];
              try {
                rolePerms = JSON.parse(String(r.permissions_json || '[]'));
              } catch {
                rolePerms = [];
              }
              return (
                <div key={String(r.id)} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2">
                  <div className="flex items-center justify-between">
                    <div>
                      <span className="font-bold text-sm">{String(r.name)}</span>{' '}
                      <span className="font-mono text-[10px] text-sky-400">({String(r.slug)})</span>
                    </div>
                    <span className="rounded-full bg-white/5 px-2 py-0.5 text-[10px] font-semibold">
                      Level {String(r.hierarchy_level)} • {Number(r.is_system) === 1 ? 'System' : 'Custom'}
                    </span>
                  </div>
                  <p className="text-[11px] text-[var(--text-secondary)]">{String(r.description || '')}</p>
                  <div className="flex flex-wrap gap-1 pt-1">
                    {rolePerms.map((p) => (
                      <span key={p} className="rounded bg-[var(--bg-app)] border border-[var(--border-subtle)] px-1.5 py-0.5 font-mono text-[10px]">
                        {p}
                      </span>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>

          <form onSubmit={handleCreateCustomRole} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3">
            <h4 className="font-bold text-sm">Create Custom Level 3 Specialist Role</h4>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <input
                type="text"
                required
                value={roleForm.name}
                onChange={(e) => setRoleForm((f) => ({ ...f, name: e.target.value }))}
                placeholder="Role Name (e.g. Compliance Analyst)"
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
              <input
                type="text"
                required
                value={roleForm.slug}
                onChange={(e) => setRoleForm((f) => ({ ...f, slug: e.target.value }))}
                placeholder="role_slug (lowercase)"
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 font-mono"
              />
              <input
                type="text"
                value={roleForm.description}
                onChange={(e) => setRoleForm((f) => ({ ...f, description: e.target.value }))}
                placeholder="Short role description"
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 max-h-40 overflow-y-auto p-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)]">
              {ALL_PLATFORM_PERMISSIONS.filter((p) => !ROOT_EXCLUSIVE_PERMISSIONS.has(p)).map((perm) => (
                <label key={perm} className="flex items-center gap-1.5 text-[10px] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={roleForm.permissions.includes(perm)}
                    onChange={(e) =>
                      setRoleForm((f) => ({
                        ...f,
                        permissions: e.target.checked
                          ? [...f.permissions, perm]
                          : f.permissions.filter((x) => x !== perm),
                      }))
                    }
                  />
                  <span className="font-mono">{perm}</span>
                </label>
              ))}
            </div>
            <button type="submit" disabled={busy} className="rounded-xl bg-sky-600 text-white px-4 py-2 font-semibold inline-flex items-center gap-1.5">
              <CheckCircle2 className="w-4 h-4" /> Create Level 3 Role
            </button>
          </form>
        </div>
      )}

      {subTab === 'transfers' && (
        <div className="space-y-2">
          {transfers.length === 0 ? (
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 text-center text-[var(--text-secondary)]">
              No team transfers recorded yet.
            </div>
          ) : (
            transfers.map((t) => (
              <div key={String(t.id)} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 flex flex-wrap justify-between gap-2">
                <div>
                  <span className="font-bold">{String(t.staff_name)}</span>{' '}
                  <span className="text-[var(--text-secondary)]">
                    ({String(t.from_super_admin_name || 'Root Pool')} → {String(t.to_super_admin_name || 'Root Pool')})
                  </span>
                  <div className="text-[11px] text-[var(--text-secondary)]">Reason: {String(t.reason)}</div>
                </div>
                <div className="text-[11px] text-[var(--text-secondary)] text-right">
                  By {String(t.transferred_by_name)}
                  <br />
                  {new Date(String(t.created_at)).toLocaleString()}
                </div>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}
