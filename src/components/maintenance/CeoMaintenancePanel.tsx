'use client';

import React, { useCallback, useEffect, useState } from 'react';
import {
  CheckCircle2,
  Clock,
  DollarSign,
  FileText,
  MessageSquare,
  Paperclip,
  ShieldAlert,
  Wrench,
  XCircle,
} from 'lucide-react';
import { formatMoney } from '@/lib/utils/format';
import type { MaintenanceRequestRecord } from './ManagerMaintenancePanel';

export function CeoMaintenancePanel({
  currency,
  branchId,
  onChanged,
}: {
  currency: string;
  branchId?: string;
  onChanged?: () => void;
}) {
  const [requests, setRequests] = useState<MaintenanceRequestRecord[]>([]);
  const [summary, setSummary] = useState<{
    totalCount: number;
    pendingApprovalCount: number;
    criticalPendingCount: number;
    infoRequestedCount: number;
    budgetRevisionCount: number;
    approvedActiveCount: number;
    rejectedCount: number;
    completedCount: number;
    totalApprovedBudget: number;
    totalActualSpent: number;
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState('');
  const [msgErr, setMsgErr] = useState(false);

  const [approvalFilter, setApprovalFilter] = useState('');
  const [urgencyFilter, setUrgencyFilter] = useState('');

  const [budgetDraft, setBudgetDraft] = useState<Record<string, string>>({});
  const [commentDraft, setCommentDraft] = useState<Record<string, string>>({});
  const [infoNoteDraft, setInfoNoteDraft] = useState<Record<string, string>>({});

  const flash = (text: string, isError = false) => {
    setMsg(text);
    setMsgErr(isError);
  };

  const loadData = useCallback(async () => {
    try {
      const qs = new URLSearchParams();
      if (branchId) qs.set('branchId', branchId);
      if (approvalFilter) qs.set('approvalStatus', approvalFilter);
      if (urgencyFilter) qs.set('urgency', urgencyFilter);
      const res = await fetch(`/api/ceo/maintenance?${qs.toString()}`);
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        flash(j.error || 'Could not load CEO maintenance governance queue.', true);
        return;
      }
      const data = await res.json();
      setRequests((data.requests || []) as MaintenanceRequestRecord[]);
      setSummary(data.summary || null);
    } catch {
      flash('Network error loading CEO maintenance approvals.', true);
    } finally {
      setLoading(false);
    }
  }, [branchId, approvalFilter, urgencyFilter]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const handleDecision = async (
    requestId: string,
    action: 'approve' | 'reject' | 'request_info' | 'approve_budget_revision' | 'reject_budget_revision',
    fallbackBudget: number
  ) => {
    const budgetRaw = budgetDraft[requestId];
    const approvedBudget = budgetRaw !== undefined && budgetRaw !== '' ? Number(budgetRaw) : fallbackBudget;
    const comments = commentDraft[requestId] || '';
    const infoRequestNote = infoNoteDraft[requestId] || comments;

    try {
      const res = await fetch('/api/ceo/maintenance', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: requestId,
          action,
          approvedBudget,
          comments,
          infoRequestNote,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        flash(json.error || 'CEO decision could not be saved.', true);
        return;
      }
      flash(`CEO decision recorded (${action.replace(/_/g, ' ')}).`);
      await loadData();
      onChanged?.();
    } catch {
      flash('Network error recording CEO maintenance decision.', true);
    }
  };

  return (
    <div className="space-y-6 text-xs">
      {summary && summary.criticalPendingCount > 0 && (
        <div className="rounded-2xl border border-rose-500/50 bg-rose-500/15 p-4 flex items-center gap-3">
          <ShieldAlert className="w-5 h-5 text-rose-400 shrink-0" />
          <div>
            <div className="font-bold text-sm text-rose-300">
              {summary.criticalPendingCount} Critical Emergency Maintenance Request(s) Pending CEO Authorization
            </div>
            <div className="text-[var(--text-secondary)]">
              Managers cannot commit funds or execute repairs until you authorize the request and set a maximum approved budget.
            </div>
          </div>
        </div>
      )}

      {summary && (
        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-3">
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
            <div className="text-[var(--text-secondary)]">Pending Approval</div>
            <div className="text-xl font-bold tabular-nums text-sky-400">{summary.pendingApprovalCount}</div>
          </div>
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
            <div className="text-[var(--text-secondary)]">Critical Queue</div>
            <div className="text-xl font-bold tabular-nums text-rose-400">{summary.criticalPendingCount}</div>
          </div>
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
            <div className="text-[var(--text-secondary)]">Budget Revisions</div>
            <div className="text-xl font-bold tabular-nums text-purple-300">{summary.budgetRevisionCount}</div>
          </div>
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
            <div className="text-[var(--text-secondary)]">Approved Active</div>
            <div className="text-xl font-bold tabular-nums text-emerald-400">{summary.approvedActiveCount}</div>
          </div>
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
            <div className="text-[var(--text-secondary)]">Total Authorized Cap</div>
            <div className="text-base font-bold tabular-nums">{formatMoney(summary.totalApprovedBudget, currency)}</div>
          </div>
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
            <div className="text-[var(--text-secondary)]">Actual Spend</div>
            <div className="text-base font-bold tabular-nums text-rose-400">{formatMoney(summary.totalActualSpent, currency)}</div>
          </div>
        </div>
      )}

      {msg && (
        <div
          className={`rounded-xl border px-4 py-3 font-medium ${
            msgErr
              ? 'border-rose-500/40 bg-rose-500/10 text-rose-300'
              : 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
          }`}
        >
          {msg}
        </div>
      )}

      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Wrench className="w-4 h-4 text-amber-400" />
          <h3 className="text-sm font-bold">CEO Maintenance Approval &amp; History ({requests.length})</h3>
        </div>
        <div className="flex flex-wrap gap-2">
          <select
            value={approvalFilter}
            onChange={(e) => setApprovalFilter(e.target.value)}
            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-1.5"
          >
            <option value="">All Approval States</option>
            <option value="pending_ceo_approval">Pending CEO Approval</option>
            <option value="budget_revision_requested">Budget Increase Requested</option>
            <option value="info_requested">Info Requested</option>
            <option value="approved">Approved</option>
            <option value="rejected">Rejected</option>
          </select>
          <select
            value={urgencyFilter}
            onChange={(e) => setUrgencyFilter(e.target.value)}
            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-1.5"
          >
            <option value="">All Urgencies</option>
            <option value="critical">Critical</option>
            <option value="high">High</option>
            <option value="normal">Normal</option>
            <option value="low">Low</option>
          </select>
        </div>
      </div>

      {loading ? (
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-8 text-center text-[var(--text-secondary)]">
          Loading maintenance governance queue...
        </div>
      ) : requests.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] p-8 text-center text-[var(--text-secondary)]">
          No maintenance requests found.
        </div>
      ) : (
        <div className="space-y-4">
          {requests.map((r) => {
            const awaitingDecision = ['pending_ceo_approval', 'info_requested'].includes(r.approval_status);
            const awaitingRevision = r.approval_status === 'budget_revision_requested';
            const spendPct = r.approved_budget > 0 ? Math.min(100, Math.round((r.actual_cost_spent / r.approved_budget) * 100)) : 0;

            return (
              <div
                key={r.id}
                className={`rounded-2xl border bg-[var(--bg-surface)] p-5 space-y-4 ${
                  r.urgency === 'critical' && awaitingDecision
                    ? 'border-rose-500/60'
                    : awaitingDecision || awaitingRevision
                      ? 'border-amber-500/50'
                      : 'border-[var(--border-subtle)]'
                }`}
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono font-bold text-sky-400">{r.ticket_ref}</span>
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                          r.urgency === 'critical'
                            ? 'bg-rose-600 text-white'
                            : r.urgency === 'high'
                              ? 'bg-amber-500/20 text-amber-300'
                              : 'bg-sky-500/15 text-sky-300'
                        }`}
                      >
                        {r.urgency} urgency
                      </span>
                      <span className="px-2 py-0.5 rounded-full bg-[var(--bg-elevated)] text-[10px] font-bold uppercase">
                        {r.approval_status.replace(/_/g, ' ')}
                      </span>
                      <span className="px-2 py-0.5 rounded-full bg-[var(--bg-elevated)] text-[10px] font-semibold uppercase">
                        Work: {r.status.replace(/_/g, ' ')}
                      </span>
                    </div>
                    <h4 className="text-base font-bold">{r.title}</h4>
                    <div className="text-[11px] text-[var(--text-secondary)]">
                      Branch: <strong>{r.branch_name}</strong>
                      {r.department_name ? ` • Dept: ${r.department_name}` : ''}
                      {r.room_number ? ` • Room ${r.room_number}` : ''}
                      {r.equipment_name ? ` • Asset: ${r.equipment_name}` : ''} • Reported by: {r.reported_by_name || 'Manager'}
                    </div>
                  </div>

                  <div className="text-right space-y-0.5">
                    <div className="text-[11px] text-[var(--text-secondary)]">
                      Estimated Cost: <strong>{formatMoney(r.estimated_cost, currency)}</strong>
                    </div>
                    <div className="text-[11px]">
                      Approved Budget: <strong className="text-emerald-400">{formatMoney(r.approved_budget, currency)}</strong>
                    </div>
                    <div className="text-[11px] text-[var(--text-secondary)]">
                      Actual Spent: <strong className="text-rose-400">{formatMoney(r.actual_cost_spent, currency)}</strong>
                    </div>
                    {r.vendor_name && (
                      <div className="text-[11px] text-[var(--text-secondary)]">
                        Vendor: {r.vendor_name} {r.quotation_ref ? `(${r.quotation_ref})` : ''}
                      </div>
                    )}
                  </div>
                </div>

                <p className="rounded-xl bg-[var(--bg-app)]/70 p-3 text-[12px] text-[var(--text-secondary)]">{r.description}</p>

                {r.info_response_note && (
                  <div className="rounded-xl border border-amber-500/35 bg-amber-500/10 p-3 text-[11px]">
                    <strong>Manager Response:</strong> {r.info_response_note}
                  </div>
                )}

                {/* Uploaded Evidence / Quotations / Videos / Receipts */}
                {r.attachments.length > 0 && (
                  <div className="space-y-2">
                    <div className="font-semibold text-[var(--text-secondary)]">Uploaded Media, Quotations &amp; Documents ({r.attachments.length})</div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
                      {r.attachments.map((att) => (
                        <div key={att.id} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] p-2.5 space-y-2">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[10px] font-bold uppercase text-sky-400">{att.attachment_type.replace(/_/g, ' ')}</span>
                            <a
                              href={att.downloadUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-1 text-sky-400 underline text-[11px]"
                            >
                              <Paperclip className="w-3 h-3" /> Open
                            </a>
                          </div>
                          {att.mime_type.startsWith('image/') && (
                            <img src={att.downloadUrl} alt={att.file_name} className="w-full h-28 object-cover rounded-lg border border-[var(--border-subtle)]" />
                          )}
                          {att.mime_type.startsWith('video/') && (
                            <video src={att.downloadUrl} controls className="w-full h-28 rounded-lg bg-black" />
                          )}
                          <div className="truncate text-[11px] font-medium">{att.file_name}</div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Budget utilization */}
                {r.approved_budget > 0 && (
                  <div className="space-y-1">
                    <div className="flex justify-between text-[11px] text-[var(--text-secondary)]">
                      <span>Budget Utilization ({spendPct}%)</span>
                      <span>Remaining: {formatMoney(r.remaining_budget, currency)}</span>
                    </div>
                    <div className="h-2 rounded-full bg-[var(--bg-elevated)] overflow-hidden">
                      <div className={`h-full ${spendPct >= 90 ? 'bg-rose-500' : 'bg-emerald-500'}`} style={{ width: `${spendPct}%` }} />
                    </div>
                  </div>
                )}

                {/* CEO DECISION CONTROLS */}
                {awaitingDecision && (
                  <div className="rounded-xl border border-sky-500/35 bg-sky-500/5 p-4 space-y-3">
                    <div className="font-bold text-sm flex items-center gap-2 text-sky-300">
                      <DollarSign className="w-4 h-4" /> CEO Authorization Decision
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                      <div>
                        <label className="block text-[var(--text-secondary)] mb-1">Max Approved Budget ({currency})</label>
                        <input
                          type="number"
                          min="0"
                          step="0.01"
                          value={budgetDraft[r.id] ?? String(r.estimated_cost)}
                          onChange={(e) => setBudgetDraft((p) => ({ ...p, [r.id]: e.target.value }))}
                          className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 font-bold"
                        />
                      </div>
                      <div className="md:col-span-2">
                        <label className="block text-[var(--text-secondary)] mb-1">CEO Comments / Rejection Reason / Info Needed</label>
                        <input
                          placeholder="Approval conditions, rejection reason, or requested quotation detail..."
                          value={commentDraft[r.id] || ''}
                          onChange={(e) => {
                            const val = e.target.value;
                            setCommentDraft((p) => ({ ...p, [r.id]: val }));
                            setInfoNoteDraft((p) => ({ ...p, [r.id]: val }));
                          }}
                          className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                        />
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => handleDecision(r.id, 'approve', r.estimated_cost)}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white px-4 py-2 font-bold"
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" /> Approve &amp; Authorize Budget
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDecision(r.id, 'request_info', r.estimated_cost)}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-amber-500 text-slate-950 px-4 py-2 font-bold"
                      >
                        <MessageSquare className="w-3.5 h-3.5" /> Request More Info
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDecision(r.id, 'reject', 0)}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-rose-600 hover:bg-rose-500 text-white px-4 py-2 font-bold"
                      >
                        <XCircle className="w-3.5 h-3.5" /> Reject Request
                      </button>
                    </div>
                  </div>
                )}

                {awaitingRevision && (
                  <div className="rounded-xl border border-purple-500/40 bg-purple-500/10 p-4 space-y-3">
                    <div className="font-bold text-sm text-purple-300">
                      Budget Increase Requested: {formatMoney(r.approved_budget, currency)} →{' '}
                      {formatMoney(Number(r.revised_budget_requested || 0), currency)}
                    </div>
                    <p className="text-[var(--text-secondary)]">
                      <strong>Justification:</strong> {r.revised_budget_reason}
                    </p>
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                      <div>
                        <label className="block text-[var(--text-secondary)] mb-1">Revised Max Budget ({currency})</label>
                        <input
                          type="number"
                          min={r.actual_cost_spent}
                          step="0.01"
                          value={budgetDraft[r.id] ?? String(r.revised_budget_requested || r.approved_budget)}
                          onChange={(e) => setBudgetDraft((p) => ({ ...p, [r.id]: e.target.value }))}
                          className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 font-bold"
                        />
                      </div>
                      <div className="md:col-span-2">
                        <label className="block text-[var(--text-secondary)] mb-1">CEO Note</label>
                        <input
                          placeholder="Reason for approving or declining extra budget..."
                          value={commentDraft[r.id] || ''}
                          onChange={(e) => setCommentDraft((p) => ({ ...p, [r.id]: e.target.value }))}
                          className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                        />
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          handleDecision(r.id, 'approve_budget_revision', Number(r.revised_budget_requested || r.approved_budget))
                        }
                        className="rounded-xl bg-emerald-600 text-white px-4 py-2 font-bold"
                      >
                        Approve Revised Budget
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDecision(r.id, 'reject_budget_revision', r.approved_budget)}
                        className="rounded-xl bg-rose-600 text-white px-4 py-2 font-bold"
                      >
                        Decline Increase (Keep Current Cap)
                      </button>
                    </div>
                  </div>
                )}

                {r.completion_notes && (
                  <div className="rounded-xl border border-emerald-500/35 bg-emerald-500/10 p-3 text-[11px]">
                    <strong>Completion Report:</strong> {r.completion_notes}
                  </div>
                )}

                {r.expenses.length > 0 && (
                  <div className="space-y-1">
                    <div className="font-semibold text-[var(--text-secondary)] flex items-center gap-1.5">
                      <FileText className="w-3.5 h-3.5" /> Maintenance Expenses ({r.expenses.length})
                    </div>
                    {r.expenses.map((ex) => (
                      <div key={ex.id} className="flex justify-between rounded-lg bg-[var(--bg-app)] px-3 py-1.5">
                        <span>
                          {ex.expense_date} • {ex.description} {ex.invoice_ref ? `• Ref: ${ex.invoice_ref}` : ''} (by {ex.recorded_by_name})
                        </span>
                        <span className="font-bold text-rose-400">{formatMoney(ex.amount, currency)}</span>
                      </div>
                    ))}
                  </div>
                )}

                {r.events.length > 0 && (
                  <details className="text-[11px] text-[var(--text-secondary)]">
                    <summary className="cursor-pointer font-semibold flex items-center gap-1.5">
                      <Clock className="w-3.5 h-3.5" /> Audit Timeline ({r.events.length} events)
                    </summary>
                    <div className="mt-2 space-y-1 pl-3 border-l border-[var(--border-subtle)]">
                      {r.events.map((ev) => (
                        <div key={ev.id}>
                          <span className="font-semibold">{ev.actor_name}</span> ({ev.actor_role}): {ev.summary}
                        </div>
                      ))}
                    </div>
                  </details>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
