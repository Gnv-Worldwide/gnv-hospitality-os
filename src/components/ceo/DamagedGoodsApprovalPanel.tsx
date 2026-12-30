'use client';

import React, { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Eye,
  PackageX,
  X,
  XCircle,
} from 'lucide-react';
import { formatMoney } from '@/lib/utils/format';

export interface DamagedGoodsReportRow {
  id: string;
  report_ref: string;
  branch_name?: string;
  department_name?: string | null;
  product_name: string;
  product_category?: string;
  unit?: string;
  original_qty: number;
  quantity_damaged: number;
  current_product_qty?: number;
  product_unit_cost?: number;
  damage_reason: string;
  description?: string;
  photos?: string[];
  reported_by_name: string;
  report_date: string;
  status: 'pending' | 'approved' | 'rejected';
  reviewed_by_name?: string | null;
  reviewed_at?: string | null;
  approval_comment?: string | null;
  adjusted_qty?: number | null;
  created_at: string;
}

export interface DamagedGoodsSummary {
  totalPending: number;
  totalApproved: number;
  totalRejected: number;
  totalAffectedQuantity: number;
  departmentBreakdown?: Array<{
    department_id?: string | null;
    department_name: string;
    report_count: number;
    pending_count: number;
    total_qty: number;
  }>;
}

export function DamagedGoodsApprovalPanel({
  reports = [],
  summary,
  currency = 'NGN',
  onChanged,
  onNotify,
}: {
  reports: DamagedGoodsReportRow[];
  summary?: DamagedGoodsSummary;
  currency?: string;
  onChanged: () => void;
  onNotify?: (msg: string, isErr?: boolean) => void;
}) {
  const [statusFilter, setStatusFilter] = useState<'all' | 'pending' | 'approved' | 'rejected'>('pending');
  const [reviewTarget, setReviewTarget] = useState<{
    report: DamagedGoodsReportRow;
    decision: 'approved' | 'rejected';
  } | null>(null);
  const [comment, setComment] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [photoPreviewUrl, setPhotoPreviewUrl] = useState<string | null>(null);

  const filtered = reports.filter((r) => (statusFilter === 'all' ? true : r.status === statusFilter));
  const pendingValue = reports
    .filter((r) => r.status === 'pending')
    .reduce((acc, r) => acc + Number(r.quantity_damaged || 0) * Number(r.product_unit_cost || 0), 0);

  const submitDecision = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reviewTarget) return;
    if (reviewTarget.decision === 'rejected' && !comment.trim()) {
      onNotify?.('A rejection comment is required.', true);
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch('/api/ceo/damaged-goods', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reportId: reviewTarget.report.id,
          decision: reviewTarget.decision,
          approvalComment: comment.trim(),
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        onNotify?.(json.error || 'Failed to review damaged goods report.', true);
        return;
      }
      onNotify?.(
        reviewTarget.decision === 'approved'
          ? `Report ${reviewTarget.report.report_ref} approved — stock deducted (${json.adjustedQty} remaining).`
          : `Report ${reviewTarget.report.report_ref} rejected — stock unchanged.`
      );
      setReviewTarget(null);
      setComment('');
      onChanged();
    } catch {
      onNotify?.('Network error while reviewing damaged goods report.', true);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-base font-bold flex items-center gap-2 uppercase tracking-wide">
            <PackageX className="w-5 h-5 text-amber-400" />
            DAMAGED &amp; EXPIRED GOODS REPORTS
          </h3>
          <p className="text-xs text-[var(--text-secondary)]">
            Staff submissions remain pending without altering inventory until verified and approved by the CEO.
          </p>
        </div>
        <div className="flex gap-1.5 text-xs">
          {(['pending', 'approved', 'rejected', 'all'] as const).map((st) => (
            <button
              key={st}
              type="button"
              onClick={() => setStatusFilter(st)}
              className={`px-3 py-1.5 rounded-xl border capitalize font-medium ${
                statusFilter === st
                  ? 'border-sky-500 bg-sky-500/15 text-sky-300'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]'
              }`}
            >
              {st}
            </button>
          ))}
        </div>
      </div>

      {/* Summary KPIs */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
        <div className="rounded-2xl border border-amber-500/40 bg-[var(--bg-surface)] p-4">
          <div className="text-[11px] text-[var(--text-secondary)]">Pending CEO Review</div>
          <div className="text-xl font-bold text-amber-300 mt-1">{summary?.totalPending ?? 0}</div>
        </div>
        <div className="rounded-2xl border border-emerald-500/30 bg-[var(--bg-surface)] p-4">
          <div className="text-[11px] text-[var(--text-secondary)]">Approved Reports</div>
          <div className="text-xl font-bold text-emerald-400 mt-1">{summary?.totalApproved ?? 0}</div>
        </div>
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
          <div className="text-[11px] text-[var(--text-secondary)]">Total Affected Qty</div>
          <div className="text-xl font-bold mt-1">{Number(summary?.totalAffectedQuantity ?? 0)}</div>
        </div>
        <div className="rounded-2xl border border-rose-500/30 bg-[var(--bg-surface)] p-4">
          <div className="text-[11px] text-[var(--text-secondary)]">Pending At-Risk Value</div>
          <div className="text-xl font-bold text-rose-400 mt-1">{formatMoney(pendingValue, currency)}</div>
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] p-8 text-center text-xs text-[var(--text-secondary)]">
          No {statusFilter === 'all' ? '' : statusFilter} damaged or expired goods reports.
        </div>
      ) : (
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-[var(--border-subtle)] text-[var(--text-secondary)]">
                <th className="py-3 px-4">Ref / Date</th>
                <th className="py-3 px-3">Product &amp; Dept</th>
                <th className="py-3 px-3">Reason</th>
                <th className="py-3 px-3">Qty Change</th>
                <th className="py-3 px-3">Reporter</th>
                <th className="py-3 px-3">Evidence</th>
                <th className="py-3 px-3">Status</th>
                <th className="py-3 px-4 text-right">CEO Action</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((r) => (
                <tr key={r.id} className="border-b border-[var(--border-subtle)]/50 align-top">
                  <td className="py-3 px-4">
                    <div className="font-mono font-bold text-sky-300">{r.report_ref}</div>
                    <div className="text-[11px] text-[var(--text-secondary)]">{r.report_date}</div>
                  </td>
                  <td className="py-3 px-3">
                    <div className="font-semibold">{r.product_name}</div>
                    <div className="text-[11px] text-[var(--text-secondary)]">
                      {r.branch_name || ''} {r.department_name ? `• ${r.department_name}` : ''}
                    </div>
                    {r.description && (
                      <div className="text-[11px] text-[var(--text-secondary)] mt-0.5 max-w-xs">{r.description}</div>
                    )}
                  </td>
                  <td className="py-3 px-3 capitalize">
                    <span className="px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-300 text-[10px] font-semibold">
                      {r.damage_reason}
                    </span>
                  </td>
                  <td className="py-3 px-3 tabular-nums">
                    <div>
                      Damaged: <strong className="text-rose-300">{r.quantity_damaged}</strong> {r.unit || ''}
                    </div>
                    <div className="text-[11px] text-[var(--text-secondary)]">
                      {r.status === 'approved' && r.adjusted_qty != null
                        ? `${r.original_qty} → ${r.adjusted_qty}`
                        : `Current Stock: ${r.current_product_qty ?? r.original_qty}`}
                    </div>
                  </td>
                  <td className="py-3 px-3">{r.reported_by_name}</td>
                  <td className="py-3 px-3">
                    {Array.isArray(r.photos) && r.photos.length > 0 ? (
                      <div className="flex flex-wrap gap-1">
                        {r.photos.map((url, idx) => (
                          <button
                            key={`${r.id}-p-${idx}`}
                            type="button"
                            onClick={() => setPhotoPreviewUrl(url)}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] text-[10px] hover:border-sky-500"
                          >
                            <Eye className="w-3 h-3" /> Photo {idx + 1}
                          </button>
                        ))}
                      </div>
                    ) : (
                      <span className="text-[11px] text-[var(--text-secondary)]">No photo</span>
                    )}
                  </td>
                  <td className="py-3 px-3">
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                        r.status === 'pending'
                          ? 'bg-amber-500/15 text-amber-300'
                          : r.status === 'approved'
                          ? 'bg-emerald-500/15 text-emerald-400'
                          : 'bg-rose-500/15 text-rose-400'
                      }`}
                    >
                      {r.status}
                    </span>
                    {r.approval_comment && (
                      <div className="text-[10px] text-[var(--text-secondary)] mt-1 max-w-[160px]">
                        &ldquo;{r.approval_comment}&rdquo;
                      </div>
                    )}
                  </td>
                  <td className="py-3 px-4 text-right whitespace-nowrap">
                    {r.status === 'pending' ? (
                      <div className="inline-flex gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            setReviewTarget({ report: r, decision: 'approved' });
                            setComment('');
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-semibold"
                        >
                          <CheckCircle2 className="w-3.5 h-3.5" /> Approve
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setReviewTarget({ report: r, decision: 'rejected' });
                            setComment('');
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white font-semibold"
                        >
                          <XCircle className="w-3.5 h-3.5" /> Reject
                        </button>
                      </div>
                    ) : (
                      <span className="text-[11px] text-[var(--text-secondary)]">
                        {r.reviewed_by_name ? `By ${r.reviewed_by_name}` : 'Reviewed'}
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {reviewTarget && (
        <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4">
          <form
            onSubmit={submitDecision}
            className="w-full max-w-md rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4 text-xs"
          >
            <div className="flex items-center justify-between">
              <h4 className="text-sm font-bold flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-amber-400" />
                {reviewTarget.decision === 'approved' ? 'Approve & Deduct Stock' : 'Reject Damage Report'}
              </h4>
              <button type="button" onClick={() => setReviewTarget(null)} className="text-[var(--text-secondary)]">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3 space-y-1">
              <div>
                <strong>{reviewTarget.report.report_ref}</strong> — {reviewTarget.report.product_name}
              </div>
              <div className="text-[var(--text-secondary)]">
                Quantity: {reviewTarget.report.quantity_damaged} {reviewTarget.report.unit || ''} • Reason:{' '}
                <span className="capitalize">{reviewTarget.report.damage_reason}</span>
              </div>
              {reviewTarget.decision === 'approved' ? (
                <div className="text-amber-300">
                  Approving will immediately deduct inventory and record an immutable audit trail entry.
                </div>
              ) : (
                <div className="text-emerald-300">Rejecting leaves stock untouched.</div>
              )}
            </div>
            <div>
              <label className="block text-[var(--text-secondary)] mb-1">
                Approval / Rejection Comment {reviewTarget.decision === 'rejected' ? '*' : '(Optional)'}
              </label>
              <textarea
                rows={3}
                required={reviewTarget.decision === 'rejected'}
                value={comment}
                onChange={(e) => setComment(e.target.value)}
                placeholder="Enter review comment..."
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setReviewTarget(null)}
                className="px-3 py-2 rounded-xl border border-[var(--border-subtle)]"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className={`px-4 py-2 rounded-xl text-white font-semibold disabled:opacity-50 ${
                  reviewTarget.decision === 'approved' ? 'bg-emerald-600' : 'bg-rose-600'
                }`}
              >
                {submitting
                  ? 'Processing...'
                  : reviewTarget.decision === 'approved'
                  ? 'Confirm Approval'
                  : 'Confirm Rejection'}
              </button>
            </div>
          </form>
        </div>
      )}

      {photoPreviewUrl && (
        <div
          className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4"
          onClick={() => setPhotoPreviewUrl(null)}
        >
          <div className="max-w-2xl w-full rounded-2xl bg-[var(--bg-surface)] p-4 space-y-3" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold">Damage Evidence Preview</span>
              <button type="button" onClick={() => setPhotoPreviewUrl(null)}>
                <X className="w-4 h-4" />
              </button>
            </div>
            <img src={photoPreviewUrl} alt="Damaged goods evidence" className="w-full max-h-[70vh] object-contain rounded-xl" />
          </div>
        </div>
      )}
    </div>
  );
}
