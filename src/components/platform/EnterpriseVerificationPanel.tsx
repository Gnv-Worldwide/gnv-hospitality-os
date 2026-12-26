'use client';

import React, { useCallback, useEffect, useState } from 'react';
import {
  Building2,
  CheckCircle2,
  Download,
  FileCheck2,
  FileUp,
  History,
  Search,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from 'lucide-react';

interface EnterpriseVerificationPanelProps {
  selfMode?: boolean;
  businessId?: string;
  canVerify?: boolean;
  onNotify?: (msg: string, isError?: boolean) => void;
}

const VERIF_STATUS_BADGES: Record<string, string> = {
  verified: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
  submitted: 'bg-sky-500/15 text-sky-300 border-sky-500/30',
  under_review: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
  additional_info_required: 'bg-orange-500/15 text-orange-300 border-orange-500/30',
  rejected: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
  pending: 'bg-slate-500/15 text-slate-300 border-slate-500/30',
  unverified: 'bg-slate-500/15 text-slate-300 border-slate-500/30',
};

export function EnterpriseVerificationPanel({
  selfMode = false,
  businessId: initialBizId,
  canVerify = false,
  onNotify,
}: EnterpriseVerificationPanelProps) {
  const [directory, setDirectory] = useState<Array<Record<string, unknown>>>([]);
  const [selectedBizId, setSelectedBizId] = useState<string>(initialBizId || '');
  const [detail, setDetail] = useState<Record<string, unknown> | null>(null);
  const [filters, setFilters] = useState({
    q: '',
    category: 'all',
    verificationStatus: 'all',
    businessStatus: 'all',
    includeArchived: false,
    page: 1,
  });
  const [pagination, setPagination] = useState({ page: 1, totalPages: 1, total: 0 });
  const [loadingList, setLoadingList] = useState(false);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [busy, setBusy] = useState(false);

  // KYC form states
  const [kycForm, setKycForm] = useState({
    registeredName: '',
    tradingName: '',
    registrationNumber: '',
    taxId: '',
    phone: '',
    email: '',
    website: '',
    address: '',
    country: '',
    timezone: '',
    submitForReview: true,
  });

  // Document upload form
  const [docType, setDocType] = useState('cac_certificate');
  const [docTitle, setDocTitle] = useState('');
  const [docFile, setDocFile] = useState<File | null>(null);

  // Reviewer decision form
  const [decisionStatus, setDecisionStatus] = useState('verified');
  const [decisionPublish, setDecisionPublish] = useState(true);
  const [decisionReason, setDecisionReason] = useState('');
  const [decisionNotes, setDecisionNotes] = useState('');
  const [checklist, setChecklist] = useState<Record<string, boolean>>({
    cacVerified: false,
    taxVerified: false,
    directorIdVerified: false,
    addressVerified: false,
  });

  const notify = (msg: string, isErr = false) => {
    if (onNotify) onNotify(msg, isErr);
  };

  const loadDirectory = useCallback(async () => {
    if (selfMode) return;
    setLoadingList(true);
    try {
      const qs = new URLSearchParams({
        q: filters.q,
        category: filters.category,
        verificationStatus: filters.verificationStatus,
        businessStatus: filters.businessStatus,
        includeArchived: String(filters.includeArchived),
        page: String(filters.page),
        pageSize: '20',
      });
      const res = await fetch(`/api/super-admin/verification?${qs.toString()}`, { cache: 'no-store' });
      const json = await res.json();
      if (!res.ok) {
        notify(json.error || 'Could not load enterprise business directory.', true);
        return;
      }
      const list = Array.isArray(json.businesses) ? json.businesses : [];
      setDirectory(list);
      setPagination(json.pagination || { page: 1, totalPages: 1, total: list.length });
      if (!selectedBizId && list.length > 0) {
        setSelectedBizId(String(list[0].id));
      }
    } finally {
      setLoadingList(false);
    }
  }, [filters, selfMode, selectedBizId]);

  const loadDetail = useCallback(async (targetId?: string) => {
    const idToFetch = selfMode ? '' : targetId || selectedBizId;
    if (!selfMode && !idToFetch) return;
    setLoadingDetail(true);
    try {
      const url = selfMode
        ? '/api/super-admin/verification'
        : `/api/super-admin/verification?businessId=${encodeURIComponent(idToFetch)}`;
      const res = await fetch(url, { cache: 'no-store' });
      const json = await res.json();
      if (!res.ok) {
        notify(json.error || 'Failed to load business verification packet.', true);
        return;
      }
      setDetail(json);
      const b = (json.business || {}) as Record<string, unknown>;
      setKycForm({
        registeredName: String(b.registered_name || b.name || ''),
        tradingName: String(b.trading_name || b.name || ''),
        registrationNumber: String(b.registration_number || ''),
        taxId: String(b.tax_id || ''),
        phone: String(b.contact_phone || ''),
        email: String(b.contact_email || ''),
        website: String(b.website || ''),
        address: '',
        country: '',
        timezone: String(b.timezone || 'Africa/Lagos'),
        submitForReview: true,
      });
      setChecklist(
        (b.verificationChecklist as Record<string, boolean>) || {
          cacVerified: false,
          taxVerified: false,
          directorIdVerified: false,
          addressVerified: false,
        }
      );
      setDecisionPublish(Number(b.is_marketplace_published ?? 1) === 1);
    } finally {
      setLoadingDetail(false);
    }
  }, [selfMode, selectedBizId]);

  useEffect(() => {
    loadDirectory();
  }, [loadDirectory]);

  useEffect(() => {
    if (selfMode || selectedBizId) {
      loadDetail(selectedBizId);
    }
  }, [selfMode, selectedBizId, loadDetail]);

  const handleSaveKyc = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const bizObj = (detail?.business || {}) as Record<string, unknown>;
      const res = await fetch('/api/super-admin/verification', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'update_kyc_profile',
          businessId: selfMode ? undefined : String(bizObj.id || selectedBizId),
          ...kycForm,
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        notify(json.error || 'Could not update KYC profile.', true);
        return;
      }
      notify('Business KYC profile saved and logged.');
      await Promise.all([loadDirectory(), loadDetail(selectedBizId)]);
    } finally {
      setBusy(false);
    }
  };

  const handleUploadDoc = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!docFile) {
      notify('Select a PDF, PNG, JPEG, or WebP document first.', true);
      return;
    }
    if (docFile.size > 4 * 1024 * 1024) {
      notify('Verification document exceeds the 4 MB maximum limit.', true);
      return;
    }
    setBusy(true);
    try {
      const bizObj = (detail?.business || {}) as Record<string, unknown>;
      const fd = new FormData();
      if (!selfMode) fd.set('businessId', String(bizObj.id || selectedBizId));
      fd.set('documentType', docType);
      fd.set('documentTitle', docTitle || docType.replace(/_/g, ' '));
      fd.set('file', docFile);

      const res = await fetch('/api/super-admin/verification', { method: 'POST', body: fd });
      const json = await res.json();
      if (!res.ok) {
        notify(json.error || 'Verification document upload failed.', true);
        return;
      }
      setDocTitle('');
      setDocFile(null);
      notify('Encrypted verification document uploaded cleanly.');
      await Promise.all([loadDirectory(), loadDetail(selectedBizId)]);
    } finally {
      setBusy(false);
    }
  };

  const handleReviewDecision = async (e: React.FormEvent) => {
    e.preventDefault();
    const bizObj = (detail?.business || {}) as Record<string, unknown>;
    if (!bizObj.id) return;
    setBusy(true);
    try {
      const res = await fetch('/api/super-admin/verification', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          businessId: String(bizObj.id),
          verificationStatus: decisionStatus,
          isMarketplacePublished: decisionPublish,
          reason: decisionReason,
          notes: decisionNotes,
          checklist,
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        notify(json.error || 'Could not update verification decision.', true);
        return;
      }
      setDecisionReason('');
      setDecisionNotes('');
      notify(`Verification updated to ${decisionStatus}.`);
      await Promise.all([loadDirectory(), loadDetail(String(bizObj.id))]);
    } finally {
      setBusy(false);
    }
  };

  const biz = (detail?.business || null) as Record<string, unknown> | null;
  const docs = (detail?.documents || []) as Array<Record<string, unknown>>;
  const branches = (detail?.branches || []) as Array<Record<string, unknown>>;
  const history = (detail?.history || []) as Array<Record<string, unknown>>;
  const subscription = (detail?.subscription || null) as Record<string, unknown> | null;
  const licence = (detail?.licence || null) as Record<string, unknown> | null;

  return (
    <div className={`grid grid-cols-1 ${selfMode ? '' : 'xl:grid-cols-12'} gap-5 text-xs`}>
      {!selfMode && (
        <div className="xl:col-span-5 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3 h-fit">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-bold flex items-center gap-2">
              <Building2 className="w-4 h-4 text-sky-400" /> Enterprise Directory ({pagination.total})
            </h3>
            <label className="inline-flex items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
              <input
                type="checkbox"
                checked={filters.includeArchived}
                onChange={(e) => setFilters((f) => ({ ...f, includeArchived: e.target.checked, page: 1 }))}
              />
              Archived
            </label>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <div className="relative sm:col-span-2">
              <Search className="w-3.5 h-3.5 text-[var(--text-secondary)] absolute left-3 top-2.5" />
              <input
                value={filters.q}
                onChange={(e) => setFilters((f) => ({ ...f, q: e.target.value, page: 1 }))}
                placeholder="Search business, RC no., or email..."
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] pl-8 pr-3 py-2"
              />
            </div>
            <select
              value={filters.verificationStatus}
              onChange={(e) => setFilters((f) => ({ ...f, verificationStatus: e.target.value, page: 1 }))}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
            >
              <option value="all">All Verification States</option>
              <option value="submitted">Submitted</option>
              <option value="under_review">Under Review</option>
              <option value="additional_info_required">Additional Info Required</option>
              <option value="verified">Verified</option>
              <option value="rejected">Rejected</option>
              <option value="pending">Pending</option>
              <option value="unverified">Unverified</option>
            </select>
            <select
              value={filters.businessStatus}
              onChange={(e) => setFilters((f) => ({ ...f, businessStatus: e.target.value, page: 1 }))}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
            >
              <option value="all">All Lifecycle States</option>
              <option value="active">Active</option>
              <option value="restricted">Restricted</option>
              <option value="suspended">Suspended</option>
              <option value="archived">Archived</option>
            </select>
          </div>

          <div className="space-y-2 max-h-[560px] overflow-y-auto pr-1">
            {loadingList ? (
              <div className="py-6 text-center text-[var(--text-secondary)]">Loading enterprise businesses...</div>
            ) : directory.length === 0 ? (
              <div className="py-6 text-center text-[var(--text-secondary)]">No matching businesses found.</div>
            ) : (
              directory.map((item) => {
                const id = String(item.id);
                const selected = id === selectedBizId;
                const verStatus = String(item.verification_status || 'unverified');
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setSelectedBizId(id)}
                    className={`w-full text-left rounded-xl border p-3 transition ${
                      selected
                        ? 'border-sky-500/60 bg-sky-500/10'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-app)] hover:border-sky-500/30'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="font-bold truncate">{String(item.name)}</div>
                        <div className="text-[11px] text-[var(--text-secondary)] truncate">
                          {String(item.category)} • {Number(item.active_branch_count || 0)} active branches •{' '}
                          {Number(item.document_count || 0)} docs
                        </div>
                      </div>
                      <span
                        className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase ${
                          VERIF_STATUS_BADGES[verStatus] || VERIF_STATUS_BADGES.unverified
                        }`}
                      >
                        {verStatus.replace(/_/g, ' ')}
                      </span>
                    </div>
                    <div className="mt-1.5 flex items-center justify-between text-[10px] text-[var(--text-secondary)]">
                      <span>Lifecycle: {String(item.status || 'active').toUpperCase()}</span>
                      <span>
                        Plan: {String(item.plan_name || 'Pending')} ({String(item.subscription_status || 'none')})
                      </span>
                    </div>
                  </button>
                );
              })
            )}
          </div>

          {pagination.totalPages > 1 && (
            <div className="flex items-center justify-between pt-2 border-t border-[var(--border-subtle)] text-[11px]">
              <button
                type="button"
                disabled={pagination.page <= 1}
                onClick={() => setFilters((f) => ({ ...f, page: Math.max(1, f.page - 1) }))}
                className="px-2.5 py-1 rounded-lg border border-[var(--border-subtle)] disabled:opacity-40"
              >
                Previous
              </button>
              <span>
                Page {pagination.page} / {pagination.totalPages}
              </span>
              <button
                type="button"
                disabled={pagination.page >= pagination.totalPages}
                onClick={() => setFilters((f) => ({ ...f, page: f.page + 1 }))}
                className="px-2.5 py-1 rounded-lg border border-[var(--border-subtle)] disabled:opacity-40"
              >
                Next
              </button>
            </div>
          )}
        </div>
      )}

      <div className={`${selfMode ? '' : 'xl:col-span-7'} space-y-4`}>
        {loadingDetail && !biz ? (
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 text-center text-[var(--text-secondary)]">
            Loading verification packet...
          </div>
        ) : !biz ? (
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 text-center text-[var(--text-secondary)]">
            Select a business from the directory to review KYC documents, branches, and verification history.
          </div>
        ) : (
          <>
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h3 className="text-base font-bold flex items-center gap-2">
                    <ShieldCheck className="w-4 h-4 text-sky-400" />
                    {String(biz.name)}
                  </h3>
                  <div className="text-[11px] text-[var(--text-secondary)]">
                    Category: <strong>{String(biz.category)}</strong> • Currency: <strong>{String(biz.currency)}</strong> •
                    Timezone: <strong>{String(biz.timezone)}</strong> • Registered:{' '}
                    {new Date(String(biz.created_at)).toLocaleDateString()}
                  </div>
                  <div className="text-[11px] text-[var(--text-secondary)] mt-0.5">
                    Owner: {String(biz.owner_name || '—')} ({String(biz.owner_email || biz.contact_email || '—')})
                  </div>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <span className="rounded-full border border-[var(--border-subtle)] px-2.5 py-1 text-[10px] font-bold uppercase">
                    Business: {String(biz.status || 'active')}
                  </span>
                  <span
                    className={`rounded-full border px-2.5 py-1 text-[10px] font-bold uppercase ${
                      VERIF_STATUS_BADGES[String(biz.verification_status || 'unverified')] || VERIF_STATUS_BADGES.unverified
                    }`}
                  >
                    Verification: {String(biz.verification_status || 'unverified').replace(/_/g, ' ')}
                  </span>
                  <span className="rounded-full border border-sky-500/30 bg-sky-500/10 text-sky-300 px-2.5 py-1 text-[10px] font-bold uppercase">
                    Sub: {String(subscription?.status || 'none')} {licence?.licence_number ? `• ${String(licence.licence_number)}` : ''}
                  </span>
                </div>
              </div>

              {branches.length > 0 && (
                <div className="border-t border-[var(--border-subtle)] pt-3">
                  <div className="text-[11px] font-bold mb-2">Registered Branches ({branches.length})</div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {branches.map((br) => (
                      <div key={String(br.id)} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] p-2.5">
                        <div className="flex items-center justify-between gap-2 font-semibold">
                          <span className="truncate">
                            {String(br.name)} ({String(br.code)})
                          </span>
                          <span className="text-[10px] uppercase text-sky-300">{String(br.status || 'active')}</span>
                        </div>
                        <div className="text-[10px] text-[var(--text-secondary)] mt-0.5 truncate">
                          Manager: {String(br.manager_name || 'Unassigned')} • {String(br.city || '')}, {String(br.country || '')}
                        </div>
                        <div className="text-[10px] text-[var(--text-secondary)] mt-0.5">
                          Staff: {Number(br.staff_count || 0)} • Orders: {Number(br.orders_count || 0)} • Bookings:{' '}
                          {Number(br.reservations_count || 0)}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Encrypted Verification Documents + Upload */}
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
              <h4 className="text-sm font-bold flex items-center gap-2">
                <FileCheck2 className="w-4 h-4 text-emerald-400" /> Verification &amp; Compliance Documents ({docs.length})
              </h4>

              {docs.length === 0 ? (
                <div className="text-[var(--text-secondary)] py-2">No private KYC documents uploaded yet.</div>
              ) : (
                <div className="space-y-2">
                  {docs.map((d) => (
                    <div
                      key={String(d.id)}
                      className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3 flex flex-wrap items-center justify-between gap-2"
                    >
                      <div className="min-w-0">
                        <div className="font-semibold truncate">
                          {String(d.document_title)} <span className="text-[10px] text-sky-400">({String(d.document_type)})</span>
                        </div>
                        <div className="text-[10px] text-[var(--text-secondary)] truncate">
                          {String(d.original_filename)} • {Math.max(1, Math.round(Number(d.file_size_bytes || 0) / 1024))} KB •
                          Status: <strong>{String(d.status).toUpperCase()}</strong>
                        </div>
                      </div>
                      <a
                        href={`/api/super-admin/verification/documents/${encodeURIComponent(String(d.id))}`}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 rounded-lg border border-sky-500/40 bg-sky-500/10 px-2.5 py-1.5 text-[11px] font-semibold text-sky-300"
                      >
                        <Download className="w-3.5 h-3.5" /> View Private Doc
                      </a>
                    </div>
                  ))}
                </div>
              )}

              {(selfMode || canVerify) && (
                <form onSubmit={handleUploadDoc} className="grid grid-cols-1 sm:grid-cols-4 gap-2 pt-2 border-t border-[var(--border-subtle)]">
                  <select
                    value={docType}
                    onChange={(e) => setDocType(e.target.value)}
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
                  >
                    <option value="cac_certificate">CAC Certificate</option>
                    <option value="tin_certificate">TIN / Tax ID Proof</option>
                    <option value="director_id">Director Government ID</option>
                    <option value="address_proof">Business Address Proof</option>
                    <option value="operating_licence">Operating Licence</option>
                    <option value="other">Other Document</option>
                  </select>
                  <input
                    value={docTitle}
                    onChange={(e) => setDocTitle(e.target.value)}
                    placeholder="Document title..."
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                  />
                  <label className="rounded-xl border border-dashed border-[var(--border-subtle)] px-3 py-2 cursor-pointer flex items-center gap-1.5 truncate">
                    <FileUp className="w-3.5 h-3.5 text-sky-400 shrink-0" />
                    <span className="truncate">{docFile ? docFile.name : 'Choose PDF/Image'}</span>
                    <input
                      type="file"
                      accept="image/png,image/jpeg,image/webp,application/pdf"
                      onChange={(e) => setDocFile(e.target.files?.[0] || null)}
                      className="hidden"
                    />
                  </label>
                  <button
                    type="submit"
                    disabled={busy}
                    className="rounded-xl bg-sky-600 hover:bg-sky-500 text-white px-3 py-2 font-semibold disabled:opacity-50"
                  >
                    Upload Private Doc
                  </button>
                </form>
              )}
            </div>

            {/* KYC Profile Info */}
            {(selfMode || canVerify) && (
              <form onSubmit={handleSaveKyc} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
                <h4 className="text-sm font-bold">Corporate KYC &amp; Registration Profile</h4>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <input
                    value={kycForm.registeredName}
                    onChange={(e) => setKycForm((f) => ({ ...f, registeredName: e.target.value }))}
                    placeholder="Registered Legal Name"
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                  />
                  <input
                    value={kycForm.tradingName}
                    onChange={(e) => setKycForm((f) => ({ ...f, tradingName: e.target.value }))}
                    placeholder="Trading Name"
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                  />
                  <input
                    value={kycForm.registrationNumber}
                    onChange={(e) => setKycForm((f) => ({ ...f, registrationNumber: e.target.value }))}
                    placeholder="CAC / Registration Number (e.g. RC-123456)"
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                  />
                  <input
                    value={kycForm.taxId}
                    onChange={(e) => setKycForm((f) => ({ ...f, taxId: e.target.value }))}
                    placeholder="Tax ID (TIN)"
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                  />
                </div>
                <button
                  type="submit"
                  disabled={busy}
                  className="rounded-xl border border-sky-500/40 bg-sky-500/15 text-sky-200 px-4 py-2 font-semibold"
                >
                  {selfMode ? 'Save & Submit KYC Packet for Review' : 'Update Business KYC Record'}
                </button>
              </form>
            )}

            {/* Reviewer Verification Decision Form */}
            {!selfMode && canVerify && (
              <form onSubmit={handleReviewDecision} className="rounded-2xl border border-emerald-500/30 bg-[var(--bg-surface)] p-5 space-y-3">
                <h4 className="text-sm font-bold flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 text-emerald-400" /> Verification Review &amp; Marketplace Decision
                </h4>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px]">
                  {[
                    ['cacVerified', 'CAC Checked'],
                    ['taxVerified', 'TIN Verified'],
                    ['directorIdVerified', 'Director ID OK'],
                    ['addressVerified', 'Address Proof OK'],
                  ].map(([key, label]) => (
                    <label key={key} className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5">
                      <input
                        type="checkbox"
                        checked={Boolean(checklist[key])}
                        onChange={(e) => setChecklist((c) => ({ ...c, [key]: e.target.checked }))}
                      />
                      <span>{label}</span>
                    </label>
                  ))}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <select
                    value={decisionStatus}
                    onChange={(e) => setDecisionStatus(e.target.value)}
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                  >
                    <option value="under_review">Mark Under Review</option>
                    <option value="additional_info_required">Request Additional Info</option>
                    <option value="verified">Approve Verification (Verified)</option>
                    <option value="rejected">Reject Verification</option>
                  </select>
                  <label className="inline-flex items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2">
                    <input
                      type="checkbox"
                      checked={decisionPublish}
                      onChange={(e) => setDecisionPublish(e.target.checked)}
                    />
                    <span>Publish in Public Marketplace (when Active)</span>
                  </label>
                </div>

                <input
                  value={decisionReason}
                  onChange={(e) => setDecisionReason(e.target.value)}
                  placeholder="Decision / rejection / info-request reason (required for reject or info request)..."
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
                <textarea
                  rows={2}
                  value={decisionNotes}
                  onChange={(e) => setDecisionNotes(e.target.value)}
                  placeholder="Internal review notes..."
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="submit"
                    disabled={busy}
                    className="rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white px-4 py-2 font-bold disabled:opacity-50"
                  >
                    Save Verification Decision
                  </button>
                  {String(biz.status) !== 'active' && (
                    <span className="inline-flex items-center gap-1 text-[11px] text-amber-300">
                      <ShieldAlert className="w-3.5 h-3.5" /> Business is currently {String(biz.status)}; verification will not auto-reactivate lifecycle lock.
                    </span>
                  )}
                </div>
              </form>
            )}

            {/* Verification History */}
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-2.5">
              <h4 className="text-sm font-bold flex items-center gap-2">
                <History className="w-4 h-4 text-sky-400" /> Verification Review History ({history.length})
              </h4>
              {history.length === 0 ? (
                <div className="text-[var(--text-secondary)]">No verification events recorded yet.</div>
              ) : (
                <div className="space-y-1.5 max-h-56 overflow-y-auto">
                  {history.map((h) => (
                    <div key={String(h.id)} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] p-2.5">
                      <div className="flex items-center justify-between gap-2 text-[11px]">
                        <span className="font-semibold">
                          {String(h.previous_status)} → <strong className="text-sky-300">{String(h.new_status)}</strong> ({String(h.action)})
                        </span>
                        <span className="text-[var(--text-secondary)]">{new Date(String(h.created_at)).toLocaleString()}</span>
                      </div>
                      {Boolean(h.reason || h.notes) && (
                        <div className="text-[11px] text-[var(--text-secondary)] mt-0.5">
                          {String(h.reason || h.notes)} — <em>{String(h.actor_name || 'System')}</em>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
