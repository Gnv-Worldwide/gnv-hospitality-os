'use client';

import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  Bell,
  CheckCircle2,
  Clock,
  Download,
  FileWarning,
  Laptop,
  LifeBuoy,
  Lock,
  MessageSquarePlus,
  Paperclip,
  Send,
  Settings,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import { DeviceSessionsPanel } from '@/components/ui/DeviceSessionsPanel';
import Link from 'next/link';

export function PlatformTicketWorkspace({
  callerAuthority,
  tickets,
  staff,
  teamWorkloads = [],
  onRefresh,
  onNotify,
}: {
  callerAuthority: { hierarchyLevel: number; permissions: string[]; isRootAdmin: boolean; isSuperAdmin: boolean };
  tickets: Array<Record<string, unknown>>;
  staff: Array<Record<string, unknown>>;
  teamWorkloads?: Array<{
    userId: string;
    fullName: string;
    roleSlug: string;
    openCount: number;
    escalatedCount: number;
    breachedCount: number;
  }>;
  onRefresh: () => Promise<void>;
  onNotify: (msg: string, isErr?: boolean) => void;
}) {
  const perms = useMemo(() => new Set(callerAuthority.permissions), [callerAuthority.permissions]);
  const canAssign = callerAuthority.isRootAdmin || perms.has('support.ticket.assign');
  const canResolve = callerAuthority.isRootAdmin || perms.has('support.ticket.resolve');
  const canEscalate = callerAuthority.isRootAdmin || perms.has('support.ticket.escalate');

  const [selectedId, setSelectedId] = useState<string | null>(tickets[0] ? String(tickets[0].id) : null);
  const [statusFilter, setStatusFilter] = useState('all');
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [severityFilter, setSeverityFilter] = useState('all');
  const [searchTerm, setSearchTerm] = useState('');

  const [replyText, setReplyText] = useState('');
  const [awaitingBusiness, setAwaitingBusiness] = useState(false);
  const [internalNote, setInternalNote] = useState('');
  const [assignUserId, setAssignUserId] = useState('');
  const [crossTeamSaId, setCrossTeamSaId] = useState('');
  const [crossTeamReason, setCrossTeamReason] = useState('');
  const [escReason, setEscReason] = useState('');
  const [escToTier, setEscToTier] = useState<'super_admin' | 'root_admin'>(
    callerAuthority.isSuperAdmin ? 'root_admin' : 'super_admin'
  );
  const [reopenReason, setReopenReason] = useState('');
  const [emergencyReason, setEmergencyReason] = useState('');
  const [emergencyClass, setEmergencyClass] = useState('security_incident');
  const [emergencyRestrict, setEmergencyRestrict] = useState('');
  const [attachFile, setAttachFile] = useState<File | null>(null);
  const [attachVisibility, setAttachVisibility] = useState<'ticket_parties' | 'internal_only'>('ticket_parties');
  const [busy, setBusy] = useState(false);

  const filteredTickets = useMemo(() => {
    return tickets.filter((t) => {
      if (statusFilter === 'sla_breached' && !t.isSlaBreached) return false;
      if (statusFilter !== 'all' && statusFilter !== 'sla_breached' && String(t.status) !== statusFilter) return false;
      if (categoryFilter !== 'all' && String(t.category) !== categoryFilter) return false;
      if (severityFilter !== 'all' && String(t.severity || 'medium') !== severityFilter) return false;
      if (searchTerm.trim()) {
        const q = searchTerm.toLowerCase();
        const hay = `${t.ticket_ref} ${t.subject} ${t.business_name || ''} ${t.reporter_name || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [tickets, statusFilter, categoryFilter, severityFilter, searchTerm]);

  const activeTicket =
    filteredTickets.find((t) => String(t.id) === selectedId) ||
    filteredTickets[0] ||
    tickets.find((t) => String(t.id) === selectedId) ||
    null;

  const superAdmins = useMemo(
    () => staff.filter((s) => Number(s.hierarchy_level) === 2 && String(s.account_status) === 'active'),
    [staff]
  );

  const submitTicketAction = async (payload: Record<string, unknown>, okMsg: string) => {
    setBusy(true);
    try {
      const res = await fetch('/api/root-control/tickets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (!res.ok) {
        onNotify(json.error || 'Ticket action failed.', true);
        return;
      }
      onNotify(okMsg);
      setReplyText('');
      setInternalNote('');
      setEscReason('');
      setReopenReason('');
      setCrossTeamReason('');
      setEmergencyReason('');
      await onRefresh();
    } finally {
      setBusy(false);
    }
  };

  const uploadAttachment = async () => {
    if (!activeTicket || !attachFile) return;
    if (attachFile.size > 4 * 1024 * 1024) {
      onNotify('Support attachment exceeds the 4 MB maximum limit.', true);
      return;
    }
    setBusy(true);
    try {
      const fd = new FormData();
      fd.set('ticketId', String(activeTicket.id));
      fd.set('visibility', attachVisibility);
      fd.set('file', attachFile);
      const res = await fetch('/api/support/attachments', { method: 'POST', body: fd });
      const json = await res.json();
      if (!res.ok) {
        onNotify(json.error || 'Attachment upload failed.', true);
        return;
      }
      setAttachFile(null);
      onNotify('Private support attachment encrypted and recorded.');
      await onRefresh();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4 text-xs">
      {teamWorkloads.length > 0 && (callerAuthority.isRootAdmin || callerAuthority.isSuperAdmin) && (
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
          <div className="font-bold text-xs mb-2 text-[var(--text-secondary)]">Team Workload &amp; SLA Overview</div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {teamWorkloads.map((w) => (
              <div key={w.userId} className="rounded-xl bg-[var(--bg-app)] p-2.5 border border-[var(--border-subtle)]">
                <div className="font-semibold truncate">{w.fullName}</div>
                <div className="text-[10px] text-[var(--text-secondary)] uppercase">{w.roleSlug.replace(/_/g, ' ')}</div>
                <div className="mt-1 flex gap-2 text-[11px]">
                  <span>Open: <strong>{w.openCount}</strong></span>
                  <span>Esc: <strong>{w.escalatedCount}</strong></span>
                  <span className={w.breachedCount > 0 ? 'text-rose-400 font-bold' : ''}>
                    Breach: {w.breachedCount}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div className="lg:col-span-5 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2.5 max-h-[760px] overflow-y-auto">
          <div className="font-bold text-sm flex items-center gap-2">
            <LifeBuoy className="w-4 h-4 text-sky-400" /> Support Queue ({filteredTickets.length}/{tickets.length})
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            <input
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Search ref, subject, business..."
              className="col-span-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5"
            />
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-1"
            >
              <option value="all">All Statuses</option>
              <option value="open">Open</option>
              <option value="assigned">Assigned</option>
              <option value="in_progress">In Progress</option>
              <option value="waiting_business">Waiting for Business</option>
              <option value="escalated">Escalated</option>
              <option value="sla_breached">SLA Breached</option>
              <option value="resolved">Resolved</option>
              <option value="closed">Closed</option>
            </select>
            <select
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value)}
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-1"
            >
              <option value="all">All Categories</option>
              <option value="technical">Technical</option>
              <option value="billing">Billing</option>
              <option value="onboarding">Onboarding</option>
              <option value="verification">Verification</option>
              <option value="complaint">Complaint</option>
              <option value="fraud">Fraud</option>
              <option value="security">Security</option>
              <option value="general">General</option>
            </select>
            <select
              value={severityFilter}
              onChange={(e) => setSeverityFilter(e.target.value)}
              className="col-span-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-1"
            >
              <option value="all">All Severities</option>
              <option value="critical">Critical</option>
              <option value="high">High</option>
              <option value="medium">Medium</option>
              <option value="low">Low</option>
            </select>
          </div>
          {filteredTickets.length === 0 ? (
            <div className="py-8 text-center text-[var(--text-secondary)]">No matching support tickets in your authorized queue.</div>
          ) : (
            filteredTickets.map((t) => {
              const id = String(t.id);
              const selected = activeTicket && String(activeTicket.id) === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => setSelectedId(id)}
                  className={`w-full text-left rounded-xl border p-3 space-y-1 transition ${
                    selected
                      ? 'border-sky-400 bg-sky-500/10'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-app)]/50 hover:border-sky-400/40'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-sky-400 font-semibold">{String(t.ticket_ref)}</span>
                    <div className="flex gap-1 items-center">
                      {Boolean(t.is_emergency) && (
                        <span className="rounded-full bg-rose-600/30 text-rose-200 px-1.5 py-0.5 text-[9px] font-bold">
                          EMERGENCY
                        </span>
                      )}
                      {Boolean(t.isSlaBreached) && (
                        <span className="rounded-full bg-amber-600/30 text-amber-200 px-1.5 py-0.5 text-[9px] font-bold">
                          SLA BREACHED
                        </span>
                      )}
                      <span className="rounded-full bg-white/10 px-2 py-0.5 text-[10px] uppercase font-bold">
                        {String(t.status)}
                      </span>
                    </div>
                  </div>
                  <div className="font-semibold line-clamp-1">{String(t.subject)}</div>
                  <div className="text-[11px] text-[var(--text-secondary)]">
                    {String(t.business_name || t.reporter_name)} • {String(t.category)} • Sev: {String(t.severity || 'medium')} •{' '}
                    Assignee: {String(t.assigned_to_name || 'Unassigned')}
                  </div>
                </button>
              );
            })
          )}
        </div>

        <div className="lg:col-span-7 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4">
          {!activeTicket ? (
            <div className="py-12 text-center text-[var(--text-secondary)]">Select a support ticket to inspect details.</div>
          ) : (
            <>
              <div className="flex flex-wrap items-start justify-between gap-2 border-b border-[var(--border-subtle)] pb-3">
                <div>
                  <div className="font-mono text-sky-400 flex items-center gap-2">
                    <span>{String(activeTicket.ticket_ref)}</span>
                    {Boolean(activeTicket.bypass_subscription_restrictions) && (
                      <span className="rounded bg-purple-600/30 text-purple-200 px-1.5 py-0.5 text-[9px] font-bold">
                        SUBSCRIPTION BYPASS ACTIVE
                      </span>
                    )}
                  </div>
                  <h3 className="text-base font-bold">{String(activeTicket.subject)}</h3>
                  <div className="text-[11px] text-[var(--text-secondary)]">
                    Reporter: {String(activeTicket.reporter_name)} ({String(activeTicket.reporter_email)}) • Priority:{' '}
                    <strong className="uppercase">{String(activeTicket.priority || 'normal')}</strong> • Severity:{' '}
                    <strong className="uppercase">{String(activeTicket.severity || 'medium')}</strong> • Class:{' '}
                    <strong className="uppercase">{String(activeTicket.incident_classification || 'standard')}</strong>
                  </div>
                  {Boolean(activeTicket.sla_due_at) && (
                    <div className="text-[10px] text-[var(--text-secondary)] mt-1 flex items-center gap-1.5">
                      <Clock className="w-3 h-3 text-sky-400" />
                      SLA Resolution Due: {new Date(String(activeTicket.sla_due_at)).toLocaleString()}
                      {Boolean(activeTicket.isSlaBreached) && <span className="text-rose-400 font-bold">(BREACHED)</span>}
                    </div>
                  )}
                </div>
                {canResolve && (
                  <div className="flex flex-wrap gap-1.5">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        submitTicketAction(
                          { action: 'update_status', ticketId: activeTicket.id, status: 'in_progress' },
                          'Ticket marked in progress.'
                        )
                      }
                      className="rounded-lg border border-sky-500/40 text-sky-300 px-2.5 py-1 font-semibold"
                    >
                      In Progress
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        submitTicketAction(
                          { action: 'update_status', ticketId: activeTicket.id, status: 'waiting_business' },
                          'Ticket waiting for business.'
                        )
                      }
                      className="rounded-lg border border-amber-500/40 text-amber-300 px-2.5 py-1 font-semibold"
                    >
                      Wait Business
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        submitTicketAction(
                          { action: 'update_status', ticketId: activeTicket.id, status: 'resolved' },
                          'Ticket marked resolved.'
                        )
                      }
                      className="rounded-lg bg-emerald-600 text-white px-2.5 py-1 font-semibold"
                    >
                      Resolve
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        submitTicketAction(
                          { action: 'update_status', ticketId: activeTicket.id, status: 'closed' },
                          'Ticket closed and locked.'
                        )
                      }
                      className="rounded-lg border border-slate-500/40 text-slate-300 px-2.5 py-1 font-semibold"
                    >
                      Close
                    </button>
                  </div>
                )}
              </div>

              {canResolve && (
                <div className="flex flex-wrap items-center gap-2 rounded-xl bg-[var(--bg-app)] p-2.5">
                  <span className="text-[11px] font-semibold">Severity / Triage:</span>
                  {(['low', 'medium', 'high', 'critical'] as const).map((sev) => (
                    <button
                      key={sev}
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        submitTicketAction(
                          { action: 'update_triage', ticketId: activeTicket.id, severity: sev },
                          `Severity updated to ${sev}.`
                        )
                      }
                      className={`rounded-lg px-2 py-1 text-[10px] uppercase font-semibold border ${
                        String(activeTicket.severity || 'medium') === sev
                          ? 'border-sky-400 bg-sky-500/20 text-sky-200'
                          : 'border-[var(--border-subtle)] text-[var(--text-secondary)]'
                      }`}
                    >
                      {sev}
                    </button>
                  ))}
                  {(String(activeTicket.status) === 'resolved' || String(activeTicket.status) === 'closed') && (
                    <div className="flex flex-1 gap-1.5 min-w-[200px]">
                      <input
                        value={reopenReason}
                        onChange={(e) => setReopenReason(e.target.value)}
                        placeholder="Reason to reopen..."
                        className="flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1"
                      />
                      <button
                        type="button"
                        disabled={busy || reopenReason.trim().length < 5}
                        onClick={() =>
                          submitTicketAction(
                            { action: 'reopen', ticketId: activeTicket.id, reason: reopenReason },
                            'Ticket reopened.'
                          )
                        }
                        className="rounded-lg bg-amber-600 text-white px-2.5 py-1 font-semibold disabled:opacity-50"
                      >
                        Reopen
                      </button>
                    </div>
                  )}
                </div>
              )}

              {canAssign && staff.length > 0 && (
                <div className="flex flex-wrap items-center gap-2 rounded-xl bg-[var(--bg-app)] p-2.5">
                  <select
                    value={assignUserId}
                    onChange={(e) => setAssignUserId(e.target.value)}
                    className="flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5"
                  >
                    <option value="">Assign within team...</option>
                    {staff
                      .filter((s) => String(s.account_status) === 'active')
                      .map((s) => (
                        <option key={String(s.user_id)} value={String(s.user_id)}>
                          {String(s.full_name)} ({String(s.role_name || s.role_slug)})
                        </option>
                      ))}
                  </select>
                  <button
                    type="button"
                    disabled={busy || !assignUserId}
                    onClick={() =>
                      submitTicketAction(
                        { action: 'assign', ticketId: activeTicket.id, assigneeUserId: assignUserId },
                        'Ticket assigned successfully.'
                      )
                    }
                    className="rounded-lg bg-sky-600 text-white px-3 py-1.5 font-semibold disabled:opacity-50"
                  >
                    Assign
                  </button>
                </div>
              )}

              {callerAuthority.isRootAdmin && (
                <div className="rounded-xl border border-purple-500/35 bg-purple-500/10 p-3 space-y-2">
                  <div className="font-bold text-purple-200">Root Admin Cross-Team Reassignment</div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    <select
                      value={crossTeamSaId}
                      onChange={(e) => setCrossTeamSaId(e.target.value)}
                      className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-1.5"
                    >
                      <option value="">Select target Super Admin team...</option>
                      {superAdmins.map((sa) => (
                        <option key={String(sa.user_id)} value={String(sa.user_id)}>
                          {String(sa.full_name)} Team
                        </option>
                      ))}
                    </select>
                    <input
                      value={crossTeamReason}
                      onChange={(e) => setCrossTeamReason(e.target.value)}
                      placeholder="Mandatory reassignment reason..."
                      className="sm:col-span-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5"
                    />
                  </div>
                  <button
                    type="button"
                    disabled={busy || !crossTeamSaId || crossTeamReason.trim().length < 5}
                    onClick={() =>
                      submitTicketAction(
                        {
                          action: 'reassign_cross_team',
                          ticketId: activeTicket.id,
                          targetSuperAdminId: crossTeamSaId,
                          assigneeUserId: assignUserId || undefined,
                          reason: crossTeamReason,
                        },
                        'Case reassigned across team by Root Admin.'
                      )
                    }
                    className="rounded-lg bg-purple-600 text-white px-3 py-1.5 font-semibold disabled:opacity-50"
                  >
                    Transfer Case Across Team
                  </button>
                </div>
              )}

              {((activeTicket.attachments as Array<Record<string, unknown>>) || []).length > 0 && (
                <div className="flex flex-wrap gap-2">
                  {((activeTicket.attachments as Array<Record<string, unknown>>) || []).map((att) => (
                    <a
                      key={String(att.id)}
                      href={`/api/support/attachments/${String(att.id)}`}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1 text-[11px] hover:border-sky-400"
                    >
                      <Download className="w-3 h-3 text-sky-400" />
                      <span>{String(att.file_name)}</span>
                      {String(att.visibility) === 'internal_only' && (
                        <span className="text-[9px] text-amber-300 font-bold">(INTERNAL)</span>
                      )}
                    </a>
                  ))}
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2 rounded-xl bg-[var(--bg-app)] p-2.5">
                <Paperclip className="w-3.5 h-3.5 text-sky-400" />
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/webp,application/pdf"
                  onChange={(e) => setAttachFile(e.target.files?.[0] || null)}
                  className="text-[11px] flex-1"
                />
                <select
                  value={attachVisibility}
                  onChange={(e) => setAttachVisibility(e.target.value as 'ticket_parties' | 'internal_only')}
                  className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1"
                >
                  <option value="ticket_parties">Visible to Ticket Parties</option>
                  <option value="internal_only">Internal Evidence Only</option>
                </select>
                <button
                  type="button"
                  disabled={busy || !attachFile}
                  onClick={uploadAttachment}
                  className="rounded-lg border border-sky-500/40 text-sky-300 px-2.5 py-1 font-semibold disabled:opacity-50"
                >
                  Upload Evidence
                </button>
              </div>

              <div className="space-y-2 max-h-48 overflow-y-auto">
                <div className="font-semibold text-[var(--text-secondary)]">Conversation Thread</div>
                {((activeTicket.messages as Array<Record<string, unknown>>) || []).map((m) => (
                  <div key={String(m.id)} className="rounded-xl bg-[var(--bg-app)] p-2.5">
                    <div className="flex justify-between text-[10px] text-[var(--text-secondary)]">
                      <strong>
                        {String(m.sender_name)} ({String(m.sender_role)})
                      </strong>
                      <span>{new Date(String(m.created_at)).toLocaleString()}</span>
                    </div>
                    <div className="mt-1">{String(m.message)}</div>
                  </div>
                ))}
              </div>

              <div className="space-y-2">
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={replyText}
                    onChange={(e) => setReplyText(e.target.value)}
                    placeholder="Write a customer/business response..."
                    className="flex-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                  />
                  <button
                    type="button"
                    disabled={busy || !replyText.trim()}
                    onClick={() =>
                      submitTicketAction(
                        { action: 'reply', ticketId: activeTicket.id, message: replyText, awaitingBusiness },
                        'Public reply sent.'
                      )
                    }
                    className="rounded-xl bg-sky-600 text-white px-3 py-2 font-semibold inline-flex items-center gap-1 disabled:opacity-50"
                  >
                    <Send className="w-3.5 h-3.5" /> Reply
                  </button>
                </div>
                <label className="flex items-center gap-1.5 text-[11px] text-[var(--text-secondary)] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={awaitingBusiness}
                    onChange={(e) => setAwaitingBusiness(e.target.checked)}
                  />
                  <span>Mark status as Waiting for Business after sending reply</span>
                </label>
              </div>

              <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-3 space-y-2">
                <div className="font-bold text-amber-300 flex items-center gap-1.5">
                  <Lock className="w-3.5 h-3.5" /> Internal Platform Notes (Hidden from Businesses)
                </div>
                {((activeTicket.internalNotes as Array<Record<string, unknown>>) || []).map((n) => (
                  <div key={String(n.id)} className="rounded-lg bg-black/20 p-2 text-[11px]">
                    <span className="font-semibold text-amber-200">{String(n.author_name)}:</span> {String(n.note)}
                  </div>
                ))}
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={internalNote}
                    onChange={(e) => setInternalNote(e.target.value)}
                    placeholder="Add internal investigation note..."
                    className="flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5"
                  />
                  <button
                    type="button"
                    disabled={busy || !internalNote.trim()}
                    onClick={() =>
                      submitTicketAction(
                        { action: 'add_internal_note', ticketId: activeTicket.id, note: internalNote },
                        'Internal investigation note recorded.'
                      )
                    }
                    className="rounded-lg border border-amber-500/40 text-amber-200 px-3 py-1.5 font-semibold inline-flex items-center gap-1 disabled:opacity-50"
                  >
                    <MessageSquarePlus className="w-3.5 h-3.5" /> Add Note
                  </button>
                </div>
              </div>

              {callerAuthority.isRootAdmin && (
                <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-3 space-y-2">
                  <div className="font-bold text-rose-200 flex items-center gap-1.5">
                    <ShieldAlert className="w-4 h-4" /> Root Admin Emergency Case Intervention (Subscription-Independent)
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <select
                      value={emergencyClass}
                      onChange={(e) => setEmergencyClass(e.target.value)}
                      className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5"
                    >
                      <option value="security_incident">Security Incident</option>
                      <option value="fraud_suspected">Suspected Fraud</option>
                      <option value="platform_risk">Platform Risk</option>
                      <option value="emergency_override">Emergency Override</option>
                    </select>
                    <select
                      value={emergencyRestrict}
                      onChange={(e) => setEmergencyRestrict(e.target.value)}
                      className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5"
                    >
                      <option value="">No Account Restriction Change</option>
                      <option value="under_review">Flag Business Under Review</option>
                      <option value="payouts_frozen">Freeze Business Payouts</option>
                      <option value="suspended">Suspend Business Immediately</option>
                    </select>
                  </div>
                  <input
                    type="text"
                    value={emergencyReason}
                    onChange={(e) => setEmergencyReason(e.target.value)}
                    placeholder="Mandatory Root override reason (min 10 characters)..."
                    className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5"
                  />
                  <button
                    type="button"
                    disabled={busy || emergencyReason.trim().length < 10}
                    onClick={() =>
                      submitTicketAction(
                        {
                          action: 'emergency_intervene',
                          ticketId: activeTicket.id,
                          incidentClassification: emergencyClass,
                          severity: 'critical',
                          restrictBusinessState: emergencyRestrict || undefined,
                          riskLevel: 'critical',
                          reason: emergencyReason,
                        },
                        'Root Admin emergency intervention recorded.'
                      )
                    }
                    className="rounded-lg bg-rose-600 text-white px-3 py-1.5 font-semibold disabled:opacity-50"
                  >
                    Execute Emergency Override
                  </button>
                </div>
              )}

              {canEscalate && !callerAuthority.isRootAdmin && (
                <div className="rounded-xl border border-rose-500/30 bg-rose-500/5 p-3 space-y-2">
                  <div className="font-bold text-rose-300 flex items-center gap-1.5">
                    <ArrowUpRight className="w-3.5 h-3.5" /> Escalate Sensitive Case
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    <select
                      value={escToTier}
                      onChange={(e) => setEscToTier(e.target.value as 'super_admin' | 'root_admin')}
                      className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5"
                    >
                      {!callerAuthority.isSuperAdmin && <option value="super_admin">Escalate to Super Admin</option>}
                      <option value="root_admin">Escalate to Root Admin</option>
                    </select>
                    <input
                      type="text"
                      value={escReason}
                      onChange={(e) => setEscReason(e.target.value)}
                      placeholder="Urgent escalation justification..."
                      className="sm:col-span-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5"
                    />
                  </div>
                  <button
                    type="button"
                    disabled={busy || escReason.trim().length < 5}
                    onClick={() =>
                      submitTicketAction(
                        {
                          action: 'escalate',
                          ticketId: activeTicket.id,
                          toTier: escToTier,
                          reason: escReason,
                        },
                        `Case escalated to ${escToTier === 'root_admin' ? 'Root Admin' : 'Super Admin'}.`
                      )
                    }
                    className="rounded-lg bg-rose-600 text-white px-3 py-1.5 font-semibold disabled:opacity-50"
                  >
                    Submit Escalation
                  </button>
                </div>
              )}

              {((activeTicket.events as Array<Record<string, unknown>>) || []).length > 0 && (
                <details className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3 text-[11px]">
                  <summary className="cursor-pointer font-semibold">
                    Immutable Case Timeline ({((activeTicket.events as Array<Record<string, unknown>>) || []).length})
                  </summary>
                  <div className="mt-2 space-y-1 max-h-40 overflow-y-auto">
                    {((activeTicket.events as Array<Record<string, unknown>>) || []).map((ev) => (
                      <div key={String(ev.id)} className="text-[10px] text-[var(--text-secondary)]">
                        {new Date(String(ev.created_at)).toLocaleString()} • <strong>{String(ev.actor_name)}</strong> ({String(ev.event_type)}):{' '}
                        {String(ev.summary)}
                      </div>
                    ))}
                  </div>
                </details>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export function PlatformEscalationsAndGovernancePanel({
  callerAuthority,
  escalations,
  businesses,
  riskAssessments,
  complianceCases = [],
  supportAccessGrants = [],
  restrictions,
  deletionRequests,
  slaPolicies = [],
  staff = [],
  onRefresh,
  onNotify,
}: {
  callerAuthority: { hierarchyLevel: number; permissions: string[]; isRootAdmin: boolean; isSuperAdmin: boolean };
  escalations: Array<Record<string, unknown>>;
  businesses: Array<Record<string, unknown>>;
  riskAssessments: Array<Record<string, unknown>>;
  complianceCases?: Array<Record<string, unknown>>;
  supportAccessGrants?: Array<Record<string, unknown>>;
  restrictions: Array<Record<string, unknown>>;
  deletionRequests: Array<Record<string, unknown>>;
  slaPolicies?: Array<Record<string, unknown>>;
  staff?: Array<Record<string, unknown>>;
  onRefresh: () => Promise<void>;
  onNotify: (msg: string, isErr?: boolean) => void;
}) {
  const perms = useMemo(() => new Set(callerAuthority.permissions), [callerAuthority.permissions]);
  const [riskForm, setRiskForm] = useState({ businessId: '', riskLevel: 'elevated_risk', summary: '' });
  const [compForm, setCompForm] = useState({ businessId: '', flagCategory: 'kyc_verification', riskLevel: 'under_review', summary: '' });
  const [grantForm, setGrantForm] = useState({ businessId: '', ticketId: '', staffUserId: '', accessScope: 'read_diagnostics', reason: '' });
  const [restrictForm, setRestrictForm] = useState({ businessId: '', restrictionState: 'under_review', reason: '', restrictedModulesText: '', restrictedBranchIdsText: '' });
  const [delForm, setDelForm] = useState({ businessId: '', reason: '' });
  const [slaForm, setSlaForm] = useState({
    category: 'default',
    severity: 'high',
    firstResponseMinutes: 60,
    resolutionMinutes: 480,
    warningThresholdPct: 75,
  });
  const [busy, setBusy] = useState(false);

  const runGov = async (payload: Record<string, unknown>, okMsg: string) => {
    setBusy(true);
    try {
      const res = await fetch('/api/root-control/governance', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (!res.ok) {
        onNotify(json.error || 'Governance action failed.', true);
        return;
      }
      onNotify(okMsg);
      await onRefresh();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-5 text-xs">
      {/* Escalations Queue */}
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
        <h3 className="text-sm font-bold flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-amber-400" /> Escalated Cases ({escalations.length})
        </h3>
        {escalations.length === 0 ? (
          <div className="text-[var(--text-secondary)] py-4">No escalated cases pending.</div>
        ) : (
          <div className="space-y-2.5">
            {escalations.map((e) => {
              const canDecide =
                e.decision_status === 'pending' &&
                (callerAuthority.isRootAdmin || (callerAuthority.isSuperAdmin && e.to_tier !== 'root_admin'));
              return (
                <div key={String(e.id)} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3.5 space-y-2">
                  <div className="flex flex-wrap justify-between gap-2">
                    <div>
                      <span className="font-mono text-sky-400 font-bold">{String(e.ticket_ref)}</span> —{' '}
                      <span className="font-bold">{String(e.ticket_subject)}</span>
                    </div>
                    <span className="rounded-full bg-amber-500/20 text-amber-200 px-2 py-0.5 text-[10px] font-bold uppercase">
                      {String(e.from_tier)} → {String(e.to_tier)} • {String(e.decision_status)}
                    </span>
                  </div>
                  <div className="text-[11px] text-[var(--text-secondary)]">
                    Escalated by {String(e.escalated_by_name || 'Staff')} • Reason: {String(e.reason)}
                  </div>
                  {canDecide && (
                    <div className="flex flex-wrap gap-2 pt-1">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          runGov(
                            {
                              action: 'review_escalation',
                              escalationId: e.id,
                              decisionStatus: 'approved',
                              decisionNotes: 'Approved by senior authority',
                            },
                            'Escalation approved & ticket updated.'
                          )
                        }
                        className="rounded-lg bg-emerald-600 text-white px-2.5 py-1 font-semibold"
                      >
                        Approve Resolution
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          runGov(
                            {
                              action: 'review_escalation',
                              escalationId: e.id,
                              decisionStatus: 'returned',
                              decisionNotes: 'Returned for follow-up',
                            },
                            'Escalation returned to team.'
                          )
                        }
                        className="rounded-lg border border-sky-500/40 text-sky-300 px-2.5 py-1 font-semibold"
                      >
                        Return to Team
                      </button>
                      {callerAuthority.isRootAdmin && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            runGov(
                              {
                                action: 'review_escalation',
                                escalationId: e.id,
                                decisionStatus: 'overridden',
                                decisionNotes: 'Root Admin override applied',
                              },
                              'Root Admin override recorded.'
                            )
                          }
                          className="rounded-lg bg-purple-600 text-white px-2.5 py-1 font-semibold"
                        >
                          Root Override
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Risk & Restrictions */}
      {(callerAuthority.isRootAdmin || perms.has('fraud.flag') || perms.has('business.restrict')) && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              runGov({ action: 'log_risk_assessment', ...riskForm }, 'Business risk assessment saved.');
            }}
            className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3"
          >
            <h4 className="font-bold text-sm flex items-center gap-2">
              <FileWarning className="w-4 h-4 text-amber-400" /> Log Fraud / Risk Assessment
            </h4>
            <select
              required
              value={riskForm.businessId}
              onChange={(e) => setRiskForm((f) => ({ ...f, businessId: e.target.value }))}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            >
              <option value="">Select business...</option>
              {businesses.map((b) => (
                <option key={String(b.id)} value={String(b.id)}>
                  {String(b.name)} ({String(b.status)})
                </option>
              ))}
            </select>
            <select
              value={riskForm.riskLevel}
              onChange={(e) => setRiskForm((f) => ({ ...f, riskLevel: e.target.value }))}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            >
              <option value="normal">Normal</option>
              <option value="under_review">Under Review</option>
              <option value="elevated_risk">Elevated Risk</option>
              <option value="high_risk">High Risk (Notifies Root)</option>
              <option value="critical">Critical Fraud Alert (Notifies Root)</option>
            </select>
            <input
              type="text"
              required
              value={riskForm.summary}
              onChange={(e) => setRiskForm((f) => ({ ...f, summary: e.target.value }))}
              placeholder="Assessment summary..."
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
            <button type="submit" disabled={busy} className="rounded-xl bg-amber-600 text-white px-4 py-2 font-semibold">
              Record Risk Level
            </button>
            {riskAssessments.length > 0 && (
              <div className="pt-2 space-y-1.5 max-h-36 overflow-y-auto">
                {riskAssessments.map((r) => (
                  <div key={String(r.business_id)} className="rounded-lg bg-[var(--bg-app)] p-2 flex justify-between">
                    <span>
                      <strong>{String(r.business_name)}</strong>: {String(r.summary)}
                    </span>
                    <span className="uppercase font-bold text-amber-300">{String(r.risk_level)}</span>
                  </div>
                ))}
              </div>
            )}
          </form>

          {(callerAuthority.isRootAdmin || perms.has('business.restrict')) && (
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3">
              <h4 className="font-bold text-sm flex items-center gap-2">
                <ShieldAlert className="w-4 h-4 text-rose-400" /> Account &amp; Module Restrictions
              </h4>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <select
                  value={restrictForm.businessId}
                  onChange={(e) => setRestrictForm((f) => ({ ...f, businessId: e.target.value }))}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                >
                  <option value="">Select business...</option>
                  {businesses.map((b) => (
                    <option key={String(b.id)} value={String(b.id)}>
                      {String(b.name)}
                    </option>
                  ))}
                </select>
                <select
                  value={restrictForm.restrictionState}
                  onChange={(e) => setRestrictForm((f) => ({ ...f, restrictionState: e.target.value }))}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                >
                  <option value="under_review">Under Review</option>
                  <option value="restricted_orders">Restrict Orders</option>
                  <option value="payouts_frozen">Freeze Payouts</option>
                  <option value="module_restricted">Module Restricted</option>
                  <option value="branch_locked">Branch Locked</option>
                  <option value="suspended">Suspend Access</option>
                </select>
              </div>
              {restrictForm.restrictionState === 'module_restricted' && (
                <input
                  type="text"
                  value={restrictForm.restrictedModulesText}
                  onChange={(e) => setRestrictForm((f) => ({ ...f, restrictedModulesText: e.target.value }))}
                  placeholder="Restricted modules (comma-separated, e.g. pos,delivery)"
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              )}
              {restrictForm.restrictionState === 'branch_locked' && (
                <input
                  type="text"
                  value={restrictForm.restrictedBranchIdsText}
                  onChange={(e) => setRestrictForm((f) => ({ ...f, restrictedBranchIdsText: e.target.value }))}
                  placeholder="Locked branch IDs (comma-separated)"
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              )}
              <input
                type="text"
                value={restrictForm.reason}
                onChange={(e) => setRestrictForm((f) => ({ ...f, reason: e.target.value }))}
                placeholder="Reason for restriction..."
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
              <button
                type="button"
                disabled={busy || !restrictForm.businessId || restrictForm.reason.trim().length < 3}
                onClick={() =>
                  runGov(
                    {
                      action: 'restrict_business',
                      businessId: restrictForm.businessId,
                      restrictionState: restrictForm.restrictionState,
                      reason: restrictForm.reason,
                      disableMarketplace: restrictForm.restrictionState === 'suspended',
                      restrictedModules: restrictForm.restrictedModulesText
                        .split(',')
                        .map((s) => s.trim())
                        .filter(Boolean),
                      restrictedBranchIds: restrictForm.restrictedBranchIdsText
                        .split(',')
                        .map((s) => s.trim())
                        .filter(Boolean),
                    },
                    'Business restriction applied.'
                  )
                }
                className="rounded-xl bg-rose-600 text-white px-4 py-2 font-semibold disabled:opacity-50"
              >
                Apply Restriction
              </button>
              {restrictions.length > 0 && (
                <div className="pt-2 space-y-1.5 max-h-32 overflow-y-auto">
                  {restrictions.map((r) => {
                    const isActiveRestr =
                      Boolean(r.full_lockdown) ||
                      Boolean(r.disable_new_transactions) ||
                      Boolean(r.disable_staff_login) ||
                      Boolean(r.disable_public_listing) ||
                      String(r.business_status) === 'restricted' ||
                      String(r.business_status) === 'suspended';
                    return (
                    <div key={String(r.business_id)} className="rounded-lg bg-[var(--bg-app)] p-2 flex justify-between items-center gap-2">
                      <span>
                        <strong>{String(r.business_name)}</strong> ({String(r.business_status || (isActiveRestr ? 'restricted' : 'cleared'))}): {String(r.reason)}
                      </span>
                      {isActiveRestr && (
                        <button
                          type="button"
                          onClick={() =>
                            runGov(
                              { action: 'lift_restriction', businessId: r.business_id, reason: 'Cleared after review' },
                              'Restriction lifted.'
                            )
                          }
                          className="rounded border border-emerald-500/40 text-emerald-300 px-2 py-0.5"
                        >
                          Lift
                        </button>
                      )}
                    </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Compliance Cases & Temporary Support Access Grants */}
      {(callerAuthority.isRootAdmin || perms.has('compliance.manage') || perms.has('fraud.flag') || perms.has('business.support_access')) && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {(callerAuthority.isRootAdmin || perms.has('compliance.manage') || perms.has('fraud.flag')) && (
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2.5">
              <h4 className="font-bold text-sm">Compliance Cases ({complianceCases.length})</h4>
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  await runGov({ action: 'open_compliance_case', ...compForm }, 'Compliance case opened.');
                  setCompForm((f) => ({ ...f, summary: '' }));
                }}
                className="space-y-2"
              >
                <div className="grid grid-cols-2 gap-2">
                  <select
                    required
                    value={compForm.businessId}
                    onChange={(e) => setCompForm((f) => ({ ...f, businessId: e.target.value }))}
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
                  >
                    <option value="">Select business...</option>
                    {businesses.map((b) => (
                      <option key={String(b.id)} value={String(b.id)}>
                        {String(b.name)}
                      </option>
                    ))}
                  </select>
                  <select
                    value={compForm.flagCategory}
                    onChange={(e) => setCompForm((f) => ({ ...f, flagCategory: e.target.value }))}
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
                  >
                    <option value="kyc_verification">KYC / Registration</option>
                    <option value="payment_abuse">Payment / Trial Abuse</option>
                    <option value="operational_safety">Operational Safety</option>
                    <option value="regulatory">Regulatory Review</option>
                  </select>
                </div>
                <input
                  required
                  value={compForm.summary}
                  onChange={(e) => setCompForm((f) => ({ ...f, summary: e.target.value }))}
                  placeholder="Compliance review summary..."
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
                <button type="submit" disabled={busy} className="rounded-xl bg-amber-600 text-white px-3 py-1.5 font-semibold">
                  Open Compliance Case
                </button>
              </form>
              <div className="space-y-1.5 max-h-40 overflow-y-auto">
                {complianceCases.map((cc) => (
                  <div key={String(cc.id)} className="rounded-lg bg-[var(--bg-app)] p-2 flex justify-between items-center gap-2">
                    <div>
                      <strong className="font-mono text-amber-300">{String(cc.case_ref)}</strong> — {String(cc.business_name)}: {String(cc.summary)}
                    </div>
                    {String(cc.status) !== 'cleared' && String(cc.status) !== 'closed' && (
                      <button
                        type="button"
                        onClick={() =>
                          runGov(
                            { action: 'update_compliance_case', caseId: String(cc.id), status: 'cleared', decision: 'Cleared on review' },
                            'Compliance case cleared.'
                          )
                        }
                        className="rounded border border-emerald-500/40 text-emerald-300 px-2 py-0.5 text-[10px]"
                      >
                        Clear
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {(callerAuthority.isRootAdmin || perms.has('business.support_access')) && (
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2.5">
              <h4 className="font-bold text-sm">Ticket-Scoped Support Access Grants ({supportAccessGrants.length})</h4>
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  await runGov({ action: 'grant_support_access', ...grantForm }, 'Time-limited support access grant issued.');
                  setGrantForm((f) => ({ ...f, ticketId: '', reason: '' }));
                }}
                className="space-y-2"
              >
                <div className="grid grid-cols-2 gap-2">
                  <select
                    required
                    value={grantForm.businessId}
                    onChange={(e) => setGrantForm((f) => ({ ...f, businessId: e.target.value }))}
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
                  >
                    <option value="">Select business...</option>
                    {businesses.map((b) => (
                      <option key={String(b.id)} value={String(b.id)}>
                        {String(b.name)}
                      </option>
                    ))}
                  </select>
                  <input
                    required
                    value={grantForm.ticketId}
                    onChange={(e) => setGrantForm((f) => ({ ...f, ticketId: e.target.value }))}
                    placeholder="Ticket ID (tkt_...)"
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
                  />
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <select
                    value={grantForm.staffUserId}
                    onChange={(e) => setGrantForm((f) => ({ ...f, staffUserId: e.target.value }))}
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
                  >
                    <option value="">Self (Current Admin)</option>
                    {staff.map((st) => (
                      <option key={String(st.user_id)} value={String(st.user_id)}>
                        {String(st.full_name)} ({String(st.role_slug)})
                      </option>
                    ))}
                  </select>
                  <select
                    value={grantForm.accessScope}
                    onChange={(e) => setGrantForm((f) => ({ ...f, accessScope: e.target.value }))}
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
                  >
                    <option value="read_diagnostics">Read Diagnostics (60m)</option>
                    <option value="config_support">Config Support (60m)</option>
                  </select>
                </div>
                <input
                  required
                  value={grantForm.reason}
                  onChange={(e) => setGrantForm((f) => ({ ...f, reason: e.target.value }))}
                  placeholder="Justification (min 5 chars; CEO notified automatically)..."
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
                <button type="submit" disabled={busy} className="rounded-xl bg-sky-600 text-white px-3 py-1.5 font-semibold">
                  Grant Scoped Access
                </button>
              </form>
              <div className="space-y-1.5 max-h-40 overflow-y-auto">
                {supportAccessGrants.map((g) => (
                  <div key={String(g.id)} className="rounded-lg bg-[var(--bg-app)] p-2 flex justify-between items-center gap-2">
                    <div>
                      <strong>{String(g.business_name)}</strong> • {String(g.staff_name)} ({String(g.access_scope)}) — <strong>{String(g.status)}</strong>
                    </div>
                    {String(g.status) === 'active' && (
                      <button
                        type="button"
                        onClick={() => runGov({ action: 'revoke_support_access', grantId: String(g.id) }, 'Support access revoked.')}
                        className="rounded border border-rose-500/40 text-rose-300 px-2 py-0.5 text-[10px]"
                      >
                        Revoke
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Permanent Deletion Requests (Super Admin requests, Root Admin approves/rejects) */}
      {(callerAuthority.isRootAdmin || perms.has('business.delete.request') || perms.has('business.delete.approve')) && (
        <div className="rounded-2xl border border-rose-500/30 bg-[var(--bg-surface)] p-4 space-y-3">
          <h4 className="font-bold text-sm flex items-center gap-2 text-rose-300">
            <Trash2 className="w-4 h-4" /> Business Deletion Approval Queue (Root-Controlled)
          </h4>
          {(callerAuthority.isRootAdmin || perms.has('business.delete.request')) && (
            <div className="flex flex-wrap gap-2">
              <select
                value={delForm.businessId}
                onChange={(e) => setDelForm((f) => ({ ...f, reason: f.reason, businessId: e.target.value }))}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              >
                <option value="">Select business for deletion review...</option>
                {businesses.map((b) => (
                  <option key={String(b.id)} value={String(b.id)}>
                    {String(b.name)} ({String(b.status)})
                  </option>
                ))}
              </select>
              <input
                type="text"
                value={delForm.reason}
                onChange={(e) => setDelForm((f) => ({ ...f, reason: e.target.value }))}
                placeholder="Justification (min 10 chars)..."
                className="flex-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
              <button
                type="button"
                disabled={busy || !delForm.businessId || delForm.reason.trim().length < 10}
                onClick={() =>
                  runGov(
                    { action: 'request_business_deletion', ...delForm },
                    'Business deletion request submitted to Root Admin.'
                  )
                }
                className="rounded-xl border border-rose-500/40 text-rose-200 px-3 py-2 font-semibold disabled:opacity-50"
              >
                Submit Deletion Request
              </button>
            </div>
          )}
          <div className="space-y-2">
            {deletionRequests.map((d) => (
              <div key={String(d.id)} className="rounded-xl bg-[var(--bg-app)] p-3 flex flex-wrap justify-between items-center gap-2">
                <div>
                  <strong>{String(d.business_name)}</strong> — Requested by {String(d.requested_by_name)} •{' '}
                  <span className="uppercase font-bold text-rose-300">{String(d.status)}</span>
                  <div className="text-[11px] text-[var(--text-secondary)]">{String(d.reason)}</div>
                </div>
                {callerAuthority.isRootAdmin && String(d.status) === 'pending_root_approval' && (
                  <div className="flex gap-2">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        runGov(
                          { action: 'decide_business_deletion', requestId: d.id, decision: 'approve', reason: 'Approved archival lock by Root Admin' },
                          'Approved deletion archival lock.'
                        )
                      }
                      className="rounded-lg bg-rose-600 text-white px-2.5 py-1 font-semibold"
                    >
                      Approve Lock
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        runGov(
                          { action: 'decide_business_deletion', requestId: d.id, decision: 'reject', reason: 'Rejected by Root Admin' },
                          'Deletion request rejected.'
                        )
                      }
                      className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-1"
                    >
                      Reject
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {(callerAuthority.isRootAdmin || perms.has('platform.settings.manage')) && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            runGov({ action: 'upsert_sla_policy', ...slaForm }, 'Support SLA target policy saved.');
          }}
          className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3"
        >
          <h4 className="font-bold text-sm flex items-center gap-2">
            <Clock className="w-4 h-4 text-sky-400" /> Support SLA Response &amp; Resolution Targets ({slaPolicies.length})
          </h4>
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
            <select
              value={slaForm.category}
              onChange={(e) => setSlaForm((f) => ({ ...f, category: e.target.value }))}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
            >
              <option value="default">Default Category</option>
              <option value="technical">Technical</option>
              <option value="billing">Billing</option>
              <option value="onboarding">Onboarding</option>
              <option value="fraud">Fraud</option>
              <option value="security">Security</option>
              <option value="complaint">Complaint</option>
            </select>
            <select
              value={slaForm.severity}
              onChange={(e) => setSlaForm((f) => ({ ...f, severity: e.target.value }))}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
            >
              <option value="low">Low</option>
              <option value="medium">Medium</option>
              <option value="high">High</option>
              <option value="critical">Critical</option>
            </select>
            <input
              type="number"
              min={5}
              value={slaForm.firstResponseMinutes}
              onChange={(e) => setSlaForm((f) => ({ ...f, firstResponseMinutes: Number(e.target.value) }))}
              placeholder="First response (min)"
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
            />
            <input
              type="number"
              min={15}
              value={slaForm.resolutionMinutes}
              onChange={(e) => setSlaForm((f) => ({ ...f, resolutionMinutes: Number(e.target.value) }))}
              placeholder="Resolution (min)"
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
            />
            <button type="submit" disabled={busy} className="rounded-xl bg-sky-600 text-white px-3 py-2 font-semibold">
              Save SLA Target
            </button>
          </div>
          {slaPolicies.length > 0 && (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2 pt-1">
              {slaPolicies.map((p) => (
                <div key={String(p.id)} className="rounded-lg bg-[var(--bg-app)] px-3 py-2 text-[11px] flex justify-between">
                  <span className="font-semibold uppercase">
                    {String(p.category)} / {String(p.severity)}
                  </span>
                  <span className="text-[var(--text-secondary)]">
                    Resp {String(p.first_response_minutes)}m • Res {String(p.resolution_minutes)}m
                  </span>
                </div>
              ))}
            </div>
          )}
        </form>
      )}
    </div>
  );
}

export function PlatformAuditSecurityAndAccountPanel({
  mode,
  callerAuthority,
  notifications,
  auditLogs,
  securityLogs,
  activeSessions,
  platformSettings,
  onRefresh,
  onNotify,
}: {
  mode: 'notifications' | 'audit' | 'settings' | 'account';
  callerAuthority: { userId: string; fullName: string; email: string; roleName: string; hierarchyLevel: number; permissions: string[]; isRootAdmin: boolean };
  notifications: Array<Record<string, unknown>>;
  auditLogs: Array<Record<string, unknown>>;
  securityLogs: Array<Record<string, unknown>>;
  activeSessions: Array<Record<string, unknown>>;
  platformSettings: {
    opsConfig?: { supportEmail?: string; supportPhone?: string; maintenanceBanner?: string; enforceStrictVerification?: boolean };
    gatewayControl?: {
      paystack?: { enabled: boolean; status: string; productionReady: boolean };
      flutterwave?: {
        enabled: boolean;
        status: string;
        customerAccessible: boolean;
        webhookProcessingEnabled: boolean;
        credentialsConfigured: boolean;
        credentialsVerified: boolean;
        testModeValidated: boolean;
        readinessChecksPassed: boolean;
        mode: string;
        activatedByName?: string | null;
        activatedAt?: string | null;
        notice: string;
      };
    };
  } | null;
  onRefresh: () => Promise<void>;
  onNotify: (msg: string, isErr?: boolean) => void;
}) {
  const [opsForm, setOpsForm] = useState({
    supportEmail: platformSettings?.opsConfig?.supportEmail || '',
    supportPhone: platformSettings?.opsConfig?.supportPhone || '',
    maintenanceBanner: platformSettings?.opsConfig?.maintenanceBanner || '',
    enforceStrictVerification: Boolean(platformSettings?.opsConfig?.enforceStrictVerification ?? true),
  });
  const [flwForm, setFlwForm] = useState({
    mode: 'test' as 'test' | 'live',
    publicKey: '',
    secretKey: '',
    webhookSecret: '',
    confirmationPhrase: '',
  });
  const [busy, setBusy] = useState(false);

  const runGov = async (payload: Record<string, unknown>, okMsg: string) => {
    setBusy(true);
    try {
      const res = await fetch('/api/root-control/governance', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (!res.ok) {
        onNotify(json.error || 'Operation failed.', true);
        return;
      }
      onNotify(okMsg);
      await onRefresh();
    } finally {
      setBusy(false);
    }
  };

  if (mode === 'notifications') {
    return (
      <div className="space-y-4 text-xs">
        <div className="flex justify-between items-center">
          <h3 className="text-sm font-bold flex items-center gap-2">
            <Bell className="w-4 h-4 text-sky-400" /> Notifications &amp; Security Alerts
          </h3>
          {notifications.some((n) => Number(n.is_read) === 0) && (
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                await fetch('/api/notifications', {
                  method: 'PATCH',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ markAllRead: true }),
                });
                onNotify('All notifications marked read.');
                await onRefresh();
              }}
              className="rounded-xl border border-[var(--border-subtle)] px-3 py-1.5 font-semibold"
            >
              Mark All Read
            </button>
          )}
        </div>

        <div className="space-y-2">
          {notifications.length === 0 ? (
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 text-center text-[var(--text-secondary)]">
              No unread security or escalation notifications.
            </div>
          ) : (
            notifications.map((n) => (
              <div
                key={String(n.id)}
                className={`rounded-xl border p-3.5 ${
                  Number(n.is_read) === 0
                    ? 'border-sky-500/40 bg-sky-500/10'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-surface)]'
                }`}
              >
                <div className="flex justify-between gap-2">
                  <span className="font-bold">{String(n.title)}</span>
                  <span className="text-[10px] text-[var(--text-secondary)]">
                    {new Date(String(n.created_at)).toLocaleString()}
                  </span>
                </div>
                <div className="text-[11px] text-[var(--text-secondary)] mt-1">{String(n.message)}</div>
              </div>
            ))
          )}
        </div>

        {securityLogs.length > 0 && (
          <div className="rounded-2xl border border-amber-500/30 bg-[var(--bg-surface)] p-4 space-y-2">
            <h4 className="font-bold text-sm flex items-center gap-2 text-amber-300">
              <ShieldAlert className="w-4 h-4" /> Security &amp; Access Event Feed ({securityLogs.length})
            </h4>
            <div className="space-y-1.5 max-h-72 overflow-y-auto">
              {securityLogs.map((l) => (
                <div key={String(l.id)} className="rounded-lg bg-[var(--bg-app)] p-2.5 flex justify-between gap-2">
                  <div>
                    <span className="font-mono text-amber-300 font-semibold">{String(l.action)}</span> —{' '}
                    <span>{String(l.actor_name)}</span> ({String(l.entity_type)}:{String(l.entity_id)})
                  </div>
                  <span className="text-[10px] text-[var(--text-secondary)]">
                    {new Date(String(l.created_at)).toLocaleString()}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    );
  }

  if (mode === 'audit') {
    return (
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 text-xs">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-bold flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-400" /> Immutable Administrative Audit Records ({auditLogs.length})
          </h3>
        </div>
        <div className="space-y-2 max-h-[600px] overflow-y-auto">
          {auditLogs.map((a) => (
            <div key={String(a.id)} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3 space-y-1">
              <div className="flex flex-wrap justify-between gap-2">
                <span className="font-mono text-sky-400 font-bold">{String(a.action)}</span>
                <span className="text-[10px] text-[var(--text-secondary)]">
                  {new Date(String(a.created_at)).toLocaleString()} • IP: {String(a.ip_address || 'internal')}
                </span>
              </div>
              <div className="text-[11px]">
                Actor: <strong>{String(a.actor_name)}</strong> • Target: {String(a.entity_type)} ({String(a.entity_id)})
              </div>
              {a.new_value_json ? (
                <pre className="text-[10px] text-[var(--text-secondary)] overflow-x-auto bg-black/20 rounded p-2">
                  {String(a.new_value_json)}
                </pre>
              ) : null}
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (mode === 'settings') {
    return (
      <div className="space-y-4 text-xs">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            runGov({ action: 'update_platform_settings', ...opsForm }, 'Platform operations settings saved.');
          }}
          className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3"
        >
          <h3 className="text-sm font-bold flex items-center gap-2">
            <Settings className="w-4 h-4 text-sky-400" /> Platform Governance Settings
          </h3>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="text-[11px] text-[var(--text-secondary)]">Platform Support Email</label>
              <input
                type="email"
                value={opsForm.supportEmail}
                onChange={(e) => setOpsForm((f) => ({ ...f, supportEmail: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 mt-1"
              />
            </div>
            <div>
              <label className="text-[11px] text-[var(--text-secondary)]">Platform Support Phone</label>
              <input
                type="text"
                value={opsForm.supportPhone}
                onChange={(e) => setOpsForm((f) => ({ ...f, supportPhone: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 mt-1"
              />
            </div>
          </div>
          <div>
            <label className="text-[11px] text-[var(--text-secondary)]">Operations Notice / Maintenance Banner</label>
            <input
              type="text"
              value={opsForm.maintenanceBanner}
              onChange={(e) => setOpsForm((f) => ({ ...f, maintenanceBanner: e.target.value }))}
              placeholder="Optional banner displayed across platform admin teams"
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 mt-1"
            />
          </div>
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={opsForm.enforceStrictVerification}
              onChange={(e) => setOpsForm((f) => ({ ...f, enforceStrictVerification: e.target.checked }))}
            />
            <span>Require strict verification before marketplace directory publication</span>
          </label>
          <button type="submit" disabled={busy} className="rounded-xl bg-sky-600 text-white px-4 py-2 font-semibold">
            Save Platform Settings
          </button>
        </form>

        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4">
          <h3 className="text-sm font-bold">Centralized Payment Gateway Control</h3>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/5 p-3.5 space-y-1">
              <div className="flex items-center justify-between">
                <strong className="text-emerald-300">Paystack</strong>
                <span className="px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 text-[10px] font-bold uppercase">
                  Active
                </span>
              </div>
              <div className="text-[11px] text-[var(--text-secondary)]">
                Production Ready:{' '}
                <strong>{platformSettings?.gatewayControl?.paystack?.productionReady ? 'Verified' : 'Check env/merchant keys'}</strong>
              </div>
            </div>
            <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-3.5 space-y-1">
              <div className="flex items-center justify-between">
                <strong className="text-amber-300">Flutterwave</strong>
                <span className="px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-300 text-[10px] font-bold uppercase">
                  {platformSettings?.gatewayControl?.flutterwave?.enabled ? 'Active' : 'Dormant'}
                </span>
              </div>
              <div className="text-[11px] text-[var(--text-secondary)]">
                {platformSettings?.gatewayControl?.flutterwave?.notice ||
                  'Flutterwave integration is prepared but currently inactive. Contact GNV platform administration for activation.'}
              </div>
            </div>
          </div>

          {callerAuthority.isRootAdmin && (
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] p-4 space-y-3">
              <div className="font-semibold text-[var(--text-primary)]">
                Root Admin Staged Flutterwave Activation Checklist
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px]">
                <div>1. Credentials: <strong>{platformSettings?.gatewayControl?.flutterwave?.credentialsVerified ? 'Verified' : 'Pending'}</strong></div>
                <div>2. Test Validation: <strong>{platformSettings?.gatewayControl?.flutterwave?.testModeValidated ? 'Passed' : 'Pending'}</strong></div>
                <div>3. Readiness Checks: <strong>{platformSettings?.gatewayControl?.flutterwave?.readinessChecksPassed ? 'Passed' : 'Pending'}</strong></div>
                <div>4. Root Activation: <strong>{platformSettings?.gatewayControl?.flutterwave?.enabled ? 'Enabled' : 'Dormant'}</strong></div>
              </div>
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  await runGov(
                    {
                      action: 'configure_flutterwave_gateway',
                      mode: flwForm.mode,
                      publicKey: flwForm.publicKey,
                      secretKey: flwForm.secretKey || undefined,
                      webhookSecret: flwForm.webhookSecret || undefined,
                    },
                    'Flutterwave credentials verified & encrypted cleanly (remains DORMANT).'
                  );
                  setFlwForm((f) => ({ ...f, secretKey: '', webhookSecret: '' }));
                }}
                className="grid grid-cols-1 sm:grid-cols-2 gap-2"
              >
                <select
                  value={flwForm.mode}
                  onChange={(e) => setFlwForm((f) => ({ ...f, mode: e.target.value === 'live' ? 'live' : 'test' }))}
                  className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2"
                >
                  <option value="test">Test Mode</option>
                  <option value="live">Live Mode</option>
                </select>
                <input
                  placeholder="Flutterwave Public Key (FLWPUBK...)"
                  value={flwForm.publicKey}
                  onChange={(e) => setFlwForm((f) => ({ ...f, publicKey: e.target.value }))}
                  className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 font-mono"
                />
                <input
                  type="password"
                  placeholder="Flutterwave Secret Key (FLWSECK...)"
                  value={flwForm.secretKey}
                  onChange={(e) => setFlwForm((f) => ({ ...f, secretKey: e.target.value }))}
                  className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 font-mono"
                />
                <input
                  type="password"
                  placeholder="Webhook Secret Hash (verif-hash)"
                  value={flwForm.webhookSecret}
                  onChange={(e) => setFlwForm((f) => ({ ...f, webhookSecret: e.target.value }))}
                  className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 font-mono"
                />
                <div className="sm:col-span-2 flex flex-wrap gap-2">
                  <button type="submit" disabled={busy} className="rounded-lg bg-slate-700 text-white px-3 py-1.5 font-semibold">
                    Save &amp; Verify Credentials (Keep Dormant)
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      runGov(
                        { action: 'validate_flutterwave_test_mode', confirmTestModeValidated: true },
                        'Flutterwave test-mode validation recorded.'
                      )
                    }
                    className="rounded-lg border border-[var(--border-subtle)] px-3 py-1.5 font-semibold"
                  >
                    Mark Test-Mode Validated
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      runGov({ action: 'verify_flutterwave_readiness' }, 'Flutterwave production readiness verified.')
                    }
                    className="rounded-lg border border-[var(--border-subtle)] px-3 py-1.5 font-semibold"
                  >
                    Run Readiness Check
                  </button>
                </div>
              </form>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <input
                  placeholder="Type ACTIVATE FLUTTERWAVE to confirm"
                  value={flwForm.confirmationPhrase}
                  onChange={(e) => setFlwForm((f) => ({ ...f, confirmationPhrase: e.target.value }))}
                  className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 font-mono"
                />
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    runGov(
                      {
                        action: 'activate_flutterwave_gateway',
                        confirmActivation: true,
                        confirmationPhrase: flwForm.confirmationPhrase,
                      },
                      'Flutterwave gateway explicitly activated by Root Admin.'
                    )
                  }
                  className="rounded-lg bg-emerald-600 text-white px-3 py-1.5 font-semibold"
                >
                  Confirm &amp; Activate Flutterwave
                </button>
                {platformSettings?.gatewayControl?.flutterwave?.enabled && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      runGov({ action: 'deactivate_flutterwave_gateway', reason: 'Disabled by Root Admin' }, 'Flutterwave returned to Dormant.')
                    }
                    className="rounded-lg border border-rose-500/40 text-rose-300 px-3 py-1.5 font-semibold"
                  >
                    Return to Dormant
                  </button>
                )}
              </div>
            </div>
          )}
        </div>

        {activeSessions.length > 0 && (
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
            <h3 className="text-sm font-bold flex items-center gap-2">
              <Laptop className="w-4 h-4 text-sky-400" /> Active Platform Admin &amp; Staff Sessions ({activeSessions.length})
            </h3>
            <div className="space-y-2">
              {activeSessions.map((s) => (
                <div key={String(s.id)} className="rounded-xl bg-[var(--bg-app)] p-3 flex flex-wrap justify-between items-center gap-2">
                  <div>
                    <strong>{String(s.full_name)}</strong> ({String(s.email)}) — Role:{' '}
                    <span className="font-mono text-sky-400">{String(s.platform_role)}</span>
                    <div className="text-[10px] text-[var(--text-secondary)]">
                      Scope: {String(s.portal_scope)} • IP: {String(s.ip_address || 'unknown')} •{' '}
                      MFA Verified: {s.mfa_verified_at ? new Date(String(s.mfa_verified_at)).toLocaleString() : 'No'}
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => runGov({ action: 'revoke_session', sessionId: s.id }, 'Session revoked immediately.')}
                    className="rounded-lg border border-rose-500/40 text-rose-300 px-2.5 py-1 font-semibold hover:bg-rose-500/10"
                  >
                    Revoke Session
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    );
  }

  // Account & Session Security self-service view
  return (
    <div className="space-y-4 text-xs">
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-2">
        <h3 className="text-sm font-bold">My GNV Platform Account</h3>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px]">
          <div>
            Name: <strong>{callerAuthority.fullName}</strong>
          </div>
          <div>
            Email: <strong className="font-mono">{callerAuthority.email}</strong>
          </div>
          <div>
            Role Tier: <strong>Level {callerAuthority.hierarchyLevel} — {callerAuthority.roleName}</strong>
          </div>
          <div>
            Effective Permissions: <strong>{callerAuthority.permissions.length} granted</strong>
          </div>
        </div>
        <div className="pt-2 flex flex-wrap gap-2">
          <Link
            href="/forgot-password"
            className="rounded-xl border border-[var(--border-subtle)] px-3 py-1.5 font-semibold hover:border-sky-400"
          >
            Reset Account Password
          </Link>
        </div>
      </div>
      <DeviceSessionsPanel />
    </div>
  );
}
