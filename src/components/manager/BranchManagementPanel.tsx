'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  Building2,
  CheckCircle2,
  Clock,
  Edit3,
  Eye,
  Layers,
  MapPin,
  PauseCircle,
  Phone,
  PlayCircle,
  Plus,
  Search,
  ShieldAlert,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import { formatMoney } from '@/lib/utils/format';

export interface BranchSummaryItem {
  id: string;
  business_id: string;
  name: string;
  code: string;
  address: string;
  city: string;
  state: string;
  country: string;
  phone: string;
  email: string;
  description: string;
  operating_hours: string;
  closing_time: string;
  timezone: string;
  status: 'active' | 'temporarily_closed' | 'archived';
  is_active: number;
  is_primary: number;
  manager_user_id: string | null;
  manager_name: string | null;
  manager_email: string | null;
  staff_count: number;
  active_department_count: number;
  closed_at: string | null;
  closed_reason: string | null;
  reopened_at: string | null;
  archived_at: string | null;
  archive_reason: string | null;
  created_at: string;
  settings: {
    allowCustomerOrders: boolean;
    allowReservations: boolean;
    allowDelivery: boolean;
    notes?: string;
  };
}

export interface BranchesOverviewMeta {
  totalBranches: number;
  activeBranches: number;
  temporarilyClosedBranches: number;
  archivedBranches: number;
  occupiedSlots: number;
  maxBranches: number;
  availableSlots: number;
  planCode: string;
  planName: string;
}

interface BranchDetailPayload {
  branch: BranchSummaryItem & {
    closed_by_name?: string | null;
    reopened_by_name?: string | null;
    archived_by_name?: string | null;
  };
  staff: Array<{
    id: string;
    user_id: string;
    full_name: string;
    email: string;
    role: string;
    status: string;
    branch_id: string;
    delegated_branches_json: string;
    department_name: string | null;
  }>;
  departments: Array<{
    id: string;
    name: string;
    type: string;
    status: string;
    is_active: number;
  }>;
  summary: {
    rooms_count: number;
    tables_count: number;
    open_orders_count: number;
    active_bookings_count: number;
    total_revenue: number;
    total_expenses: number;
  };
  auditHistory: Array<{
    id: string;
    actor_name: string;
    action: string;
    entity_type: string;
    entity_id: string;
    created_at: string;
  }>;
  eligibility: {
    canEdit: boolean;
    canTemporarilyClose: boolean;
    canReopen: boolean;
    reopenBlockedReason: string | null;
    canArchive: boolean;
    archiveBlockedReason: string | null;
    canDelete: boolean;
    deleteBlockers: Array<{ category: string; table: string; count: number; label: string }>;
  };
}

interface BranchManagementPanelProps {
  currency: string;
  employees: Array<{ user_id: string; full_name: string; role: string; status: string }>;
  canManageBranches: boolean;
  onNavigateTab: (tabId: string) => void;
  onChanged: () => void;
}

export function BranchReopenLimitWarning({
  overview,
}: {
  overview: Pick<BranchesOverviewMeta, 'activeBranches' | 'maxBranches' | 'occupiedSlots' | 'planName'> | null;
}) {
  if (!overview || (overview.activeBranches < overview.maxBranches && overview.occupiedSlots <= overview.maxBranches)) {
    return null;
  }
  return (
    <div className="text-rose-300 font-semibold mt-1">
      {overview.occupiedSlots > overview.maxBranches
        ? `Occupied branch slots (${overview.occupiedSlots}/${overview.maxBranches}) exceed your ${overview.planName} plan limit — archive unused closed branches or upgrade before reopening.`
        : `Active branch limit (${overview.activeBranches}/${overview.maxBranches}) is currently reached on your ${overview.planName} plan. Upgrade before reopening if blocked.`}
    </div>
  );
}

const STATUS_BADGE: Record<string, { label: string; cls: string }> = {
  active: { label: 'Active', cls: 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30' },
  temporarily_closed: { label: 'Temporarily Closed', cls: 'bg-amber-500/15 text-amber-300 border-amber-500/30' },
  archived: { label: 'Archived', cls: 'bg-slate-500/15 text-slate-300 border-slate-500/30' },
};

const EMPTY_FORM = {
  name: '',
  code: '',
  address: '',
  city: '',
  state: '',
  country: 'Nigeria',
  phone: '',
  email: '',
  description: '',
  operatingHours: 'Mon–Sun 07:00 – 23:00',
  closingTime: '00:00',
  timezone: 'Africa/Lagos',
  managerUserId: '',
  isPrimary: false,
  allowCustomerOrders: true,
  allowReservations: true,
  allowDelivery: true,
  notes: '',
};

export function BranchManagementPanel({
  currency,
  employees,
  canManageBranches,
  onNavigateTab,
  onChanged,
}: BranchManagementPanelProps) {
  const [branches, setBranches] = useState<BranchSummaryItem[]>([]);
  const [overview, setOverview] = useState<BranchesOverviewMeta | null>(null);
  const [loading, setLoading] = useState(true);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  // Filters / Pagination
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'temporarily_closed' | 'archived'>('all');
  const [sortBy, setSortBy] = useState<'primary' | 'name' | 'staff' | 'created'>('primary');
  const [page, setPage] = useState(1);
  const pageSize = 8;

  // Modals & Drawer
  const [editorMode, setEditorMode] = useState<'create' | 'edit' | null>(null);
  const [editingBranch, setEditingBranch] = useState<BranchSummaryItem | null>(null);
  const [formState, setFormState] = useState({ ...EMPTY_FORM });
  const [modalError, setModalError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const [lifecycleModal, setLifecycleModal] = useState<{
    kind: 'temporarily_close' | 'reopen' | 'archive' | 'delete';
    branch: BranchSummaryItem;
  } | null>(null);
  const [reasonText, setReasonText] = useState('');
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [deleteInspection, setDeleteInspection] = useState<{
    loading: boolean;
    canDelete: boolean;
    error?: string | null;
    blockers: Array<{ category: string; table: string; count: number; label: string }>;
  } | null>(null);

  const [detailDrawer, setDetailDrawer] = useState<BranchDetailPayload | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailTab, setDetailTab] = useState<'overview' | 'staff' | 'departments' | 'audit'>('overview');

  const loadBranches = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/manager/branches', { cache: 'no-store' });
      const json = await res.json();
      if (res.ok) {
        setBranches(json.branches || []);
        setOverview(json.overview || null);
      } else {
        setFeedback({ ok: false, text: json.error || 'Failed to load branches.' });
      }
    } catch {
      setFeedback({ ok: false, text: 'Network error while loading branches.' });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadBranches();
  }, [loadBranches]);

  const activeManagers = useMemo(
    () => employees.filter((e) => e.status === 'active'),
    [employees]
  );

  const filteredBranches = useMemo(() => {
    const q = search.trim().toLowerCase();
    const filtered = branches.filter((b) => {
      if (statusFilter !== 'all' && b.status !== statusFilter) return false;
      if (!q) return true;
      const hay = `${b.name} ${b.code} ${b.city} ${b.state} ${b.address} ${b.manager_name || ''}`.toLowerCase();
      return hay.includes(q);
    });
    return [...filtered].sort((a, b) => {
      if (sortBy === 'name') return a.name.localeCompare(b.name);
      if (sortBy === 'staff') return b.staff_count - a.staff_count;
      if (sortBy === 'created') return (b.created_at || '').localeCompare(a.created_at || '');
      if (a.is_primary !== b.is_primary) return b.is_primary - a.is_primary;
      const order = { active: 0, temporarily_closed: 1, archived: 2 };
      return (order[a.status] ?? 9) - (order[b.status] ?? 9) || a.name.localeCompare(b.name);
    });
  }, [branches, search, statusFilter, sortBy]);

  const totalPages = Math.max(1, Math.ceil(filteredBranches.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const paginatedBranches = filteredBranches.slice((safePage - 1) * pageSize, safePage * pageSize);

  const openCreateModal = () => {
    setModalError(null);
    setEditorMode('create');
    setEditingBranch(null);
    setFormState({ ...EMPTY_FORM });
  };

  const openEditModal = (branch: BranchSummaryItem) => {
    setModalError(null);
    setEditorMode('edit');
    setEditingBranch(branch);
    setFormState({
      name: branch.name || '',
      code: branch.code || '',
      address: branch.address || '',
      city: branch.city || '',
      state: branch.state || '',
      country: branch.country || 'Nigeria',
      phone: branch.phone || '',
      email: branch.email || '',
      description: branch.description || '',
      operatingHours: branch.operating_hours || '',
      closingTime: branch.closing_time || '00:00',
      timezone: branch.timezone || 'Africa/Lagos',
      managerUserId: branch.manager_user_id || '',
      isPrimary: branch.is_primary === 1,
      allowCustomerOrders: branch.settings?.allowCustomerOrders !== false,
      allowReservations: branch.settings?.allowReservations !== false,
      allowDelivery: branch.settings?.allowDelivery !== false,
      notes: branch.settings?.notes || '',
    });
  };

  const openDetailDrawer = async (branchId: string) => {
    setDetailLoading(true);
    setDetailTab('overview');
    try {
      const res = await fetch(`/api/manager/branches/${encodeURIComponent(branchId)}`, { cache: 'no-store' });
      const json = await res.json();
      if (res.ok) {
        setDetailDrawer(json);
      } else {
        setFeedback({ ok: false, text: json.error || 'Could not load branch details.' });
      }
    } catch {
      setFeedback({ ok: false, text: 'Could not load branch details.' });
    } finally {
      setDetailLoading(false);
    }
  };

  const openDeleteModal = async (branch: BranchSummaryItem) => {
    setReasonText('');
    setConfirmArchive(false);
    setModalError(null);
    setLifecycleModal({ kind: 'delete', branch });
    setDeleteInspection({ loading: true, canDelete: false, error: null, blockers: [] });
    try {
      const res = await fetch(`/api/manager/branches/${encodeURIComponent(branch.id)}`, { cache: 'no-store' });
      const json = await res.json().catch(() => ({}));
      if (res.ok && json.eligibility) {
        setDeleteInspection({
          loading: false,
          canDelete: Boolean(json.eligibility.canDelete),
          error: null,
          blockers: json.eligibility.deleteBlockers || [],
        });
      } else {
        setDeleteInspection({
          loading: false,
          canDelete: false,
          error: json.error || 'Unable to inspect branch dependencies. Please check connection and retry.',
          blockers: [],
        });
      }
    } catch {
      setDeleteInspection({
        loading: false,
        canDelete: false,
        error: 'Network error while inspecting branch dependencies. Please retry.',
        blockers: [],
      });
    }
  };

  const handleSaveBranch = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setFeedback(null);
    setModalError(null);
    try {
      const payload = {
        name: formState.name,
        code: formState.code,
        address: formState.address,
        city: formState.city,
        state: formState.state,
        country: formState.country,
        phone: formState.phone,
        email: formState.email,
        description: formState.description,
        operatingHours: formState.operatingHours,
        closingTime: formState.closingTime,
        timezone: formState.timezone,
        managerUserId: formState.managerUserId || null,
        ...(editorMode === 'edit' && formState.isPrimary ? { isPrimary: true } : {}),
        settings: {
          allowCustomerOrders: formState.allowCustomerOrders,
          allowReservations: formState.allowReservations,
          allowDelivery: formState.allowDelivery,
          notes: formState.notes,
        },
      };

      const res =
        editorMode === 'edit' && editingBranch
          ? await fetch(`/api/manager/branches/${encodeURIComponent(editingBranch.id)}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ action: 'edit', ...payload }),
            })
          : await fetch('/api/manager/branches', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
            });

      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = json.error || 'Could not save branch.';
        setModalError(msg);
        setFeedback({ ok: false, text: msg });
        return;
      }

      setEditorMode(null);
      setEditingBranch(null);
      setModalError(null);
      setFeedback({
        ok: true,
        text: editorMode === 'edit' ? `Updated branch "${formState.name}".` : `Created branch "${formState.name}".`,
      });
      await loadBranches();
      onChanged();
    } catch {
      const msg = 'Network error while saving branch details. Please try again.';
      setModalError(msg);
      setFeedback({ ok: false, text: msg });
    } finally {
      setSubmitting(false);
    }
  };

  const handleLifecycleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!lifecycleModal) return;
    const { kind, branch } = lifecycleModal;
    setSubmitting(true);
    setFeedback(null);
    setModalError(null);

    try {
      let res: Response;
      if (kind === 'delete') {
        res = await fetch(`/api/manager/branches/${encodeURIComponent(branch.id)}`, {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reason: reasonText }),
        });
      } else {
        res = await fetch(`/api/manager/branches/${encodeURIComponent(branch.id)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: kind,
            reason: reasonText,
            ...(kind === 'archive' ? { confirm: confirmArchive } : {}),
          }),
        });
      }

      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (kind === 'delete' && json.code === 'BRANCH_DELETE_BLOCKED' && Array.isArray(json.blockers)) {
          setDeleteInspection({ loading: false, canDelete: false, error: null, blockers: json.blockers });
        }
        const msg = json.error || 'Branch lifecycle action failed.';
        setModalError(msg);
        setFeedback({ ok: false, text: msg });
        return;
      }

      setLifecycleModal(null);
      setModalError(null);
      if (detailDrawer && detailDrawer.branch.id === branch.id) {
        if (kind === 'delete') {
          setDetailDrawer(null);
        } else {
          openDetailDrawer(branch.id);
        }
      }
      const labels: Record<string, string> = {
        temporarily_close: `Temporarily closed "${branch.name}". Existing records and staff remain preserved.`,
        reopen: `Reopened "${branch.name}" for full operations.`,
        archive: `Archived "${branch.name}" and released its branch subscription slot.`,
        delete: `Permanently deleted "${branch.name}" (no linked records existed).`,
      };
      setFeedback({ ok: true, text: labels[kind] });
      await loadBranches();
      onChanged();
    } catch {
      const msg = 'Network error while updating branch lifecycle. Please try again.';
      setModalError(msg);
      setFeedback({ ok: false, text: msg });
    } finally {
      setSubmitting(false);
    }
  };

  const slotPct =
    overview && overview.maxBranches > 0
      ? Math.min(100, Math.round((overview.occupiedSlots / overview.maxBranches) * 100))
      : 0;

  return (
    <div className="space-y-6 text-xs">
      {/* Feedback Banner */}
      {feedback && (
        <div
          className={`rounded-2xl border px-4 py-3 flex items-center justify-between gap-3 ${
            feedback.ok
              ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
              : 'border-rose-500/40 bg-rose-500/10 text-rose-300'
          }`}
        >
          <div className="flex items-center gap-2">
            {feedback.ok ? <CheckCircle2 className="w-4 h-4 shrink-0" /> : <AlertTriangle className="w-4 h-4 shrink-0" />}
            <span>{feedback.text}</span>
          </div>
          <button type="button" onClick={() => setFeedback(null)} className="opacity-70 hover:opacity-100">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Overview KPI Strip + Branch Slot Quota Meter */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <div className="lg:col-span-2 grid grid-cols-2 sm:grid-cols-4 gap-3">
          {[
            ['Total Branches', overview?.totalBranches ?? branches.length, 'All lifecycle states', 'text-[var(--text-primary)]'],
            ['Active Open', overview?.activeBranches ?? 0, 'Accepting sales & stays', 'text-emerald-400'],
            ['Temp. Closed', overview?.temporarilyClosedBranches ?? 0, 'Paused; slot occupied', 'text-amber-300'],
            ['Archived', overview?.archivedBranches ?? 0, 'History preserved; slot free', 'text-slate-400'],
          ].map(([label, val, sub, cls]) => (
            <div key={String(label)} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
              <div className="text-[11px] text-[var(--text-secondary)]">{label}</div>
              <div className={`text-xl font-bold tabular-nums mt-1 ${cls}`}>{val}</div>
              <div className="text-[10px] text-[var(--text-secondary)] mt-0.5">{sub}</div>
            </div>
          ))}
        </div>

        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 flex flex-col justify-between gap-2.5">
          <div className="flex items-center justify-between gap-2">
            <div>
              <div className="text-[11px] text-[var(--text-secondary)]">
                Branch Slots ({overview?.planName || 'Subscription'})
              </div>
              <div className="text-base font-bold tabular-nums">
                {overview ? `${overview.occupiedSlots} / ${overview.maxBranches} used` : '—'}
              </div>
            </div>
            <button
              type="button"
              onClick={() => onNavigateTab('subscription')}
              className="px-3 py-1.5 rounded-xl bg-sky-600/20 text-sky-400 border border-sky-500/40 hover:bg-sky-600 hover:text-white font-semibold transition"
            >
              Upgrade Plan
            </button>
          </div>
          <div className="w-full h-2 rounded-full bg-[var(--bg-elevated)] overflow-hidden">
            <div
              className={`h-full transition-all ${slotPct >= 100 ? 'bg-amber-400' : 'bg-sky-500'}`}
              style={{ width: `${slotPct}%` }}
            />
          </div>
          <div className="text-[10px] text-[var(--text-secondary)]">
            Active + temporarily closed branches occupy slots. Archiving a closed branch frees its slot.
          </div>
        </div>
      </div>

      {/* Toolbar: Search, Status Pills, Sort, Create Button */}
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2 flex-1 min-w-[240px]">
          <div className="relative flex-1 min-w-[200px] max-w-sm">
            <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-secondary)]" />
            <input
              type="text"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
              placeholder="Search name, code, city, state or manager..."
              className="w-full pl-8 pr-3 py-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] text-xs"
            />
          </div>

          <div className="flex flex-wrap gap-1">
            {(['all', 'active', 'temporarily_closed', 'archived'] as const).map((st) => (
              <button
                key={st}
                type="button"
                onClick={() => {
                  setStatusFilter(st);
                  setPage(1);
                }}
                className={`px-3 py-1.5 rounded-xl border text-[11px] font-medium transition ${
                  statusFilter === st
                    ? 'bg-sky-600 text-white border-sky-500'
                    : 'border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]'
                }`}
              >
                {st === 'all'
                  ? 'All'
                  : st === 'active'
                  ? 'Active'
                  : st === 'temporarily_closed'
                  ? 'Temp. Closed'
                  : 'Archived'}
              </button>
            ))}
          </div>

          <select
            value={sortBy}
            onChange={(e) => {
              setSortBy(e.target.value as typeof sortBy);
              setPage(1);
            }}
            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5 text-[11px]"
          >
            <option value="primary">Sort: Primary First</option>
            <option value="name">Sort: Name (A–Z)</option>
            <option value="staff">Sort: Most Staff</option>
            <option value="created">Sort: Newest</option>
          </select>
        </div>

        {canManageBranches && (
          <button
            type="button"
            disabled={overview !== null && overview.availableSlots <= 0}
            onClick={openCreateModal}
            className="inline-flex items-center gap-1.5 rounded-xl bg-sky-600 hover:bg-sky-500 disabled:opacity-50 text-white px-4 py-2 font-semibold transition"
            title={
              overview && overview.availableSlots <= 0
                ? 'Branch slot limit reached — upgrade plan or archive a retired branch'
                : 'Create a new hospitality branch'
            }
          >
            <Plus className="w-4 h-4" />
            Create Branch
          </button>
        )}
      </div>

      {/* Quota Reached Prompt */}
      {canManageBranches && overview && overview.availableSlots <= 0 && (
        <div className="rounded-2xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="text-amber-200">
            <strong>Branch Limit Reached ({overview.occupiedSlots}/{overview.maxBranches}):</strong> Upgrade your plan
            on Subscription & Billing, or archive an unused closed branch to free a slot.
          </div>
          <button
            type="button"
            onClick={() => onNavigateTab('subscription')}
            className="rounded-xl bg-amber-500 text-slate-950 px-3 py-1.5 font-semibold"
          >
            View Plans
          </button>
        </div>
      )}

      {/* Branch List */}
      {loading ? (
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-8 text-center text-[var(--text-secondary)]">
          Loading branch network...
        </div>
      ) : paginatedBranches.length === 0 ? (
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-8 text-center space-y-2">
          <Building2 className="w-8 h-8 mx-auto text-[var(--text-secondary)] opacity-60" />
          <div className="font-semibold text-sm">No branches match your current filter</div>
          <div className="text-[var(--text-secondary)]">Adjust your search or status filter above.</div>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {paginatedBranches.map((b) => {
            const st = STATUS_BADGE[b.status] || STATUS_BADGE.active;
            return (
              <div
                key={b.id}
                className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 flex flex-col justify-between gap-4"
              >
                <div className="space-y-3">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-base font-bold">{b.name}</h3>
                        <span className="px-2 py-0.5 rounded-md bg-[var(--bg-elevated)] font-mono text-[10px]">
                          {b.code}
                        </span>
                        {b.is_primary === 1 && (
                          <span className="px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-400 border border-sky-500/30 text-[10px] font-semibold">
                            Primary HQ
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-[var(--text-secondary)] mt-1 flex items-center gap-1.5">
                        <MapPin className="w-3.5 h-3.5 shrink-0" />
                        <span>
                          {[b.address, b.city, b.state, b.country].filter(Boolean).join(', ')}
                        </span>
                      </div>
                    </div>

                    <span className={`px-2.5 py-0.5 rounded-full border text-[10px] font-bold shrink-0 ${st.cls}`}>
                      {st.label}
                    </span>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-[11px] bg-[var(--bg-elevated)]/40 rounded-xl p-3">
                    <div>
                      <div className="text-[var(--text-secondary)]">Branch Manager</div>
                      <div className="font-semibold truncate">{b.manager_name || 'Unassigned'}</div>
                    </div>
                    <div>
                      <div className="text-[var(--text-secondary)]">Active Staff</div>
                      <div className="font-semibold flex items-center gap-1">
                        <Users className="w-3 h-3 text-sky-400" /> {b.staff_count}
                      </div>
                    </div>
                    <div>
                      <div className="text-[var(--text-secondary)]">Departments</div>
                      <div className="font-semibold flex items-center gap-1">
                        <Layers className="w-3 h-3 text-emerald-400" /> {b.active_department_count}
                      </div>
                    </div>
                    <div>
                      <div className="text-[var(--text-secondary)]">Closing Cutoff</div>
                      <div className="font-semibold flex items-center gap-1">
                        <Clock className="w-3 h-3" /> {b.closing_time || '00:00'}
                      </div>
                    </div>
                    <div className="col-span-2 sm:col-span-2">
                      <div className="text-[var(--text-secondary)]">Contact</div>
                      <div className="font-medium flex items-center gap-1 truncate">
                        <Phone className="w-3 h-3 shrink-0" /> {b.phone || '—'}
                        {b.email ? ` • ${b.email}` : ''}
                      </div>
                    </div>
                  </div>

                  {(b.closed_reason || b.archive_reason) && b.status !== 'active' && (
                    <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200">
                      <strong>{b.status === 'archived' ? 'Archive Reason:' : 'Closure Reason:'}</strong>{' '}
                      {b.status === 'archived' ? b.archive_reason : b.closed_reason}
                    </div>
                  )}

                  <div className="flex flex-wrap gap-1.5 text-[10px]">
                    <span
                      className={`px-2 py-0.5 rounded-md border ${
                        b.settings?.allowCustomerOrders !== false
                          ? 'border-emerald-500/30 text-emerald-400'
                          : 'border-slate-500/30 text-slate-400'
                      }`}
                    >
                      Customer Orders: {b.settings?.allowCustomerOrders !== false ? 'On' : 'Paused'}
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded-md border ${
                        b.settings?.allowReservations !== false
                          ? 'border-emerald-500/30 text-emerald-400'
                          : 'border-slate-500/30 text-slate-400'
                      }`}
                    >
                      Bookings: {b.settings?.allowReservations !== false ? 'On' : 'Paused'}
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded-md border ${
                        b.settings?.allowDelivery !== false
                          ? 'border-emerald-500/30 text-emerald-400'
                          : 'border-slate-500/30 text-slate-400'
                      }`}
                    >
                      Delivery: {b.settings?.allowDelivery !== false ? 'On' : 'Paused'}
                    </span>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-[var(--border-subtle)]">
                  <button
                    type="button"
                    onClick={() => openDetailDrawer(b.id)}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-[var(--border-subtle)] hover:bg-[var(--bg-elevated)] font-medium"
                  >
                    <Eye className="w-3.5 h-3.5" /> Details
                  </button>

                  {canManageBranches && b.status !== 'archived' && (
                    <button
                      type="button"
                      onClick={() => openEditModal(b)}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-[var(--border-subtle)] hover:bg-[var(--bg-elevated)] font-medium"
                    >
                      <Edit3 className="w-3.5 h-3.5" /> Edit
                    </button>
                  )}

                  {canManageBranches && b.status === 'active' && (
                    <button
                      type="button"
                      onClick={() => {
                        setReasonText('');
                        setModalError(null);
                        setLifecycleModal({ kind: 'temporarily_close', branch: b });
                      }}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-amber-500/40 text-amber-300 hover:bg-amber-500/15 font-medium"
                    >
                      <PauseCircle className="w-3.5 h-3.5" /> Temp. Close
                    </button>
                  )}

                  {canManageBranches && b.status === 'temporarily_closed' && (
                    <button
                      type="button"
                      onClick={() => {
                        setReasonText('');
                        setModalError(null);
                        setLifecycleModal({ kind: 'reopen', branch: b });
                      }}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-emerald-500/40 text-emerald-400 hover:bg-emerald-500/15 font-medium"
                    >
                      <PlayCircle className="w-3.5 h-3.5" /> Reopen
                    </button>
                  )}

                  {canManageBranches && b.status !== 'archived' && b.is_primary !== 1 && (
                    <button
                      type="button"
                      onClick={() => {
                        setReasonText('');
                        setConfirmArchive(false);
                        setModalError(null);
                        setLifecycleModal({ kind: 'archive', branch: b });
                      }}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-500/40 text-slate-300 hover:bg-slate-500/15 font-medium"
                    >
                      <Archive className="w-3.5 h-3.5" /> Archive
                    </button>
                  )}

                  {canManageBranches && b.is_primary !== 1 && (
                    <button
                      type="button"
                      onClick={() => openDeleteModal(b)}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-rose-500/40 text-rose-400 hover:bg-rose-500/15 font-medium ml-auto"
                    >
                      <Trash2 className="w-3.5 h-3.5" /> Delete
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Pagination */}
      {totalPages > 1 && (
        <div className="flex items-center justify-between text-xs text-[var(--text-secondary)]">
          <span>
            Showing {(safePage - 1) * pageSize + 1}–{Math.min(safePage * pageSize, filteredBranches.length)} of{' '}
            {filteredBranches.length} branches
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={safePage <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              className="px-3 py-1 rounded-lg border border-[var(--border-subtle)] disabled:opacity-40"
            >
              Previous
            </button>
            <span>
              Page {safePage} / {totalPages}
            </span>
            <button
              type="button"
              disabled={safePage >= totalPages}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              className="px-3 py-1 rounded-lg border border-[var(--border-subtle)] disabled:opacity-40"
            >
              Next
            </button>
          </div>
        </div>
      )}

      {/* CREATE / EDIT BRANCH MODAL */}
      {editorMode && (
        <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4 overflow-y-auto">
          <form
            onSubmit={handleSaveBranch}
            className="w-full max-w-2xl rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 space-y-4 my-8"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold">
                {editorMode === 'edit' ? `Edit Branch — ${editingBranch?.name}` : 'Create New Branch'}
              </h3>
              <button
                type="button"
                onClick={() => {
                  setEditorMode(null);
                  setEditingBranch(null);
                  setModalError(null);
                }}
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {modalError && (
              <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-rose-300 flex items-center gap-2 text-[11px]">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>{modalError}</span>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-[11px] text-[var(--text-secondary)] mb-1">Branch Name *</label>
                <input
                  required
                  value={formState.name}
                  onChange={(e) => setFormState((f) => ({ ...f, name: e.target.value }))}
                  placeholder="e.g. Victoria Island Annex"
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-[11px] text-[var(--text-secondary)] mb-1">Branch Code</label>
                <input
                  value={formState.code}
                  onChange={(e) => setFormState((f) => ({ ...f, code: e.target.value.toUpperCase() }))}
                  placeholder="e.g. LOS-VI2 (auto-generated if blank)"
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 font-mono"
                />
              </div>
              <div className="sm:col-span-2">
                <label className="block text-[11px] text-[var(--text-secondary)] mb-1">Street Address *</label>
                <input
                  required
                  value={formState.address}
                  onChange={(e) => setFormState((f) => ({ ...f, address: e.target.value }))}
                  placeholder="Plot 12, Ahmadu Bello Way"
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-[11px] text-[var(--text-secondary)] mb-1">City *</label>
                <input
                  required
                  value={formState.city}
                  onChange={(e) => setFormState((f) => ({ ...f, city: e.target.value }))}
                  placeholder="Lagos"
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-[11px] text-[var(--text-secondary)] mb-1">State / Region</label>
                <input
                  value={formState.state}
                  onChange={(e) => setFormState((f) => ({ ...f, state: e.target.value }))}
                  placeholder="Lagos State"
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-[11px] text-[var(--text-secondary)] mb-1">Country *</label>
                <input
                  required
                  value={formState.country}
                  onChange={(e) => setFormState((f) => ({ ...f, country: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-[11px] text-[var(--text-secondary)] mb-1">Assigned Branch Manager</label>
                <select
                  value={formState.managerUserId}
                  onChange={(e) => setFormState((f) => ({ ...f, managerUserId: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                >
                  <option value="">Unassigned</option>
                  {activeManagers.map((emp) => (
                    <option key={emp.user_id} value={emp.user_id}>
                      {emp.full_name} ({emp.role})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-[11px] text-[var(--text-secondary)] mb-1">Phone</label>
                <input
                  value={formState.phone}
                  onChange={(e) => setFormState((f) => ({ ...f, phone: e.target.value }))}
                  placeholder="+234 800 000 0000"
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-[11px] text-[var(--text-secondary)] mb-1">Branch Email</label>
                <input
                  type="email"
                  value={formState.email}
                  onChange={(e) => setFormState((f) => ({ ...f, email: e.target.value }))}
                  placeholder="branch@property.ng"
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-[11px] text-[var(--text-secondary)] mb-1">Operating Hours</label>
                <input
                  value={formState.operatingHours}
                  onChange={(e) => setFormState((f) => ({ ...f, operatingHours: e.target.value }))}
                  placeholder="Mon–Sun 07:00 – 23:00"
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-[11px] text-[var(--text-secondary)] mb-1">Daily Closing Cutoff</label>
                <input
                  type="time"
                  value={formState.closingTime}
                  onChange={(e) => setFormState((f) => ({ ...f, closingTime: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-[11px] text-[var(--text-secondary)] mb-1">Timezone</label>
                <input
                  value={formState.timezone}
                  onChange={(e) => setFormState((f) => ({ ...f, timezone: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
              <div className="sm:col-span-2">
                <label className="block text-[11px] text-[var(--text-secondary)] mb-1">Description & Internal Notes</label>
                <textarea
                  rows={2}
                  value={formState.description}
                  onChange={(e) => setFormState((f) => ({ ...f, description: e.target.value }))}
                  placeholder="Short branch overview visible to staff and customers..."
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
            </div>

            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-3 space-y-2">
              <div className="font-semibold text-[11px]">Branch Operational Settings</div>
              <div className="flex flex-wrap gap-4">
                <label className="inline-flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={formState.allowCustomerOrders}
                    onChange={(e) => setFormState((f) => ({ ...f, allowCustomerOrders: e.target.checked }))}
                  />
                  Allow Customer / QR Ordering
                </label>
                <label className="inline-flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={formState.allowReservations}
                    onChange={(e) => setFormState((f) => ({ ...f, allowReservations: e.target.checked }))}
                  />
                  Allow Room Reservations
                </label>
                <label className="inline-flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={formState.allowDelivery}
                    onChange={(e) => setFormState((f) => ({ ...f, allowDelivery: e.target.checked }))}
                  />
                  Allow Delivery Dispatch
                </label>
                {editorMode === 'edit' && editingBranch?.is_primary !== 1 && editingBranch?.status === 'active' && (
                  <label className="inline-flex items-center gap-2 cursor-pointer text-sky-400">
                    <input
                      type="checkbox"
                      checked={formState.isPrimary}
                      onChange={(e) => setFormState((f) => ({ ...f, isPrimary: e.target.checked }))}
                    />
                    Promote to Primary HQ Branch
                  </label>
                )}
              </div>
              <div className="pt-1">
                <label className="block text-[11px] text-[var(--text-secondary)] mb-1">
                  Operational Settings Notes (internal policy note)
                </label>
                <input
                  value={formState.notes}
                  onChange={(e) => setFormState((f) => ({ ...f, notes: e.target.value }))}
                  placeholder="e.g. Delivery cutoff at 21:30, room service only after 22:00..."
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => {
                  setEditorMode(null);
                  setEditingBranch(null);
                }}
                className="px-4 py-2 rounded-xl border border-[var(--border-subtle)]"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="px-5 py-2 rounded-xl bg-sky-600 hover:bg-sky-500 text-white font-semibold disabled:opacity-50"
              >
                {submitting ? 'Saving...' : editorMode === 'edit' ? 'Save Branch Changes' : 'Create Branch'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* LIFECYCLE ACTION MODAL (Close / Reopen / Archive / Delete) */}
      {lifecycleModal && (
        <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
          <form
            onSubmit={handleLifecycleSubmit}
            className="w-full max-w-lg rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 space-y-4"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold flex items-center gap-2">
                {lifecycleModal.kind === 'temporarily_close' && (
                  <>
                    <PauseCircle className="w-5 h-5 text-amber-400" /> Temporarily Close Branch
                  </>
                )}
                {lifecycleModal.kind === 'reopen' && (
                  <>
                    <PlayCircle className="w-5 h-5 text-emerald-400" /> Reopen Branch
                  </>
                )}
                {lifecycleModal.kind === 'archive' && (
                  <>
                    <Archive className="w-5 h-5 text-slate-300" /> Archive Permanently Closed Branch
                  </>
                )}
                {lifecycleModal.kind === 'delete' && (
                  <>
                    <Trash2 className="w-5 h-5 text-rose-400" /> Permanently Delete Branch
                  </>
                )}
              </h3>
              <button
                type="button"
                onClick={() => {
                  setLifecycleModal(null);
                  setModalError(null);
                }}
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {modalError && (
              <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-rose-300 flex items-center gap-2 text-[11px]">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>{modalError}</span>
              </div>
            )}

            <div className="text-sm font-semibold">{lifecycleModal.branch.name} ({lifecycleModal.branch.code})</div>

            {lifecycleModal.kind === 'temporarily_close' && (
              <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-amber-200 space-y-1">
                <div className="font-semibold">What temporary closure does:</div>
                <ul className="list-disc pl-4 space-y-0.5 text-[11px]">
                  <li>Immediately pauses new orders, new room bookings, new shifts, cashier opens, and QR self-ordering.</li>
                  <li>Preserves existing bookings, active folios, historical reports, staff, and departments.</li>
                  <li>Keeps the branch occupied inside your subscription branch quota until reopened or archived.</li>
                </ul>
              </div>
            )}

            {lifecycleModal.kind === 'reopen' && (
              <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-emerald-200 space-y-1">
                <div>
                  Reopening restores full operations, QR menus, booking availability, and staff shift creation for this branch.
                </div>
                <BranchReopenLimitWarning overview={overview} />
              </div>
            )}

            {lifecycleModal.kind === 'archive' && (
              <div className="rounded-xl border border-slate-500/40 bg-slate-500/10 p-3 text-slate-200 space-y-2">
                <div className="font-semibold text-amber-300">Permanent Operational Retirement:</div>
                <p className="text-[11px]">
                  Archiving retires this branch so it cannot be reopened and releases its subscription branch slot. All
                  historical orders, invoices, payments, folios, reservations, reports, and audit trails remain intact.
                  Close any open shifts first.
                </p>
                <label className="flex items-start gap-2 cursor-pointer text-[11px] font-medium pt-1">
                  <input
                    type="checkbox"
                    checked={confirmArchive}
                    onChange={(e) => setConfirmArchive(e.target.checked)}
                    className="mt-0.5"
                  />
                  <span>I confirm that this branch is permanently closing and understand it will be archived.</span>
                </label>
              </div>
            )}

            {lifecycleModal.kind === 'delete' && (
              <div className="space-y-3">
                {deleteInspection?.loading ? (
                  <div className="p-3 rounded-xl border border-[var(--border-subtle)] text-[var(--text-secondary)]">
                    Checking historical records, financial folios, staff, and audit trails...
                  </div>
                ) : deleteInspection?.error ? (
                  <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 space-y-2">
                    <div className="font-semibold text-amber-300 flex items-center gap-1.5">
                      <AlertTriangle className="w-4 h-4" /> Dependency Check Failed
                    </div>
                    <p className="text-[11px] text-amber-200">{deleteInspection.error}</p>
                    <button
                      type="button"
                      onClick={() => openDeleteModal(lifecycleModal.branch)}
                      className="px-3 py-1.5 rounded-lg bg-amber-500 text-slate-950 font-semibold text-[11px]"
                    >
                      Retry Check
                    </button>
                  </div>
                ) : deleteInspection && !deleteInspection.canDelete ? (
                  <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-3 space-y-2">
                    <div className="font-semibold text-rose-300 flex items-center gap-1.5">
                      <ShieldAlert className="w-4 h-4" /> Permanent Deletion Blocked
                    </div>
                    <p className="text-[11px] text-rose-200">
                      This branch cannot be permanently deleted because it has linked operational, financial, staff, or
                      immutable audit records. Please <strong>Archive</strong> the branch instead to preserve accounting and audit integrity.
                    </p>
                    {deleteInspection.blockers.length > 0 && (
                      <div className="max-h-40 overflow-y-auto rounded-lg bg-black/25 p-2 space-y-1 text-[11px]">
                        {deleteInspection.blockers.map((blk) => (
                          <div key={blk.table} className="flex items-center justify-between">
                            <span className="text-[var(--text-secondary)]">{blk.label}</span>
                            <span className="font-mono font-bold text-rose-300">{blk.count}</span>
                          </div>
                        ))}
                      </div>
                    )}
                    <div className="pt-1">
                      <button
                        type="button"
                        onClick={() => {
                          setModalError(null);
                          setConfirmArchive(false);
                          setLifecycleModal({ kind: 'archive', branch: lifecycleModal.branch });
                        }}
                        className="px-3 py-1.5 rounded-lg bg-amber-500 text-slate-950 font-semibold text-[11px]"
                      >
                        Archive This Branch Instead
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-emerald-200 text-[11px]">
                    No dependent orders, payments, reservations, inventory, staff, departments, or audit records were found. Permanent deletion is safe.
                  </div>
                )}
              </div>
            )}

            {(lifecycleModal.kind !== 'delete' || deleteInspection?.canDelete) && (
              <div>
                <label className="block text-[11px] text-[var(--text-secondary)] mb-1">
                  {lifecycleModal.kind === 'reopen' || lifecycleModal.kind === 'delete'
                    ? 'Reason (optional audit note)'
                    : 'Reason * (recorded in immutable audit log)'}
                </label>
                <textarea
                  required={lifecycleModal.kind === 'temporarily_close' || lifecycleModal.kind === 'archive'}
                  rows={2}
                  value={reasonText}
                  onChange={(e) => setReasonText(e.target.value)}
                  placeholder="Enter reason for this branch action..."
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setLifecycleModal(null)}
                className="px-4 py-2 rounded-xl border border-[var(--border-subtle)]"
              >
                Cancel
              </button>
              {!(lifecycleModal.kind === 'delete' && (!deleteInspection || !deleteInspection.canDelete)) && (
                <button
                  type="submit"
                  disabled={
                    submitting ||
                    (lifecycleModal.kind === 'archive' && !confirmArchive)
                  }
                  className={`px-4 py-2 rounded-xl font-semibold disabled:opacity-50 ${
                    lifecycleModal.kind === 'reopen'
                      ? 'bg-emerald-600 text-white'
                      : lifecycleModal.kind === 'temporarily_close'
                      ? 'bg-amber-500 text-slate-950'
                      : lifecycleModal.kind === 'delete'
                      ? 'bg-rose-600 text-white'
                      : 'bg-slate-600 text-white'
                  }`}
                >
                  {submitting
                    ? 'Processing...'
                    : lifecycleModal.kind === 'temporarily_close'
                    ? 'Confirm Temporary Close'
                    : lifecycleModal.kind === 'reopen'
                    ? 'Reopen Branch'
                    : lifecycleModal.kind === 'archive'
                    ? 'Confirm Archive'
                    : 'Confirm Permanent Delete'}
                </button>
              )}
            </div>
          </form>
        </div>
      )}

      {/* BRANCH DETAIL DRAWER */}
      {(detailDrawer || detailLoading) && (
        <div className="fixed inset-0 z-50 bg-black/70 flex justify-end">
          <div className="w-full max-w-2xl bg-[var(--bg-surface)] border-l border-[var(--border-subtle)] h-full overflow-y-auto p-6 space-y-5">
            {detailLoading && !detailDrawer ? (
              <div className="text-center py-16 text-[var(--text-secondary)]">Loading branch profile...</div>
            ) : (
              detailDrawer && (
                <>
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <div className="flex items-center gap-2">
                        <h3 className="text-lg font-bold">{detailDrawer.branch.name}</h3>
                        <span className="px-2 py-0.5 rounded bg-[var(--bg-elevated)] font-mono text-[11px]">
                          {detailDrawer.branch.code}
                        </span>
                        <span
                          className={`px-2 py-0.5 rounded-full border text-[10px] font-bold ${
                            (STATUS_BADGE[detailDrawer.branch.status] || STATUS_BADGE.active).cls
                          }`}
                        >
                          {(STATUS_BADGE[detailDrawer.branch.status] || STATUS_BADGE.active).label}
                        </span>
                      </div>
                      <p className="text-[11px] text-[var(--text-secondary)] mt-1">
                        {[
                          detailDrawer.branch.address,
                          detailDrawer.branch.city,
                          detailDrawer.branch.state,
                          detailDrawer.branch.country,
                        ]
                          .filter(Boolean)
                          .join(', ')}
                      </p>
                    </div>
                    <button type="button" onClick={() => setDetailDrawer(null)}>
                      <X className="w-5 h-5" />
                    </button>
                  </div>

                  {/* Drawer Tabs */}
                  <div className="flex flex-wrap gap-1.5 border-b border-[var(--border-subtle)] pb-2">
                    {[
                      ['overview', 'Profile & Ops'],
                      ['staff', `Assigned Staff (${detailDrawer.staff.length})`],
                      ['departments', `Departments (${detailDrawer.departments.length})`],
                      ['audit', `Closure & Audit History (${detailDrawer.auditHistory.length})`],
                    ].map(([id, label]) => (
                      <button
                        key={id}
                        type="button"
                        onClick={() => setDetailTab(id as typeof detailTab)}
                        className={`px-3 py-1.5 rounded-xl font-medium ${
                          detailTab === id
                            ? 'bg-sky-600 text-white'
                            : 'text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>

                  {detailTab === 'overview' && (
                    <div className="space-y-4">
                      <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                        <div className="rounded-xl border border-[var(--border-subtle)] p-3">
                          <div className="text-[var(--text-secondary)]">Recorded Revenue</div>
                          <div className="font-bold text-emerald-400 text-sm tabular-nums mt-0.5">
                            {formatMoney(Number(detailDrawer.summary?.total_revenue || 0), currency)}
                          </div>
                        </div>
                        <div className="rounded-xl border border-[var(--border-subtle)] p-3">
                          <div className="text-[var(--text-secondary)]">Expenses</div>
                          <div className="font-bold text-rose-400 text-sm tabular-nums mt-0.5">
                            {formatMoney(Number(detailDrawer.summary?.total_expenses || 0), currency)}
                          </div>
                        </div>
                        <div className="rounded-xl border border-[var(--border-subtle)] p-3">
                          <div className="text-[var(--text-secondary)]">Open Orders / Bookings</div>
                          <div className="font-bold text-sky-400 text-sm tabular-nums mt-0.5">
                            {Number(detailDrawer.summary?.open_orders_count || 0)} orders •{' '}
                            {Number(detailDrawer.summary?.active_bookings_count || 0)} stays
                          </div>
                        </div>
                        <div className="rounded-xl border border-[var(--border-subtle)] p-3">
                          <div className="text-[var(--text-secondary)]">Rooms & Tables</div>
                          <div className="font-bold text-sm mt-0.5">
                            {Number(detailDrawer.summary?.rooms_count || 0)} rooms •{' '}
                            {Number(detailDrawer.summary?.tables_count || 0)} tables
                          </div>
                        </div>
                        <div className="rounded-xl border border-[var(--border-subtle)] p-3 sm:col-span-2">
                          <div className="text-[var(--text-secondary)]">Manager & Hours</div>
                          <div className="font-semibold mt-0.5">
                            {detailDrawer.branch.manager_name || 'Unassigned'} •{' '}
                            {detailDrawer.branch.operating_hours || 'Standard Hours'} (Cutoff:{' '}
                            {detailDrawer.branch.closing_time})
                          </div>
                        </div>
                      </div>

                      <div className="rounded-xl border border-[var(--border-subtle)] p-4 space-y-2">
                        <div className="font-semibold">Lifecycle & Contact Metadata</div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px]">
                          <div>
                            <span className="text-[var(--text-secondary)]">Phone:</span>{' '}
                            {detailDrawer.branch.phone || '—'}
                          </div>
                          <div>
                            <span className="text-[var(--text-secondary)]">Email:</span>{' '}
                            {detailDrawer.branch.email || '—'}
                          </div>
                          <div>
                            <span className="text-[var(--text-secondary)]">Timezone:</span>{' '}
                            {detailDrawer.branch.timezone || 'Africa/Lagos'}
                          </div>
                          {detailDrawer.branch.closed_at && (
                            <div>
                              <span className="text-[var(--text-secondary)]">Last Closed:</span>{' '}
                              {detailDrawer.branch.closed_at} ({detailDrawer.branch.closed_by_name || 'Management'})
                            </div>
                          )}
                          {detailDrawer.branch.reopened_at && (
                            <div>
                              <span className="text-[var(--text-secondary)]">Last Reopened:</span>{' '}
                              {detailDrawer.branch.reopened_at} ({detailDrawer.branch.reopened_by_name || 'Management'})
                            </div>
                          )}
                          {detailDrawer.branch.archived_at && (
                            <div>
                              <span className="text-[var(--text-secondary)]">Archived:</span>{' '}
                              {detailDrawer.branch.archived_at} ({detailDrawer.branch.archived_by_name || 'Management'})
                            </div>
                          )}
                        </div>
                        {detailDrawer.branch.description && (
                          <p className="text-[11px] text-[var(--text-secondary)] pt-1">
                            {detailDrawer.branch.description}
                          </p>
                        )}
                      </div>
                    </div>
                  )}

                  {detailTab === 'staff' && (
                    <div className="space-y-2">
                      {detailDrawer.staff.length === 0 ? (
                        <div className="text-[var(--text-secondary)] py-6 text-center">
                          No staff currently assigned or delegated to this branch.
                        </div>
                      ) : (
                        detailDrawer.staff.map((st) => {
                          const isPrimaryHere = st.branch_id === detailDrawer.branch.id;
                          return (
                            <div
                              key={st.id}
                              className="rounded-xl border border-[var(--border-subtle)] p-3 flex items-center justify-between gap-2"
                            >
                              <div>
                                <div className="font-semibold flex items-center gap-2">
                                  <span>{st.full_name}</span>
                                  <span className="px-2 py-0.5 rounded bg-[var(--bg-elevated)] uppercase text-[10px]">
                                    {st.role}
                                  </span>
                                  <span
                                    className={`px-2 py-0.5 rounded-full text-[10px] ${
                                      isPrimaryHere ? 'bg-sky-500/15 text-sky-400' : 'bg-purple-500/15 text-purple-300'
                                    }`}
                                  >
                                    {isPrimaryHere ? 'Primary Assignment' : 'Delegated Access'}
                                  </span>
                                </div>
                                <div className="text-[11px] text-[var(--text-secondary)]">
                                  {st.email} • {st.department_name || 'All Departments'}
                                </div>
                              </div>
                              <span
                                className={`px-2 py-0.5 rounded-full text-[10px] uppercase font-bold ${
                                  st.status === 'active'
                                    ? 'bg-emerald-500/15 text-emerald-400'
                                    : 'bg-rose-500/15 text-rose-400'
                                }`}
                              >
                                {st.status}
                              </span>
                            </div>
                          );
                        })
                      )}
                    </div>
                  )}

                  {detailTab === 'departments' && (
                    <div className="space-y-2">
                      {detailDrawer.departments.length === 0 ? (
                        <div className="text-[var(--text-secondary)] py-6 text-center">
                          No departments created in this branch yet.
                        </div>
                      ) : (
                        detailDrawer.departments.map((d) => (
                          <div
                            key={d.id}
                            className="rounded-xl border border-[var(--border-subtle)] p-3 flex items-center justify-between"
                          >
                            <div>
                              <div className="font-semibold">{d.name}</div>
                              <div className="text-[11px] uppercase text-[var(--text-secondary)]">{d.type}</div>
                            </div>
                            <span
                              className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                                d.is_active ? 'bg-emerald-500/15 text-emerald-400' : 'bg-slate-500/15 text-slate-400'
                              }`}
                            >
                              {d.is_active ? 'Active' : 'Inactive'}
                            </span>
                          </div>
                        ))
                      )}
                    </div>
                  )}

                  {detailTab === 'audit' && (
                    <div className="space-y-2">
                      {detailDrawer.auditHistory.length === 0 ? (
                        <div className="text-[var(--text-secondary)] py-6 text-center">
                          No audit entries recorded for this branch yet.
                        </div>
                      ) : (
                        detailDrawer.auditHistory.map((ev) => (
                          <div key={ev.id} className="rounded-xl border border-[var(--border-subtle)] p-3">
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-mono font-bold text-sky-400">{ev.action}</span>
                              <span className="text-[10px] text-[var(--text-secondary)]">{ev.created_at}</span>
                            </div>
                            <div className="text-[11px] text-[var(--text-secondary)] mt-0.5">
                              Actor: {ev.actor_name} • Target: {ev.entity_type} ({ev.entity_id})
                            </div>
                          </div>
                        ))
                      )}
                    </div>
                  )}
                </>
              )
            )}
          </div>
        </div>
      )}
    </div>
  );
}
