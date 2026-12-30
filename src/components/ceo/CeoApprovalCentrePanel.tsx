'use client';

import React, { useState } from 'react';
import { CheckCircle2, ClipboardCheck, ShieldCheck, XCircle } from 'lucide-react';
import { formatMoney } from '@/lib/utils/format';
import { ApprovalsManagerPanel } from '@/components/manager/ApprovalsAndCashiersPanel';
import { CeoMaintenancePanel } from '@/components/maintenance/CeoMaintenancePanel';
import {
  DamagedGoodsApprovalPanel,
  type DamagedGoodsReportRow,
  type DamagedGoodsSummary,
} from '@/components/ceo/DamagedGoodsApprovalPanel';

export function CeoApprovalCentrePanel({
  currency,
  branchId,
  pendingExpenses,
  pendingPurchaseRequests,
  pendingLeaveRequests,
  draftPayrollRuns,
  damagedGoods,
  onChanged,
  onNotify,
}: {
  currency: string;
  branchId: string;
  pendingExpenses: Array<Record<string, unknown>>;
  pendingPurchaseRequests: Array<Record<string, unknown>>;
  pendingLeaveRequests: Array<Record<string, unknown>>;
  draftPayrollRuns: Array<Record<string, unknown>>;
  damagedGoods?: { reports: DamagedGoodsReportRow[]; summary: DamagedGoodsSummary };
  onChanged: () => void;
  onNotify: (msg: string, isErr?: boolean) => void;
}) {
  const [section, setSection] = useState<'damaged' | 'expenses' | 'procurement' | 'hr' | 'general' | 'maintenance'>('damaged');
  const [busyId, setBusyId] = useState<string | null>(null);

  const reviewExpense = async (id: string, decision: 'approved' | 'rejected') => {
    const reason = decision === 'rejected' ? window.prompt('Rejection reason:') || 'Rejected by CEO' : '';
    setBusyId(id);
    try {
      const res = await fetch('/api/manager/expenses', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, decision, reason }),
      });
      const json = await res.json();
      if (!res.ok) {
        onNotify(json.error || 'Failed to update expense.', true);
        return;
      }
      onNotify(`Expense ${decision}.`);
      onChanged();
    } finally {
      setBusyId(null);
    }
  };

  const reviewPurchaseRequest = async (id: string, status: 'approved' | 'rejected') => {
    const reason = status === 'rejected' ? window.prompt('Rejection reason:') || 'Rejected by CEO' : '';
    setBusyId(id);
    try {
      const res = await fetch('/api/manager/procurement', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'review_purchase_request', id, status, reason }),
      });
      const json = await res.json();
      if (!res.ok) {
        onNotify(json.error || 'Failed to review purchase request.', true);
        return;
      }
      onNotify(`Purchase request ${status}.`);
      onChanged();
    } finally {
      setBusyId(null);
    }
  };

  const reviewLeave = async (id: string, status: 'approved' | 'rejected') => {
    const reviewNotes = window.prompt(`Optional note for ${status} leave:`) || '';
    setBusyId(id);
    try {
      const res = await fetch('/api/manager/hr', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'review_leave', id, status, reviewNotes }),
      });
      const json = await res.json();
      if (!res.ok) {
        onNotify(json.error || 'Failed to review leave request.', true);
        return;
      }
      onNotify(`Leave request ${status}.`);
      onChanged();
    } finally {
      setBusyId(null);
    }
  };

  const approvePayroll = async (id: string, status: 'approved' | 'paid') => {
    setBusyId(id);
    try {
      const res = await fetch('/api/manager/hr', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'approve_payroll', id, status }),
      });
      const json = await res.json();
      if (!res.ok) {
        onNotify(json.error || 'Failed to approve payroll run.', true);
        return;
      }
      onNotify(`Payroll run marked ${status}.`);
      onChanged();
    } finally {
      setBusyId(null);
    }
  };

  const subTabs = [
    { id: 'damaged', label: `Damaged & Expired (${damagedGoods?.summary?.totalPending ?? 0})` },
    { id: 'expenses', label: `Expenses (${pendingExpenses.length})` },
    { id: 'procurement', label: `Purchase Requests (${pendingPurchaseRequests.length})` },
    { id: 'hr', label: `HR Leave & Payroll (${pendingLeaveRequests.length + draftPayrollRuns.length})` },
    { id: 'general', label: 'Staff Overrides & Refunds' },
    { id: 'maintenance', label: 'Maintenance Budgets' },
  ] as const;

  return (
    <div className="space-y-5">
      <div className="rounded-2xl border border-sky-500/30 bg-sky-500/5 p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 text-xs">
          <ShieldCheck className="w-5 h-5 text-sky-400 shrink-0" />
          <div>
            <div className="font-bold text-sm">CEO Governance &amp; Executive Approval Centre</div>
            <div className="text-[var(--text-secondary)]">
              Review and authorize requests across Damaged Stock, Expenses, Procurement, HR Leave/Payroll, Refunds, and Maintenance without executing front-desk operations directly.
            </div>
          </div>
        </div>
      </div>

      <div className="flex flex-wrap gap-2 text-xs">
        {subTabs.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => setSection(t.id)}
            className={`px-3 py-2 rounded-xl border font-medium ${
              section === t.id
                ? 'border-sky-500 bg-sky-500/15 text-sky-300'
                : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {section === 'damaged' && (
        <DamagedGoodsApprovalPanel
          reports={damagedGoods?.reports || []}
          summary={damagedGoods?.summary}
          currency={currency}
          onChanged={onChanged}
          onNotify={onNotify}
        />
      )}

      {section === 'expenses' && (
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 text-xs">
          <h3 className="text-sm font-semibold">Pending Expense Approvals ({pendingExpenses.length})</h3>
          {pendingExpenses.length === 0 ? (
            <div className="py-6 text-center text-[var(--text-secondary)]">No pending operating expense approvals.</div>
          ) : (
            <div className="space-y-2.5">
              {pendingExpenses.map((ex) => (
                <div
                  key={String(ex.id)}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3 flex flex-wrap items-center justify-between gap-3"
                >
                  <div>
                    <div className="font-semibold">
                      {String(ex.category)} — {String(ex.description)}
                    </div>
                    <div className="text-[11px] text-[var(--text-secondary)]">
                      {String(ex.branch_name || '')} • Recorded by {String(ex.recorded_by_name || 'Staff')} •{' '}
                      {String(ex.expense_date || '')}
                    </div>
                  </div>
                  <div className="flex items-center gap-3">
                    <span className="font-bold text-amber-300">{formatMoney(Number(ex.amount || 0), currency)}</span>
                    <button
                      type="button"
                      disabled={busyId === String(ex.id)}
                      onClick={() => reviewExpense(String(ex.id), 'approved')}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-emerald-600 text-white font-semibold"
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" /> Approve
                    </button>
                    <button
                      type="button"
                      disabled={busyId === String(ex.id)}
                      onClick={() => reviewExpense(String(ex.id), 'rejected')}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-rose-600 text-white font-semibold"
                    >
                      <XCircle className="w-3.5 h-3.5" /> Reject
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {section === 'procurement' && (
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 text-xs">
          <h3 className="text-sm font-semibold">Pending Purchase Requests ({pendingPurchaseRequests.length})</h3>
          {pendingPurchaseRequests.length === 0 ? (
            <div className="py-6 text-center text-[var(--text-secondary)]">No pending purchase requests.</div>
          ) : (
            <div className="space-y-2.5">
              {pendingPurchaseRequests.map((pr) => (
                <div
                  key={String(pr.id)}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3 flex flex-wrap items-center justify-between gap-3"
                >
                  <div>
                    <div className="font-semibold">
                      <span className="font-mono text-sky-300 mr-2">{String(pr.request_ref || '')}</span>
                      {String(pr.title || '')}
                    </div>
                    <div className="text-[11px] text-[var(--text-secondary)]">
                      {String(pr.branch_name || '')} • Requested by {String(pr.requested_by_name || 'Staff')}
                    </div>
                  </div>
                  <div className="flex items-center gap-3">
                    <span className="font-bold text-amber-300">{formatMoney(Number(pr.estimated_total || 0), currency)}</span>
                    <button
                      type="button"
                      disabled={busyId === String(pr.id)}
                      onClick={() => reviewPurchaseRequest(String(pr.id), 'approved')}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-emerald-600 text-white font-semibold"
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" /> Approve
                    </button>
                    <button
                      type="button"
                      disabled={busyId === String(pr.id)}
                      onClick={() => reviewPurchaseRequest(String(pr.id), 'rejected')}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-rose-600 text-white font-semibold"
                    >
                      <XCircle className="w-3.5 h-3.5" /> Reject
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {section === 'hr' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5 text-xs">
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
            <h3 className="text-sm font-semibold">Pending Leave Requests ({pendingLeaveRequests.length})</h3>
            {pendingLeaveRequests.length === 0 ? (
              <div className="py-6 text-center text-[var(--text-secondary)]">No pending leave requests.</div>
            ) : (
              pendingLeaveRequests.map((lr) => (
                <div key={String(lr.id)} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold">{String(lr.employee_name || '')}</span>
                    <span className="capitalize px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-300 text-[10px]">
                      {String(lr.leave_type)}
                    </span>
                  </div>
                  <div className="text-[11px] text-[var(--text-secondary)]">
                    {String(lr.start_date)} → {String(lr.end_date)} • {String(lr.branch_name || '')}
                  </div>
                  <div className="text-[11px]">{String(lr.reason || '')}</div>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      disabled={busyId === String(lr.id)}
                      onClick={() => reviewLeave(String(lr.id), 'approved')}
                      className="px-2.5 py-1 rounded-lg bg-emerald-600 text-white font-semibold"
                    >
                      Approve
                    </button>
                    <button
                      type="button"
                      disabled={busyId === String(lr.id)}
                      onClick={() => reviewLeave(String(lr.id), 'rejected')}
                      className="px-2.5 py-1 rounded-lg bg-rose-600 text-white font-semibold"
                    >
                      Reject
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>

          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
            <h3 className="text-sm font-semibold">Draft Payroll Runs ({draftPayrollRuns.length})</h3>
            {draftPayrollRuns.length === 0 ? (
              <div className="py-6 text-center text-[var(--text-secondary)]">No draft payroll runs awaiting approval.</div>
            ) : (
              draftPayrollRuns.map((pr) => (
                <div key={String(pr.id)} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3 flex items-center justify-between gap-2">
                  <div>
                    <div className="font-semibold">
                      <ClipboardCheck className="w-3.5 h-3.5 inline mr-1 text-sky-400" />
                      {String(pr.period_label || pr.payroll_ref)}
                    </div>
                    <div className="text-[11px] text-[var(--text-secondary)]">
                      {String(pr.branch_name || 'Company-wide')} • Net: {formatMoney(Number(pr.total_net || 0), String(pr.currency || currency))}
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={busyId === String(pr.id)}
                    onClick={() => approvePayroll(String(pr.id), 'approved')}
                    className="px-3 py-1.5 rounded-lg bg-emerald-600 text-white font-semibold"
                  >
                    Approve Payroll
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {section === 'general' && <ApprovalsManagerPanel currency={currency} branchId={branchId} onChanged={onChanged} />}
      {section === 'maintenance' && <CeoMaintenancePanel currency={currency} branchId={branchId} onChanged={onChanged} />}
    </div>
  );
}
