'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  DollarSign,
  FileText,
  Lock,
  MessageSquare,
  Paperclip,
  Plus,
  Receipt,
  ShieldAlert,
  Upload,
  Wrench,
  XCircle,
} from 'lucide-react';
import { formatMoney, MAX_FILE_UPLOAD_LABEL, validateClientUploadFiles } from '@/lib/utils/format';

interface MaintenanceAttachment {
  id: string;
  attachment_type: string;
  file_name: string;
  mime_type: string;
  file_size_bytes: number;
  uploaded_by_name: string;
  notes: string;
  created_at: string;
  downloadUrl: string;
}

interface MaintenanceExpense {
  id: string;
  description: string;
  vendor_name: string;
  invoice_ref: string;
  amount: number;
  payment_method: string;
  expense_date: string;
  recorded_by_name: string;
  created_at: string;
}

interface MaintenanceEvent {
  id: string;
  event_type: string;
  actor_name: string;
  actor_role: string;
  summary: string;
  created_at: string;
}

export interface MaintenanceRequestRecord {
  id: string;
  ticket_ref: string;
  branch_id: string;
  branch_name: string;
  department_id: string | null;
  department_name: string | null;
  room_id: string | null;
  room_number: string | null;
  asset_type: string;
  equipment_name: string;
  title: string;
  description: string;
  urgency: 'low' | 'normal' | 'high' | 'critical';
  status: 'open' | 'in_progress' | 'resolved' | 'closed';
  approval_status:
    | 'pending_ceo_approval'
    | 'info_requested'
    | 'approved'
    | 'rejected'
    | 'budget_revision_requested';
  reported_by_name: string;
  assigned_to: string;
  estimated_cost: number;
  approved_budget: number;
  actual_cost_spent: number;
  remaining_budget: number;
  vendor_name: string;
  quotation_ref: string;
  ceo_decision_by_name: string;
  ceo_decision_at: string | null;
  ceo_comments: string;
  info_request_note: string;
  info_response_note: string;
  revised_budget_requested: number | null;
  revised_budget_reason: string;
  completion_notes: string;
  resolved_at: string | null;
  created_at: string;
  attachments: MaintenanceAttachment[];
  expenses: MaintenanceExpense[];
  events: MaintenanceEvent[];
}

interface MaintenanceSummary {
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
}

export function ManagerMaintenancePanel({
  currency,
  branchId,
  onChanged,
}: {
  currency: string;
  branchId?: string;
  onChanged?: () => void;
}) {
  const [requests, setRequests] = useState<MaintenanceRequestRecord[]>([]);
  const [summary, setSummary] = useState<MaintenanceSummary | null>(null);
  const [branches, setBranches] = useState<Array<{ id: string; name: string }>>([]);
  const [departments, setDepartments] = useState<Array<{ id: string; branch_id: string; name: string; type: string }>>([]);
  const [rooms, setRooms] = useState<Array<{ id: string; branch_id: string; room_number: string; status: string }>>([]);
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState('');
  const [msgErr, setMsgErr] = useState(false);

  const [approvalFilter, setApprovalFilter] = useState('');
  const [urgencyFilter, setUrgencyFilter] = useState('');

  // New maintenance submission form
  const [form, setForm] = useState({
    branchId: '',
    departmentId: '',
    assetType: 'facility',
    roomId: '',
    equipmentName: '',
    title: '',
    description: '',
    urgency: 'normal',
    estimatedCost: '',
    vendorName: '',
    quotationRef: '',
  });
  const [mediaFiles, setMediaFiles] = useState<File[]>([]);
  const [quotationFile, setQuotationFile] = useState<File | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // Per-request action state
  const [activeId, setActiveId] = useState<string | null>(null);
  const [infoNote, setInfoNote] = useState<Record<string, string>>({});
  const [infoCost, setInfoCost] = useState<Record<string, string>>({});
  const [expenseForm, setExpenseForm] = useState<Record<string, { amount: string; description: string; method: string; invoiceRef: string }>>({});
  const [budgetRevForm, setBudgetRevForm] = useState<Record<string, { amount: string; reason: string }>>({});
  const [completionForm, setCompletionForm] = useState<Record<string, string>>({});
  const [extraFileType, setExtraFileType] = useState<Record<string, string>>({});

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
      const res = await fetch(`/api/manager/maintenance?${qs.toString()}`);
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        flash(j.error || 'Could not load maintenance requests.', true);
        return;
      }
      const data = await res.json();
      setRequests((data.requests || []) as MaintenanceRequestRecord[]);
      setSummary((data.summary || null) as MaintenanceSummary | null);
      const brs = (data.branches || []) as Array<{ id: string; name: string }>;
      setBranches(brs);
      setDepartments((data.departments || []) as Array<{ id: string; branch_id: string; name: string; type: string }>);
      setRooms((data.rooms || []) as Array<{ id: string; branch_id: string; room_number: string; status: string }>);
      setForm((prev) => ({
        ...prev,
        branchId: prev.branchId && brs.some((b) => b.id === prev.branchId) ? prev.branchId : branchId || brs[0]?.id || '',
      }));
    } catch {
      flash('Network error loading maintenance requests.', true);
    } finally {
      setLoading(false);
    }
  }, [branchId, approvalFilter, urgencyFilter]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const branchDepts = useMemo(
    () => departments.filter((d) => !form.branchId || d.branch_id === form.branchId),
    [departments, form.branchId]
  );
  const branchRooms = useMemo(
    () => rooms.filter((r) => !form.branchId || r.branch_id === form.branchId),
    [rooms, form.branchId]
  );

  const handleSubmitRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    const filesToUpload = [...mediaFiles, ...(quotationFile ? [quotationFile] : [])];
    if (filesToUpload.length > 0) {
      const validationError = validateClientUploadFiles(filesToUpload, { allowPdf: true });
      if (validationError) {
        flash(validationError, true);
        return;
      }
    }
    setSubmitting(true);
    try {
      const fd = new FormData();
      fd.set('action', 'create');
      fd.set('branchId', form.branchId);
      if (form.departmentId) fd.set('departmentId', form.departmentId);
      fd.set('assetType', form.assetType);
      if (form.assetType === 'room' && form.roomId) fd.set('roomId', form.roomId);
      fd.set('equipmentName', form.equipmentName);
      fd.set('title', form.title);
      fd.set('description', form.description);
      fd.set('urgency', form.urgency);
      fd.set('estimatedCost', form.estimatedCost || '0');
      fd.set('vendorName', form.vendorName);
      fd.set('quotationRef', form.quotationRef);
      fd.set('attachmentType', 'photo');
      for (const f of mediaFiles) {
        fd.append('files', f);
      }
      if (quotationFile) {
        fd.append('quotationFile', quotationFile);
      }

      const res = await fetch('/api/manager/maintenance', { method: 'POST', body: fd });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        flash(json.error || 'Failed to submit maintenance request.', true);
        return;
      }
      flash(`Maintenance request ${json.ticketRef} submitted for mandatory CEO approval.`);
      setForm((prev) => ({
        ...prev,
        roomId: '',
        equipmentName: '',
        title: '',
        description: '',
        urgency: 'normal',
        estimatedCost: '',
        vendorName: '',
        quotationRef: '',
      }));
      setMediaFiles([]);
      setQuotationFile(null);
      await loadData();
      onChanged?.();
    } catch {
      flash('Network error submitting maintenance request.', true);
    } finally {
      setSubmitting(false);
    }
  };

  const handlePatch = async (
    requestId: string,
    payload: Record<string, unknown>,
    file?: File | null,
    attachmentType = 'document'
  ) => {
    try {
      let res: Response;
      if (file) {
        const fd = new FormData();
        fd.set('id', requestId);
        Object.entries(payload).forEach(([k, v]) => {
          if (v !== undefined && v !== null) fd.set(k, String(v));
        });
        fd.set('attachmentType', attachmentType);
        fd.append('file', file);
        res = await fetch('/api/manager/maintenance', { method: 'PATCH', body: fd });
      } else {
        res = await fetch('/api/manager/maintenance', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: requestId, ...payload }),
        });
      }
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        flash(json.error || 'Action failed.', true);
        return;
      }
      flash('Maintenance record updated.');
      await loadData();
      onChanged?.();
    } catch {
      flash('Network error updating maintenance request.', true);
    }
  };

  const handleUploadExtraFile = async (requestId: string, file: File) => {
    const validationError = validateClientUploadFiles([file], { allowPdf: true });
    if (validationError) {
      flash(validationError, true);
      return;
    }
    const type = extraFileType[requestId] || 'photo';
    const fd = new FormData();
    fd.set('action', 'upload_attachment');
    fd.set('requestId', requestId);
    fd.set('attachmentType', type);
    fd.append('file', file);
    const res = await fetch('/api/manager/maintenance', { method: 'POST', body: fd });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      flash(json.error || 'Could not upload file.', true);
      return;
    }
    flash(`Uploaded ${file.name}.`);
    await loadData();
  };

  const approvalBadge = (status: string) => {
    if (status === 'approved') return 'bg-emerald-500/15 text-emerald-400 border-emerald-500/40';
    if (status === 'rejected') return 'bg-rose-500/15 text-rose-400 border-rose-500/40';
    if (status === 'info_requested') return 'bg-amber-500/15 text-amber-300 border-amber-500/40';
    if (status === 'budget_revision_requested') return 'bg-purple-500/15 text-purple-300 border-purple-500/40';
    return 'bg-sky-500/15 text-sky-400 border-sky-500/40';
  };

  const urgencyBadge = (u: string) => {
    if (u === 'critical') return 'bg-rose-600 text-white';
    if (u === 'high') return 'bg-amber-500/20 text-amber-300 border border-amber-500/40';
    if (u === 'low') return 'bg-slate-500/20 text-slate-300';
    return 'bg-sky-500/15 text-sky-300';
  };

  return (
    <div className="space-y-6 text-xs">
      <div className="rounded-2xl border border-amber-500/35 bg-amber-500/10 p-4 flex items-start gap-3">
        <Lock className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
        <div>
          <div className="font-bold text-sm text-amber-300">Mandatory CEO Maintenance Approval Policy</div>
          <p className="text-[var(--text-secondary)] mt-0.5">
            Every maintenance issue must be submitted to the Business Owner / CEO with problem details, urgency, photos or PDF documents (max {MAX_FILE_UPLOAD_LABEL}),
            and vendor quotation or estimated cost. Work execution and maintenance spending are blocked until CEO approval and budget authorization.
          </p>
        </div>
      </div>

      {summary && (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
            <div className="text-[var(--text-secondary)]">Pending CEO Approval</div>
            <div className="text-xl font-bold tabular-nums text-sky-400">{summary.pendingApprovalCount}</div>
          </div>
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
            <div className="text-[var(--text-secondary)]">Info Requested</div>
            <div className="text-xl font-bold tabular-nums text-amber-400">{summary.infoRequestedCount}</div>
          </div>
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
            <div className="text-[var(--text-secondary)]">CEO Approved Active</div>
            <div className="text-xl font-bold tabular-nums text-emerald-400">{summary.approvedActiveCount}</div>
          </div>
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
            <div className="text-[var(--text-secondary)]">Authorized Budget</div>
            <div className="text-lg font-bold tabular-nums">{formatMoney(summary.totalApprovedBudget, currency)}</div>
          </div>
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
            <div className="text-[var(--text-secondary)]">Actual Spent</div>
            <div className="text-lg font-bold tabular-nums text-rose-400">{formatMoney(summary.totalActualSpent, currency)}</div>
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

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* LEFT COLUMN: REPORT MAINTENANCE ISSUE TO CEO */}
        <form
          onSubmit={handleSubmitRequest}
          className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 h-fit"
        >
          <h3 className="text-sm font-bold flex items-center gap-2">
            <Wrench className="w-4 h-4 text-amber-400" /> Report Maintenance to CEO
          </h3>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-1 gap-2.5">
            <div>
              <label className="block text-[var(--text-secondary)] mb-1">Branch *</label>
              <select
                required
                value={form.branchId}
                onChange={(e) => setForm((f) => ({ ...f, branchId: e.target.value, departmentId: '', roomId: '' }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              >
                {branches.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-[var(--text-secondary)] mb-1">Department</label>
              <select
                value={form.departmentId}
                onChange={(e) => setForm((f) => ({ ...f, departmentId: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              >
                <option value="">All / Property-wide</option>
                {branchDepts.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name} ({d.type})
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-[var(--text-secondary)] mb-1">Affected Area Type</label>
              <select
                value={form.assetType}
                onChange={(e) => setForm((f) => ({ ...f, assetType: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              >
                <option value="facility">Building / Facility</option>
                <option value="equipment">Equipment / Appliance</option>
                <option value="room">Hotel Room</option>
                <option value="general">General Property</option>
              </select>
            </div>

            {form.assetType === 'room' ? (
              <div>
                <label className="block text-[var(--text-secondary)] mb-1">Affected Room</label>
                <select
                  value={form.roomId}
                  onChange={(e) => setForm((f) => ({ ...f, roomId: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                >
                  <option value="">Select Room</option>
                  {branchRooms.map((r) => (
                    <option key={r.id} value={r.id}>
                      Room {r.room_number} ({r.status})
                    </option>
                  ))}
                </select>
              </div>
            ) : (
              <div>
                <label className="block text-[var(--text-secondary)] mb-1">Equipment / Affected Facility</label>
                <input
                  placeholder="e.g. Cold Room Compressor, Generator, Pool Pump"
                  value={form.equipmentName}
                  onChange={(e) => setForm((f) => ({ ...f, equipmentName: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
            )}

            <div>
              <label className="block text-[var(--text-secondary)] mb-1">Urgency *</label>
              <select
                value={form.urgency}
                onChange={(e) => setForm((f) => ({ ...f, urgency: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              >
                <option value="low">Low</option>
                <option value="normal">Normal</option>
                <option value="high">High</option>
                <option value="critical">Critical (Emergency Alert to CEO)</option>
              </select>
            </div>
          </div>

          {form.urgency === 'critical' && (
            <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-2.5 text-rose-300 text-[11px] flex items-start gap-2">
              <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
              <span>Critical issues immediately alert the CEO. CEO approval is still mandatory before spending money.</span>
            </div>
          )}

          <div>
            <label className="block text-[var(--text-secondary)] mb-1">Issue Title *</label>
            <input
              required
              placeholder="e.g. Kitchen Walk-In Freezer Fault"
              value={form.title}
              onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
          </div>

          <div>
            <label className="block text-[var(--text-secondary)] mb-1">Problem Description *</label>
            <textarea
              required
              rows={3}
              placeholder="Explain root issue, operational impact, and repair scope..."
              value={form.description}
              onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
          </div>

          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="block text-[var(--text-secondary)] mb-1">Estimated Cost ({currency})</label>
              <input
                type="number"
                min="0"
                step="0.01"
                placeholder="0.00"
                value={form.estimatedCost}
                onChange={(e) => setForm((f) => ({ ...f, estimatedCost: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
            </div>
            <div>
              <label className="block text-[var(--text-secondary)] mb-1">Quotation Ref</label>
              <input
                placeholder="QT-2026-01"
                value={form.quotationRef}
                onChange={(e) => setForm((f) => ({ ...f, quotationRef: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
            </div>
          </div>

          <div>
            <label className="block text-[var(--text-secondary)] mb-1">Proposed Vendor / Technician</label>
            <input
              placeholder="Vendor or contractor name"
              value={form.vendorName}
              onChange={(e) => setForm((f) => ({ ...f, vendorName: e.target.value }))}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
          </div>

          <div>
            <label className="block text-[var(--text-secondary)] mb-1">Photos / Supporting Docs (PNG, JPG, WebP, PDF — max {MAX_FILE_UPLOAD_LABEL})</label>
            <input
              type="file"
              multiple
              accept="image/png,image/jpeg,image/webp,application/pdf"
              onChange={(e) => {
                const picked = Array.from(e.target.files || []);
                const errMsg = validateClientUploadFiles([...picked, ...(quotationFile ? [quotationFile] : [])], { allowPdf: true });
                if (errMsg) {
                  flash(errMsg, true);
                  e.target.value = '';
                  return;
                }
                setMediaFiles(picked);
              }}
              className="w-full text-[11px] file:mr-2 file:rounded-lg file:border-0 file:bg-sky-600 file:px-2.5 file:py-1 file:text-white"
            />
            {mediaFiles.length > 0 && (
              <div className="text-[11px] text-sky-400 mt-1">{mediaFiles.length} file(s) attached</div>
            )}
          </div>

          <div>
            <label className="block text-[var(--text-secondary)] mb-1">Vendor Quotation File (PDF / Image — max {MAX_FILE_UPLOAD_LABEL})</label>
            <input
              type="file"
              accept="application/pdf,image/png,image/jpeg,image/webp"
              onChange={(e) => {
                const picked = e.target.files?.[0] || null;
                if (picked) {
                  const errMsg = validateClientUploadFiles([...mediaFiles, picked], { allowPdf: true });
                  if (errMsg) {
                    flash(errMsg, true);
                    e.target.value = '';
                    return;
                  }
                }
                setQuotationFile(picked);
              }}
              className="w-full text-[11px] file:mr-2 file:rounded-lg file:border-0 file:bg-emerald-600 file:px-2.5 file:py-1 file:text-white"
            />
          </div>

          <button
            type="submit"
            disabled={submitting}
            className="w-full rounded-xl bg-amber-600 hover:bg-amber-500 text-white py-2.5 font-bold disabled:opacity-60"
          >
            {submitting ? 'Submitting to CEO...' : 'Submit Maintenance Request to CEO'}
          </button>
        </form>

        {/* RIGHT 2 COLUMNS: REQUEST TRACKER & EXECUTION */}
        <div className="lg:col-span-2 space-y-4">
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-bold">Maintenance Requests ({requests.length})</h3>
            <div className="flex flex-wrap gap-2">
              <select
                value={approvalFilter}
                onChange={(e) => setApprovalFilter(e.target.value)}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5"
              >
                <option value="">All Approval States</option>
                <option value="pending_ceo_approval">Pending CEO Approval</option>
                <option value="info_requested">Info Requested</option>
                <option value="approved">CEO Approved</option>
                <option value="budget_revision_requested">Budget Increase Pending</option>
                <option value="rejected">Rejected</option>
              </select>
              <select
                value={urgencyFilter}
                onChange={(e) => setUrgencyFilter(e.target.value)}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5"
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
              Loading maintenance requests...
            </div>
          ) : requests.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] p-8 text-center text-[var(--text-secondary)]">
              No maintenance requests match the current filter.
            </div>
          ) : (
            <div className="space-y-4">
              {requests.map((r) => {
                const isExpanded = activeId === r.id;
                const expState = expenseForm[r.id] || { amount: '', description: '', method: 'cash', invoiceRef: '' };
                const revState = budgetRevForm[r.id] || { amount: '', reason: '' };
                const spendPct = r.approved_budget > 0 ? Math.min(100, Math.round((r.actual_cost_spent / r.approved_budget) * 100)) : 0;

                return (
                  <div key={r.id} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono font-bold text-sky-400">{r.ticket_ref}</span>
                          <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${urgencyBadge(r.urgency)}`}>
                            {r.urgency}
                          </span>
                          <span className={`px-2 py-0.5 rounded-full border text-[10px] font-bold uppercase ${approvalBadge(r.approval_status)}`}>
                            {r.approval_status.replace(/_/g, ' ')}
                          </span>
                          <span className="px-2 py-0.5 rounded-full bg-[var(--bg-elevated)] text-[10px] font-semibold uppercase">
                            Work: {r.status.replace(/_/g, ' ')}
                          </span>
                        </div>
                        <div className="text-sm font-bold">{r.title}</div>
                        <div className="text-[11px] text-[var(--text-secondary)]">
                          {r.branch_name}
                          {r.department_name ? ` • ${r.department_name}` : ''}
                          {r.room_number ? ` • Room ${r.room_number}` : ''}
                          {r.equipment_name ? ` • ${r.equipment_name}` : ''}
                          {r.vendor_name ? ` • Vendor: ${r.vendor_name}` : ''}
                        </div>
                      </div>

                      <div className="text-right space-y-0.5">
                        <div className="text-[11px] text-[var(--text-secondary)]">
                          Est: <strong>{formatMoney(r.estimated_cost, currency)}</strong>
                        </div>
                        <div className="text-[11px]">
                          CEO Cap:{' '}
                          <strong className={r.approval_status === 'approved' ? 'text-emerald-400' : 'text-amber-400'}>
                            {formatMoney(r.approved_budget, currency)}
                          </strong>
                        </div>
                        <div className="text-[11px] text-[var(--text-secondary)]">
                          Spent: <strong className="text-rose-400">{formatMoney(r.actual_cost_spent, currency)}</strong>
                        </div>
                      </div>
                    </div>

                    <p className="text-[12px] text-[var(--text-secondary)] bg-[var(--bg-app)]/60 rounded-xl p-3">{r.description}</p>

                    {r.approved_budget > 0 && (
                      <div className="space-y-1">
                        <div className="flex justify-between text-[11px] text-[var(--text-secondary)]">
                          <span>Approved Budget Utilization ({spendPct}%)</span>
                          <span>Remaining: {formatMoney(r.remaining_budget, currency)}</span>
                        </div>
                        <div className="h-2 rounded-full bg-[var(--bg-elevated)] overflow-hidden">
                          <div
                            className={`h-full ${spendPct >= 90 ? 'bg-rose-500' : 'bg-emerald-500'}`}
                            style={{ width: `${spendPct}%` }}
                          />
                        </div>
                      </div>
                    )}

                    {(r.ceo_comments || r.info_request_note) && (
                      <div className="rounded-xl border border-sky-500/30 bg-sky-500/10 p-3 text-[11px] space-y-1">
                        <div className="font-bold text-sky-300 flex items-center gap-1.5">
                          <MessageSquare className="w-3.5 h-3.5" /> CEO Feedback {r.ceo_decision_by_name ? `(${r.ceo_decision_by_name})` : ''}
                        </div>
                        {r.info_request_note && <div><strong>Requested Info:</strong> {r.info_request_note}</div>}
                        {r.ceo_comments && <div><strong>Comments:</strong> {r.ceo_comments}</div>}
                      </div>
                    )}

                    {/* Attachments */}
                    <div className="flex flex-wrap items-center gap-2">
                      {r.attachments.map((att) => (
                        <a
                          key={att.id}
                          href={att.downloadUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1 text-[11px] hover:border-sky-500"
                        >
                          <Paperclip className="w-3 h-3 text-sky-400" />
                          <span className="uppercase text-[10px] font-bold text-sky-300">{att.attachment_type.replace(/_/g, ' ')}:</span>
                          <span className="truncate max-w-[140px]">{att.file_name}</span>
                        </a>
                      ))}
                      <div className="flex items-center gap-1.5">
                        <select
                          value={extraFileType[r.id] || 'photo'}
                          onChange={(e) => setExtraFileType((p) => ({ ...p, [r.id]: e.target.value }))}
                          className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-1 text-[11px]"
                        >
                          <option value="photo">Photo</option>
                          <option value="document">Document</option>
                          <option value="quotation">Quotation</option>
                          <option value="invoice">Invoice</option>
                          <option value="receipt">Receipt</option>
                          <option value="completion_report">Completion Report</option>
                        </select>
                        <label className="cursor-pointer inline-flex items-center gap-1 rounded-lg border border-sky-500/40 bg-sky-500/10 px-2.5 py-1 text-[11px] text-sky-300 font-semibold">
                          <Upload className="w-3 h-3" /> Attach File (max {MAX_FILE_UPLOAD_LABEL})
                          <input
                            type="file"
                            className="hidden"
                            accept="image/png,image/jpeg,image/webp,application/pdf"
                            onChange={(e) => {
                              const file = e.target.files?.[0];
                              if (file) handleUploadExtraFile(r.id, file);
                              e.target.value = '';
                            }}
                          />
                        </label>
                      </div>
                    </div>

                    {/* Info requested response */}
                    {r.approval_status === 'info_requested' && (
                      <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 space-y-2">
                        <div className="font-bold text-amber-300">Provide Requested Info & Resubmit for CEO Approval</div>
                        <textarea
                          rows={2}
                          placeholder="Provide clarification or revised quotation details..."
                          value={infoNote[r.id] || ''}
                          onChange={(e) => setInfoNote((p) => ({ ...p, [r.id]: e.target.value }))}
                          className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                        />
                        <div className="flex flex-wrap gap-2">
                          <input
                            type="number"
                            min="0"
                            step="0.01"
                            placeholder={`Updated Est. Cost (${r.estimated_cost})`}
                            value={infoCost[r.id] ?? ''}
                            onChange={(e) => setInfoCost((p) => ({ ...p, [r.id]: e.target.value }))}
                            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-1.5"
                          />
                          <button
                            type="button"
                            onClick={() =>
                              handlePatch(r.id, {
                                action: 'submit_info',
                                infoResponseNote: infoNote[r.id] || '',
                                estimatedCost: infoCost[r.id] ? Number(infoCost[r.id]) : undefined,
                              })
                            }
                            className="rounded-xl bg-amber-500 text-slate-950 font-bold px-3 py-1.5"
                          >
                            Resubmit to CEO
                          </button>
                        </div>
                      </div>
                    )}

                    {/* Locked state indicator */}
                    {r.approval_status !== 'approved' && r.approval_status !== 'info_requested' && (
                      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 px-3 py-2 flex items-center gap-2 text-[11px] text-[var(--text-secondary)]">
                        <Lock className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                        <span>
                          {r.approval_status === 'rejected'
                            ? 'This maintenance request was rejected by the CEO. No work or spending is permitted.'
                            : 'Execution, vendor expenditure, and completion are locked until the CEO approves this request.'}
                        </span>
                      </div>
                    )}

                    {/* Approved execution controls */}
                    {r.approval_status === 'approved' && (
                      <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-[var(--border-subtle)]">
                        <div className="flex flex-wrap gap-2">
                          {r.status === 'open' && (
                            <button
                              type="button"
                              onClick={() => handlePatch(r.id, { action: 'start_work' })}
                              className="rounded-xl bg-sky-600 text-white px-3 py-1.5 font-semibold"
                            >
                              Start Authorized Work
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => setActiveId(isExpanded ? null : r.id)}
                            className="rounded-xl border border-[var(--border-subtle)] px-3 py-1.5 font-semibold hover:bg-[var(--bg-elevated)]"
                          >
                            {isExpanded ? 'Hide Expense & Completion Tools' : 'Manage Spend / Budget / Completion'}
                          </button>
                        </div>
                        <span className="text-[11px] text-[var(--text-secondary)]">
                          {r.expenses.length} recorded expense(s) • {r.events.length} timeline event(s)
                        </span>
                      </div>
                    )}

                    {r.approval_status === 'approved' && isExpanded && (
                      <div className="space-y-4 pt-2 border-t border-[var(--border-subtle)]">
                        {r.status !== 'resolved' && r.status !== 'closed' && (
                          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                            {/* Record expenditure within CEO budget */}
                            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3 space-y-2">
                              <div className="font-bold flex items-center gap-1.5 text-emerald-400">
                                <Receipt className="w-3.5 h-3.5" /> Record Expense (Max Remaining: {formatMoney(r.remaining_budget, currency)})
                              </div>
                              <input
                                placeholder="Invoice / Work Description"
                                value={expState.description}
                                onChange={(e) =>
                                  setExpenseForm((p) => ({ ...p, [r.id]: { ...expState, description: e.target.value } }))
                                }
                                className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5"
                              />
                              <div className="grid grid-cols-2 gap-2">
                                <input
                                  type="number"
                                  min="0.01"
                                  step="0.01"
                                  placeholder="Amount"
                                  value={expState.amount}
                                  onChange={(e) =>
                                    setExpenseForm((p) => ({ ...p, [r.id]: { ...expState, amount: e.target.value } }))
                                  }
                                  className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5"
                                />
                                <input
                                  placeholder="Invoice / Receipt Ref"
                                  value={expState.invoiceRef}
                                  onChange={(e) =>
                                    setExpenseForm((p) => ({ ...p, [r.id]: { ...expState, invoiceRef: e.target.value } }))
                                  }
                                  className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5"
                                />
                              </div>
                              <button
                                type="button"
                                onClick={() =>
                                  handlePatch(r.id, {
                                    action: 'record_expense',
                                    expenseAmount: Number(expState.amount || 0),
                                    expenseDescription: expState.description,
                                    expensePaymentMethod: expState.method,
                                    expenseInvoiceRef: expState.invoiceRef,
                                  })
                                }
                                className="w-full rounded-lg bg-emerald-600 text-white py-1.5 font-semibold"
                              >
                                Record Approved Expense
                              </button>
                            </div>

                            {/* Request CEO Budget Increase */}
                            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3 space-y-2">
                              <div className="font-bold flex items-center gap-1.5 text-purple-300">
                                <DollarSign className="w-3.5 h-3.5" /> Request CEO Budget Increase
                              </div>
                              <input
                                type="number"
                                min={r.approved_budget + 1}
                                step="0.01"
                                placeholder={`New Total Budget (> ${r.approved_budget})`}
                                value={revState.amount}
                                onChange={(e) =>
                                  setBudgetRevForm((p) => ({ ...p, [r.id]: { ...revState, amount: e.target.value } }))
                                }
                                className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5"
                              />
                              <input
                                placeholder="Why extra budget is needed..."
                                value={revState.reason}
                                onChange={(e) =>
                                  setBudgetRevForm((p) => ({ ...p, [r.id]: { ...revState, reason: e.target.value } }))
                                }
                                className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5"
                              />
                              <button
                                type="button"
                                onClick={() =>
                                  handlePatch(r.id, {
                                    action: 'request_budget_increase',
                                    revisedBudgetRequested: Number(revState.amount || 0),
                                    revisedBudgetReason: revState.reason,
                                  })
                                }
                                className="w-full rounded-lg bg-purple-600 text-white py-1.5 font-semibold"
                              >
                                Submit Budget Increase to CEO
                              </button>
                            </div>
                          </div>
                        )}

                        {r.status !== 'resolved' && r.status !== 'closed' && (
                          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3 space-y-2">
                            <div className="font-bold flex items-center gap-1.5 text-sky-400">
                              <CheckCircle2 className="w-3.5 h-3.5" /> Complete Work &amp; Submit Completion Summary
                            </div>
                            <textarea
                              rows={2}
                              placeholder="Summarize repairs performed, tested outcome, and final handover..."
                              value={completionForm[r.id] || ''}
                              onChange={(e) => setCompletionForm((p) => ({ ...p, [r.id]: e.target.value }))}
                              className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5"
                            />
                            <button
                              type="button"
                              onClick={() =>
                                handlePatch(r.id, {
                                  action: 'complete_work',
                                  completionNotes: completionForm[r.id] || '',
                                })
                              }
                              className="rounded-lg bg-sky-600 text-white px-4 py-1.5 font-semibold"
                            >
                              Mark Maintenance Completed
                            </button>
                          </div>
                        )}

                        {r.expenses.length > 0 && (
                          <div className="space-y-1">
                            <div className="font-semibold text-[var(--text-secondary)]">Recorded Expenditure</div>
                            {r.expenses.map((ex) => (
                              <div key={ex.id} className="flex justify-between rounded-lg bg-[var(--bg-app)] px-3 py-1.5">
                                <span>
                                  {ex.expense_date} • {ex.description} {ex.invoice_ref ? `(Ref: ${ex.invoice_ref})` : ''}
                                </span>
                                <span className="font-bold text-rose-400">{formatMoney(ex.amount, currency)}</span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
