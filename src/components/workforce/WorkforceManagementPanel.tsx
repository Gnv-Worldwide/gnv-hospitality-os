'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  Award,
  Building2,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  KeyRound,
  Layers,
  Mail,
  PauseCircle,
  PlayCircle,
  Search,
  Shield,
  ShieldAlert,
  Trash2,
  UserCheck,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import {
  ALL_PERMISSIONS,
  getStaffRoleRank,
  isManagementRole,
  isValidStaffRole,
  PERMISSIONS,
  RECRUITMENT_PERMISSION_CONTROLS,
  ROLE_DEFAULT_PERMISSIONS,
  StaffRole,
  VALID_STAFF_ROLES,
} from '@/lib/auth/permissions';

export interface WorkforceBranchOption {
  id: string;
  name: string;
  code: string;
  status?: string;
}

export interface WorkforceDeptOption {
  id: string;
  name: string;
  type: string;
  branch_id: string;
  branch_name: string;
  is_active: number;
}

export interface WorkforceEmployeeRow {
  id: string;
  user_id: string;
  email: string;
  phone?: string;
  full_name: string;
  portal_type: string;
  role: string;
  employee_code: string;
  branch_id: string;
  branch_name: string;
  branch_code?: string;
  branch_status?: string;
  department_id?: string | null;
  department_name?: string | null;
  department_type?: string | null;
  status: 'active' | 'suspended' | 'terminated' | 'archived';
  hired_at?: string;
  archived_at?: string | null;
  permissions: string[];
  permissionOverrides?: { grants: string[]; revokes: string[] };
  effectivePermissions?: string[];
  delegatedBranchIds?: string[];
  mustChangePassword?: boolean;
  activatedAt?: string | null;
  createdByUserId?: string | null;
  createdByName?: string | null;
  createdByEmail?: string | null;
}

export interface WorkforceSummaryData {
  totalEmployees: number;
  activeEmployees: number;
  suspendedEmployees: number;
  terminatedEmployees: number;
  archivedEmployees: number;
  managersCount: number;
  accountantsCount: number;
  operationalStaffCount: number;
  usedStaffSeats: number;
  maxStaffSeats: number;
  availableStaffSeats: number;
  pendingInvitations: number;
  overStaffLimit: boolean;
  planCode: string;
  planName: string;
  seatLimitMessage: string | null;
  branchAllocation: Array<{
    branchId: string;
    branchName: string;
    branchCode: string;
    branchStatus: string;
    activeCount: number;
    totalCount: number;
  }>;
  departmentAllocation: Array<{
    departmentId: string;
    departmentName: string;
    departmentType: string;
    branchId: string;
    branchName: string;
    activeCount: number;
  }>;
}

export interface WorkforceInvitationRow {
  id: string;
  email: string;
  full_name: string;
  phone: string;
  role: string;
  branch_id: string;
  branch_name: string;
  department_id?: string | null;
  department_name?: string | null;
  status: 'pending' | 'accepted' | 'revoked' | 'expired';
  invited_by_name: string;
  expires_at: string;
  created_at: string;
}

interface WorkforceManagementPanelProps {
  isCeo: boolean;
  callerUserId: string;
  callerRole: string;
  callerPermissions: string[];
  branches: WorkforceBranchOption[];
  departments: WorkforceDeptOption[];
  initialEmployees?: WorkforceEmployeeRow[];
  initialSummary?: WorkforceSummaryData | null;
  salesByEmployee?: Array<{
    userId: string;
    fullName: string;
    role: string;
    departmentName: string;
    branchName: string;
    total: number;
    txCount: number;
    ordersProcessed: number;
    refundsCount: number;
    discrepanciesCount: number;
  }>;
  currency?: string;
  onNavigateSubscription?: () => void;
  onChanged?: () => void;
  onStatusError?: (message: string) => void;
}

const ROLE_LABELS: Record<string, string> = {
  ceo: 'CEO / Business Owner',
  manager: 'General Manager',
  branch_manager: 'Branch Manager',
  delivery_manager: 'Delivery Manager',
  supervisor: 'Supervisor',
  accountant: 'Accountant',
  inventory_officer: 'Inventory Officer',
  receptionist: 'Receptionist',
  kitchen: 'Chef / Kitchen',
  bar: 'Bartender',
  waiter: 'Waiter / Server',
  cashier: 'Cashier',
  housekeeping: 'Housekeeper',
  storekeeper: 'Storekeeper',
  security: 'Security Officer',
  rider: 'Delivery Rider',
};

const BRANCH_WIDE_ROLES = new Set([
  'ceo',
  'manager',
  'branch_manager',
  'delivery_manager',
  'accountant',
  'security',
  'rider',
]);

function isDepartmentRequiredForRole(role: string): boolean {
  return !BRANCH_WIDE_ROLES.has(role);
}

const PAGE_SIZE = 10;

export function WorkforceManagementPanel({
  isCeo,
  callerUserId,
  callerRole,
  callerPermissions,
  branches,
  departments,
  initialEmployees,
  initialSummary,
  salesByEmployee = [],
  currency = 'NGN',
  onNavigateSubscription,
  onChanged,
  onStatusError,
}: WorkforceManagementPanelProps) {
  const [employees, setEmployees] = useState<WorkforceEmployeeRow[]>(initialEmployees || []);
  const [summary, setSummary] = useState<WorkforceSummaryData | null>(initialSummary || null);
  const [invitations, setInvitations] = useState<WorkforceInvitationRow[]>([]);
  const [loading, setLoading] = useState(!initialEmployees);
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  // Directory Search, Filter, Pagination
  const [searchQuery, setSearchQuery] = useState('');
  const [roleFilter, setRoleFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [branchFilter, setBranchFilter] = useState('');
  const [deptFilter, setDeptFilter] = useState('');
  const [page, setPage] = useState(1);

  // Creation / Invite Mode
  const [createMode, setCreateMode] = useState<'none' | 'direct' | 'invite'>('none');
  const [showCreatePassword, setShowCreatePassword] = useState(false);
  const [createForm, setCreateForm] = useState({
    fullName: '',
    email: '',
    phone: '',
    password: '',
    role: 'receptionist',
    branchId: '',
    departmentId: '',
    delegatedBranchIds: [] as string[],
    customPermissions: null as string[] | null,
  });

  // Profile / Transfer Drawer
  const [selectedEmployee, setSelectedEmployee] = useState<WorkforceEmployeeRow | null>(null);
  const [editForm, setEditForm] = useState({
    fullName: '',
    phone: '',
    role: 'waiter',
    branchId: '',
    departmentId: '',
    delegatedBranchIds: [] as string[],
    grantOverrides: [] as string[],
    revokeOverrides: [] as string[],
    reason: '',
  });
  const [empAuditLogs, setEmpAuditLogs] = useState<Array<Record<string, unknown>>>([]);
  const [drawerTab, setDrawerTab] = useState<'profile' | 'permissions' | 'activity'>('profile');

  // Lifecycle Confirmation Dialog (Suspend / Terminate / Archive / Reactivate)
  const [statusModal, setStatusModal] = useState<{
    employee: WorkforceEmployeeRow;
    nextStatus: 'active' | 'suspended' | 'terminated' | 'archived';
    reason: string;
  } | null>(null);

  const nonArchivedBranches = useMemo(
    () => branches.filter((b) => (b.status || 'active') !== 'archived'),
    [branches]
  );

  const assignableRoles = useMemo(() => {
    const callerRank = isValidStaffRole(callerRole) ? getStaffRoleRank(callerRole) : 0;
    return VALID_STAFF_ROLES.filter((r) => {
      if (r === 'ceo') return false;
      if (isCeo) return true;
      if (isManagementRole(r)) return false;
      return getStaffRoleRank(r) < callerRank;
    });
  }, [isCeo, callerRole]);

  const assignablePermissions = useMemo(() => {
    if (isCeo) return ALL_PERMISSIONS;
    return ALL_PERMISSIONS.filter(
      (p) => p !== PERMISSIONS.BUSINESS_SETTINGS_MANAGE && callerPermissions.includes(p)
    );
  }, [isCeo, callerPermissions]);

  const canDelegateBranches = isCeo || callerRole === 'manager';
  const canManageStaff = isCeo || callerPermissions.includes(PERMISSIONS.STAFF_MANAGE);
  const canCreateEmployee = isCeo || (canManageStaff && callerPermissions.includes(PERMISSIONS.CREATE_EMPLOYEE));
  const canInviteEmployee = isCeo || (canManageStaff && callerPermissions.includes(PERMISSIONS.INVITE_EMPLOYEE));
  const canEditEmployee = isCeo || (canManageStaff && callerPermissions.includes(PERMISSIONS.EDIT_EMPLOYEE));
  const canAssignBranch = isCeo || (canManageStaff && callerPermissions.includes(PERMISSIONS.ASSIGN_EMPLOYEE_BRANCH));
  const canAssignDepartment = isCeo || (canManageStaff && callerPermissions.includes(PERMISSIONS.ASSIGN_EMPLOYEE_DEPARTMENT));
  const canSuspendEmployee = isCeo || (canManageStaff && callerPermissions.includes(PERMISSIONS.SUSPEND_EMPLOYEE));
  const canReactivateEmployee = isCeo || (canManageStaff && callerPermissions.includes(PERMISSIONS.REACTIVATE_EMPLOYEE));
  const canArchiveEmployee = isCeo || (canManageStaff && callerPermissions.includes(PERMISSIONS.ARCHIVE_EMPLOYEE));

  const loadWorkforce = useCallback(async () => {
    setLoading(true);
    try {
      const [empRes, invRes] = await Promise.all([
        fetch('/api/manager/employees'),
        canManageStaff ? fetch('/api/manager/employees/invitations') : Promise.resolve(null),
      ]);
      if (empRes.ok) {
        const ej = await empRes.json();
        setEmployees((ej.employees || []) as WorkforceEmployeeRow[]);
        if (ej.workforceSummary) setSummary(ej.workforceSummary as WorkforceSummaryData);
      }
      if (invRes && invRes.ok) {
        const ij = await invRes.json();
        setInvitations((ij.invitations || []) as WorkforceInvitationRow[]);
      }
    } finally {
      setLoading(false);
    }
  }, [canManageStaff]);

  useEffect(() => {
    loadWorkforce();
  }, [loadWorkforce]);

  useEffect(() => {
    if (initialEmployees) setEmployees(initialEmployees);
    if (initialSummary) setSummary(initialSummary);
  }, [initialEmployees, initialSummary]);

  const filteredEmployees = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return employees.filter((e) => {
      if (roleFilter && e.role !== roleFilter) return false;
      if (statusFilter !== 'all' && e.status !== statusFilter) return false;
      if (branchFilter && e.branch_id !== branchFilter) return false;
      if (deptFilter && (e.department_id || '') !== deptFilter) return false;
      if (!q) return true;
      const hay = `${e.full_name} ${e.email} ${e.phone || ''} ${e.employee_code} ${e.branch_name || ''}`.toLowerCase();
      return hay.includes(q);
    });
  }, [employees, searchQuery, roleFilter, statusFilter, branchFilter, deptFilter]);

  const totalPages = Math.max(1, Math.ceil(filteredEmployees.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const paginatedEmployees = filteredEmployees.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  useEffect(() => {
    setPage(1);
  }, [searchQuery, roleFilter, statusFilter, branchFilter, deptFilter]);

  const openProfileDrawer = async (emp: WorkforceEmployeeRow) => {
    setSelectedEmployee(emp);
    setDrawerTab('profile');
    setEditForm({
      fullName: emp.full_name || '',
      phone: emp.phone || '',
      role: emp.role,
      branchId: emp.branch_id,
      departmentId: emp.department_id || '',
      delegatedBranchIds: emp.delegatedBranchIds || [],
      grantOverrides: emp.permissionOverrides?.grants || [],
      revokeOverrides: emp.permissionOverrides?.revokes || [],
      reason: '',
    });
    if (isCeo) {
      try {
        const res = await fetch(`/api/ceo/audit-logs?entityType=employee&entityId=${encodeURIComponent(emp.id)}&limit=15`);
        if (res.ok) {
          const j = await res.json();
          setEmpAuditLogs(j.logs || []);
        }
      } catch {
        setEmpAuditLogs([]);
      }
    }
  };

  const handleCreateOrInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);
    const targetBranch = createForm.branchId || nonArchivedBranches[0]?.id || '';
    if (!targetBranch) {
      setFeedback({ tone: 'err', text: 'Select an active branch for this employee.' });
      return;
    }
    if (isDepartmentRequiredForRole(createForm.role) && !createForm.departmentId) {
      setFeedback({
        tone: 'err',
        text: `Select an active department for ${ROLE_LABELS[createForm.role] || createForm.role} so they can access their /staff workspace.`,
      });
      return;
    }

    setSubmitting(true);
    try {
      const endpoint =
        createMode === 'invite' ? '/api/manager/employees/invitations' : '/api/manager/employees';
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fullName: createForm.fullName,
          email: createForm.email,
          phone: createForm.phone,
          ...(createMode === 'direct'
            ? { temporaryPassword: createForm.password, password: createForm.password }
            : {}),
          role: createForm.role,
          branchId: targetBranch,
          departmentId: createForm.departmentId || null,
          delegatedBranchIds: createForm.delegatedBranchIds,
          ...(createForm.customPermissions ? { permissions: createForm.customPermissions } : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setFeedback({ tone: 'err', text: data.error || 'Could not create employee account.' });
        return;
      }

      if (createMode === 'invite') {
        setFeedback({
          tone: 'ok',
          text:
            data.deliveryState === 'accepted'
              ? `Activation link emailed directly to ${createForm.email} (${ROLE_LABELS[createForm.role] || createForm.role}).`
              : `Invitation recorded and queued for ${createForm.email} (${ROLE_LABELS[createForm.role] || createForm.role}). Check email configuration if delivery is delayed.`,
        });
      } else {
        setFeedback({
          tone: 'ok',
          text: `Employee account created for ${createForm.fullName} (${ROLE_LABELS[createForm.role] || createForm.role}) with a temporary password. They will be prompted to create a new password on first login.`,
        });
      }
      setCreateForm({
        fullName: '',
        email: '',
        phone: '',
        password: '',
        role: 'receptionist',
        branchId: targetBranch,
        departmentId: '',
        delegatedBranchIds: [],
        customPermissions: null,
      });
      await loadWorkforce();
      onChanged?.();
    } finally {
      setSubmitting(false);
    }
  };

  const handleSaveEmployeeEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedEmployee) return;
    setFeedback(null);
    setSubmitting(true);
    try {
      const res = await fetch('/api/manager/employees', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: selectedEmployee.id,
          fullName: editForm.fullName,
          phone: editForm.phone,
          role: editForm.role,
          branchId: editForm.branchId,
          departmentId: editForm.departmentId || null,
          ...(canDelegateBranches ? { delegatedBranchIds: editForm.delegatedBranchIds } : {}),
          permissionOverrides: {
            grants: editForm.grantOverrides,
            revokes: editForm.revokeOverrides,
          },
          reason: editForm.reason.trim() || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setFeedback({ tone: 'err', text: data.error || 'Could not update employee record.' });
        return;
      }
      setFeedback({
        tone: 'ok',
        text: `Updated ${editForm.fullName}. Any active sessions affected by role/branch/permission changes were revoked.`,
      });
      setSelectedEmployee(null);
      await loadWorkforce();
      onChanged?.();
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmStatusChange = async () => {
    if (!statusModal) return;
    setFeedback(null);
    setSubmitting(true);
    try {
      const res = await fetch('/api/manager/employees', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: statusModal.employee.id,
          status: statusModal.nextStatus,
          reason: statusModal.reason.trim() || `Status changed to ${statusModal.nextStatus}`,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        const errMsg = data.error || 'Could not update account status.';
        setFeedback({ tone: 'err', text: errMsg });
        onStatusError?.(errMsg);
        return;
      }
      setFeedback({
        tone: 'ok',
        text: `${statusModal.employee.full_name} is now ${statusModal.nextStatus}. Active sessions have been invalidated.`,
      });
      setStatusModal(null);
      if (selectedEmployee?.id === statusModal.employee.id) {
        setSelectedEmployee(null);
      }
      await loadWorkforce();
      onChanged?.();
    } finally {
      setSubmitting(false);
    }
  };

  const handleRevokeInvitation = async (inviteId: string) => {
    setFeedback(null);
    const res = await fetch(`/api/manager/employees/invitations?id=${encodeURIComponent(inviteId)}`, {
      method: 'DELETE',
    });
    const data = await res.json();
    if (!res.ok) {
      setFeedback({ tone: 'err', text: data.error || 'Failed to revoke invitation.' });
      return;
    }
    setFeedback({ tone: 'ok', text: 'Invitation revoked cleanly.' });
    await loadWorkforce();
  };

  const handleResendInvitation = async (inviteId: string) => {
    setFeedback(null);
    const res = await fetch('/api/manager/employees/invitations', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: inviteId }),
    });
    const data = await res.json();
    if (!res.ok) {
      setFeedback({ tone: 'err', text: data.error || 'Failed to resend invitation.' });
      return;
    }
    setFeedback({
      tone: 'ok',
      text: `Fresh activation link sent directly to ${data.email}. Previous invitation links are invalidated.`,
    });
    await loadWorkforce();
  };

  const seatPct = summary
    ? Math.min(100, Math.round((summary.usedStaffSeats / Math.max(1, summary.maxStaffSeats)) * 100))
    : 0;

  return (
    <div className="space-y-6">
      {feedback && (
        <div
          className={`rounded-xl border px-4 py-3 text-xs flex items-center justify-between gap-2 ${
            feedback.tone === 'ok'
              ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
              : 'border-rose-500/40 bg-rose-500/10 text-rose-300'
          }`}
        >
          <span>{feedback.text}</span>
          <button type="button" onClick={() => setFeedback(null)} className="opacity-70 hover:opacity-100">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Workforce KPI & Subscription Seat Usage Header */}
      {summary && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
              <div className="text-[11px] text-[var(--text-secondary)]">Total Staff Records</div>
              <div className="text-2xl font-bold mt-1">{summary.totalEmployees}</div>
              <div className="text-[11px] text-[var(--text-secondary)] mt-0.5">Owner excluded from quota</div>
            </div>
            <div className="rounded-2xl border border-emerald-500/30 bg-[var(--bg-surface)] p-4">
              <div className="text-[11px] text-[var(--text-secondary)]">Active Employees</div>
              <div className="text-2xl font-bold text-emerald-400 mt-1">{summary.activeEmployees}</div>
              <div className="text-[11px] text-[var(--text-secondary)] mt-0.5">Billable active staff</div>
            </div>
            <div className="rounded-2xl border border-amber-500/30 bg-[var(--bg-surface)] p-4">
              <div className="text-[11px] text-[var(--text-secondary)]">Suspended</div>
              <div className="text-2xl font-bold text-amber-300 mt-1">{summary.suspendedEmployees}</div>
              <div className="text-[11px] text-[var(--text-secondary)] mt-0.5">Seats freed</div>
            </div>
            <div className="rounded-2xl border border-slate-500/30 bg-[var(--bg-surface)] p-4">
              <div className="text-[11px] text-[var(--text-secondary)]">Archived / Term.</div>
              <div className="text-2xl font-bold text-slate-300 mt-1">
                {summary.archivedEmployees + summary.terminatedEmployees}
              </div>
              <div className="text-[11px] text-[var(--text-secondary)] mt-0.5">Audit history retained</div>
            </div>
            <div className="rounded-2xl border border-sky-500/30 bg-[var(--bg-surface)] p-4">
              <div className="text-[11px] text-[var(--text-secondary)]">Managers</div>
              <div className="text-2xl font-bold text-sky-400 mt-1">{summary.managersCount}</div>
              <div className="text-[11px] text-[var(--text-secondary)] mt-0.5">General, Branch, Delivery</div>
            </div>
            <div className="rounded-2xl border border-purple-500/30 bg-[var(--bg-surface)] p-4">
              <div className="text-[11px] text-[var(--text-secondary)]">Accountants</div>
              <div className="text-2xl font-bold text-purple-300 mt-1">{summary.accountantsCount}</div>
              <div className="text-[11px] text-[var(--text-secondary)] mt-0.5">Financial & audit staff</div>
            </div>
          </div>

          {/* Subscription Seat Quota Bar */}
          <div
            className={`rounded-2xl border p-4 space-y-2 ${
              summary.overStaffLimit
                ? 'border-rose-500/40 bg-rose-500/10'
                : summary.availableStaffSeats === 0
                  ? 'border-amber-500/40 bg-amber-500/10'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-surface)]'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2 text-xs">
                <Award className="w-4 h-4 text-sky-400" />
                <span className="font-semibold">
                  {summary.planName} Plan Staff Seats: {summary.usedStaffSeats} used / {summary.maxStaffSeats} limit
                </span>
                <span className="text-[var(--text-secondary)]">
                  • {summary.availableStaffSeats} available
                  {summary.pendingInvitations > 0 ? ` • ${summary.pendingInvitations} pending invite(s)` : ''}
                </span>
              </div>
              {isCeo && onNavigateSubscription && (
                <button
                  type="button"
                  onClick={onNavigateSubscription}
                  className="px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold"
                >
                  Manage Plan & Seats
                </button>
              )}
            </div>
            <div className="h-2 rounded-full bg-slate-800 overflow-hidden">
              <div
                className={`h-full transition-all ${
                  summary.overStaffLimit
                    ? 'bg-rose-500'
                    : summary.availableStaffSeats === 0
                      ? 'bg-amber-500'
                      : 'bg-sky-500'
                }`}
                style={{ width: `${seatPct}%` }}
              />
            </div>
            {summary.seatLimitMessage && (
              <div className="text-[11px] flex items-center gap-1.5 text-amber-200">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                <span>{summary.seatLimitMessage}</span>
              </div>
            )}
          </div>

          {/* Branch & Department Allocation Matrix */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
              <h4 className="text-xs font-semibold text-[var(--text-secondary)] uppercase tracking-wider mb-3 flex items-center gap-1.5">
                <Building2 className="w-3.5 h-3.5 text-sky-400" /> Branch Headcount Allocation
              </h4>
              <div className="space-y-2 max-h-48 overflow-y-auto text-xs">
                {summary.branchAllocation.map((ba) => (
                  <div
                    key={ba.branchId}
                    className="flex items-center justify-between rounded-xl border border-[var(--border-subtle)] px-3 py-2"
                  >
                    <div>
                      <span className="font-medium">{ba.branchName}</span>{' '}
                      <span className="text-[10px] text-[var(--text-secondary)]">({ba.branchCode})</span>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="font-semibold text-emerald-400">{ba.activeCount} active</span>
                      <span className="text-[11px] text-[var(--text-secondary)]">/ {ba.totalCount} total</span>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
              <h4 className="text-xs font-semibold text-[var(--text-secondary)] uppercase tracking-wider mb-3 flex items-center gap-1.5">
                <Layers className="w-3.5 h-3.5 text-emerald-400" /> Department Headcount Allocation
              </h4>
              <div className="space-y-2 max-h-48 overflow-y-auto text-xs">
                {summary.departmentAllocation.map((da) => (
                  <div
                    key={da.departmentId}
                    className="flex items-center justify-between rounded-xl border border-[var(--border-subtle)] px-3 py-2"
                  >
                    <div>
                      <span className="font-medium">{da.departmentName}</span>{' '}
                      <span className="text-[10px] text-[var(--text-secondary)] capitalize">
                        ({da.departmentType} • {da.branchName})
                      </span>
                    </div>
                    <span className="font-semibold text-sky-400">{da.activeCount} active</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Employee Performance Scorecard (when present) */}
      {salesByEmployee.length > 0 && (
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 overflow-x-auto">
          <h3 className="font-semibold mb-3 text-sm">Employee Performance & Accountability Scorecard</h3>
          <table className="w-full text-xs">
            <thead>
              <tr className="text-left text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                <th className="py-2 pr-3">Employee</th>
                <th className="py-2 pr-3">Role / Dept</th>
                <th className="py-2 pr-3">Branch</th>
                <th className="py-2 pr-3 text-right">Sales</th>
                <th className="py-2 pr-3 text-right">Tx</th>
                <th className="py-2 pr-3 text-right">Refunds</th>
                <th className="py-2 text-right">Discrepancies</th>
              </tr>
            </thead>
            <tbody>
              {salesByEmployee.map((se) => (
                <tr key={se.userId} className="border-b border-[var(--border-subtle)]/50">
                  <td className="py-2 pr-3 font-medium">{se.fullName}</td>
                  <td className="py-2 pr-3 capitalize">
                    {ROLE_LABELS[se.role] || se.role} ({se.departmentName})
                  </td>
                  <td className="py-2 pr-3">{se.branchName}</td>
                  <td className="py-2 pr-3 text-right font-semibold">
                    {currency} {Number(se.total || 0).toLocaleString()}
                  </td>
                  <td className="py-2 pr-3 text-right">{se.txCount}</td>
                  <td className="py-2 pr-3 text-right">{se.refundsCount}</td>
                  <td className="py-2 text-right text-amber-400">{se.discrepanciesCount}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Action Buttons + Search & Filter Bar */}
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="font-semibold text-base flex items-center gap-2">
              <Users className="w-4 h-4 text-sky-400" />
              Individual Employee Directory ({filteredEmployees.length})
            </h3>
            <p className="text-[11px] text-[var(--text-secondary)]">
              Every employee signs in with a unique account, assigned role, branch/department scope, and explicit permissions.
            </p>
          </div>
          {canManageStaff && (
            <div className="flex flex-wrap gap-2">
              {canInviteEmployee && (
                <button
                  type="button"
                  onClick={() => setCreateMode(createMode === 'invite' ? 'none' : 'invite')}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-sky-500/40 bg-sky-500/15 hover:bg-sky-500/25 text-sky-300 px-3.5 py-2 text-xs font-semibold"
                >
                  <Mail className="w-3.5 h-3.5" /> Invite by Email
                </button>
              )}
              {canCreateEmployee && (
                <button
                  type="button"
                  onClick={() => setCreateMode(createMode === 'direct' ? 'none' : 'direct')}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-sky-600 hover:bg-sky-500 text-white px-3.5 py-2 text-xs font-semibold"
                >
                  <UserPlus className="w-3.5 h-3.5" /> Create Employee Account
                </button>
              )}
            </div>
          )}
        </div>

        {/* Create Direct or Invite Employee Drawer Form */}
        {canManageStaff && createMode !== 'none' && (
          <form
            onSubmit={handleCreateOrInvite}
            className="rounded-xl border border-sky-500/30 bg-sky-500/5 p-4 space-y-4 text-xs"
          >
            <div className="flex items-center justify-between">
              <div className="font-semibold text-sky-300">
                {createMode === 'invite'
                  ? 'Send Email Invitation (Staff Sets Own Password)'
                  : 'Create Individual Staff Account'}
              </div>
              <button type="button" onClick={() => setCreateMode('none')} className="text-[var(--text-secondary)]">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              <input
                required
                value={createForm.fullName}
                onChange={(e) => setCreateForm({ ...createForm, fullName: e.target.value })}
                placeholder="Full name"
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
              <input
                required
                type="email"
                value={createForm.email}
                onChange={(e) => setCreateForm({ ...createForm, email: e.target.value })}
                placeholder="Unique work email"
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
              <input
                value={createForm.phone}
                onChange={(e) => setCreateForm({ ...createForm, phone: e.target.value })}
                placeholder="Phone (optional)"
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
              {createMode === 'direct' && (
                <div className="space-y-1">
                  <label className="text-[11px] font-semibold text-amber-300 block">
                    Temporary Password (First-Login Reset Required) *
                  </label>
                  <div className="relative">
                    <input
                      required
                      type={showCreatePassword ? 'text' : 'password'}
                      value={createForm.password}
                      onChange={(e) => setCreateForm({ ...createForm, password: e.target.value })}
                      placeholder="Temporary password (min 6 chars)"
                      className="w-full rounded-xl border border-amber-500/40 bg-[var(--bg-app)] px-3 py-2 pr-9"
                    />
                    <button
                      type="button"
                      onClick={() => setShowCreatePassword((v) => !v)}
                      aria-label={showCreatePassword ? 'Hide temporary password' : 'Show temporary password'}
                      className="absolute right-2.5 top-2.5 text-[var(--text-secondary)]"
                    >
                      {showCreatePassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>
              )}
              <select
                value={createForm.role}
                onChange={(e) => setCreateForm({ ...createForm, role: e.target.value })}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              >
                {assignableRoles.map((r) => (
                  <option key={r} value={r}>
                    {ROLE_LABELS[r] || r}
                  </option>
                ))}
              </select>
              <select
                disabled={!canAssignBranch}
                value={createForm.branchId || nonArchivedBranches[0]?.id || ''}
                onChange={(e) =>
                  setCreateForm({
                    ...createForm,
                    branchId: e.target.value,
                    departmentId: '',
                    delegatedBranchIds: createForm.delegatedBranchIds.filter((id) => id !== e.target.value),
                  })
                }
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 disabled:opacity-60"
              >
                {nonArchivedBranches.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
              <select
                disabled={!canAssignDepartment}
                value={createForm.departmentId}
                onChange={(e) => setCreateForm({ ...createForm, departmentId: e.target.value })}
                aria-label="Department Assignment"
                className={`rounded-xl border bg-[var(--bg-app)] px-3 py-2 disabled:opacity-60 ${
                  isDepartmentRequiredForRole(createForm.role) && !createForm.departmentId
                    ? 'border-amber-500/60'
                    : 'border-[var(--border-subtle)]'
                }`}
              >
                <option value="">
                  {isDepartmentRequiredForRole(createForm.role)
                    ? `-- Select Department (Required for ${ROLE_LABELS[createForm.role] || createForm.role}) --`
                    : 'All Departments (Managers / Security / Central)'}
                </option>
                {departments
                  .filter((d) => d.branch_id === (createForm.branchId || nonArchivedBranches[0]?.id || ''))
                  .map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name} ({d.type})
                    </option>
                  ))}
              </select>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <button
                type="submit"
                disabled={submitting}
                className="rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white px-4 py-2 font-semibold"
              >
                {submitting
                  ? 'Saving...'
                  : createMode === 'invite'
                    ? 'Send Invitation Email'
                    : 'Create Employee Login'}
              </button>
              {createMode === 'invite' && (
                <span className="text-[11px] text-[var(--text-secondary)]">
                  Single-use activation links are emailed solely to the employee inbox to verify email ownership.
                </span>
              )}
            </div>
          </form>
        )}

        {/* Search & Filters */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2 text-xs">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-[var(--text-secondary)] absolute left-3 top-2.5" />
            <input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search name, email, code..."
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] pl-8 pr-3 py-2"
            />
          </div>
          <select
            value={roleFilter}
            onChange={(e) => setRoleFilter(e.target.value)}
            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
          >
            <option value="">All Roles</option>
            {VALID_STAFF_ROLES.map((r) => (
              <option key={r} value={r}>
                {ROLE_LABELS[r] || r}
              </option>
            ))}
          </select>
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
          >
            <option value="all">All Statuses</option>
            <option value="active">Active</option>
            <option value="suspended">Suspended</option>
            <option value="terminated">Terminated</option>
            <option value="archived">Archived</option>
          </select>
          <select
            value={branchFilter}
            onChange={(e) => setBranchFilter(e.target.value)}
            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
          >
            <option value="">All Branches</option>
            {branches.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
          <select
            value={deptFilter}
            onChange={(e) => setDeptFilter(e.target.value)}
            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
          >
            <option value="">All Departments</option>
            {departments
              .filter((d) => !branchFilter || d.branch_id === branchFilter)
              .map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
          </select>
        </div>

        {/* Employee Table */}
        <div className="overflow-x-auto">
          {loading ? (
            <div className="py-8 text-center text-xs text-[var(--text-secondary)]">Loading employee accounts...</div>
          ) : paginatedEmployees.length === 0 ? (
            <div className="py-8 text-center text-xs text-[var(--text-secondary)]">
              No employee accounts match the current filters.
            </div>
          ) : (
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                  <th className="py-2 pr-3">Employee</th>
                  <th className="py-2 pr-3">Role & Portal</th>
                  <th className="py-2 pr-3">Branch & Dept</th>
                  <th className="py-2 pr-3">Permissions</th>
                  <th className="py-2 pr-3">Status</th>
                  <th className="py-2 text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {paginatedEmployees.map((emp) => {
                  const isOwnerAccount = emp.role === 'ceo' && emp.portal_type === 'ceo';
                  const isSelf = emp.user_id === callerUserId;
                  const canEditTarget =
                    canManageStaff &&
                    !isSelf &&
                    (!isOwnerAccount || isCeo) &&
                    (isCeo || (isValidStaffRole(emp.role) && isValidStaffRole(callerRole) && getStaffRoleRank(emp.role) < getStaffRoleRank(callerRole)));

                  return (
                    <tr key={emp.id} className="border-b border-[var(--border-subtle)]/50 hover:bg-white/[0.02]">
                      <td className="py-2.5 pr-3">
                        <div className="font-semibold flex items-center gap-1.5 flex-wrap">
                          <span>{emp.full_name}</span>
                          {isOwnerAccount && (
                            <span className="px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 text-[10px]">
                              Verified Owner
                            </span>
                          )}
                          {emp.mustChangePassword && (
                            <span className="px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-500/30 text-amber-300 text-[10px]">
                              Password Reset Pending
                            </span>
                          )}
                          {!emp.mustChangePassword && emp.activatedAt && !isOwnerAccount && (
                            <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 text-[10px]">
                              Activated
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-[var(--text-secondary)]">{emp.email}</div>
                        <div className="text-[10px] text-[var(--text-secondary)] font-mono">
                          {emp.employee_code}
                          {emp.createdByName ? ` • Recruited by ${emp.createdByName}` : ''}
                        </div>
                      </td>
                      <td className="py-2.5 pr-3">
                        <div className="font-medium">{ROLE_LABELS[emp.role] || emp.role}</div>
                        <div className="text-[10px] text-[var(--text-secondary)]">
                          Portal: {emp.portal_type === 'ceo' ? '/ceo' : emp.role === 'accountant' ? '/accountant' : emp.role === 'rider' ? '/rider' : emp.role.includes('manager') ? '/manager' : '/staff'}
                        </div>
                      </td>
                      <td className="py-2.5 pr-3">
                        <div>{emp.branch_name}</div>
                        <div className="text-[11px] text-[var(--text-secondary)]">
                          {emp.department_name || 'Branch-Wide / Central'}
                        </div>
                        {(emp.delegatedBranchIds?.length || 0) > 0 && (
                          <div className="text-[10px] text-sky-400">
                            +{emp.delegatedBranchIds!.length} delegated branch(es)
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 pr-3">
                        <span className="px-2 py-0.5 rounded-full bg-slate-500/15 text-[11px]">
                          {(emp.effectivePermissions || emp.permissions || []).length} active perms
                        </span>
                      </td>
                      <td className="py-2.5 pr-3">
                        <span
                          className={`px-2 py-0.5 rounded-full text-[11px] font-medium capitalize ${
                            emp.status === 'active'
                              ? 'bg-emerald-500/15 text-emerald-400'
                              : emp.status === 'suspended'
                                ? 'bg-amber-500/15 text-amber-300'
                                : 'bg-rose-500/15 text-rose-300'
                          }`}
                        >
                          {emp.status}
                        </span>
                      </td>
                      <td className="py-2.5 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => openProfileDrawer(emp)}
                            className="px-2.5 py-1 rounded-lg border border-[var(--border-subtle)] hover:border-sky-500/50 text-[11px]"
                          >
                            {canEditTarget ? 'Manage' : 'Profile'}
                          </button>
                          {canEditTarget && !isOwnerAccount && (
                            <>
                              {emp.status === 'active' ? (
                                canSuspendEmployee && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setStatusModal({ employee: emp, nextStatus: 'suspended', reason: '' })
                                    }
                                    className="px-2.5 py-1 rounded-lg border border-amber-500/40 bg-amber-500/10 text-amber-300 text-[11px] inline-flex items-center gap-1"
                                  >
                                    <PauseCircle className="w-3 h-3" /> Suspend
                                  </button>
                                )
                              ) : (
                                canReactivateEmployee && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setStatusModal({ employee: emp, nextStatus: 'active', reason: '' })
                                    }
                                    className="px-2.5 py-1 rounded-lg border border-emerald-500/40 bg-emerald-500/10 text-emerald-300 text-[11px] inline-flex items-center gap-1"
                                  >
                                    <PlayCircle className="w-3 h-3" /> Reactivate
                                  </button>
                                )
                              )}
                              {emp.status !== 'archived' && canArchiveEmployee && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setStatusModal({ employee: emp, nextStatus: 'archived', reason: '' })
                                  }
                                  className="px-2 py-1 rounded-lg border border-slate-500/40 text-slate-300 text-[11px]"
                                  title="Archive Employee"
                                >
                                  <Archive className="w-3 h-3" />
                                </button>
                              )}
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>

        {/* Pagination Controls */}
        {totalPages > 1 && (
          <div className="flex items-center justify-between pt-2 text-xs text-[var(--text-secondary)]">
            <span>
              Page {safePage} of {totalPages} ({filteredEmployees.length} employees)
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={safePage <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                className="p-1.5 rounded-lg border border-[var(--border-subtle)] disabled:opacity-40"
              >
                <ChevronLeft className="w-4 h-4" />
              </button>
              <button
                type="button"
                disabled={safePage >= totalPages}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                className="p-1.5 rounded-lg border border-[var(--border-subtle)] disabled:opacity-40"
              >
                <ChevronRight className="w-4 h-4" />
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Pending Invitations Panel */}
      {invitations.length > 0 && (
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
          <h4 className="font-semibold text-sm flex items-center gap-2">
            <Mail className="w-4 h-4 text-sky-400" /> Staff Email Invitations ({invitations.length})
          </h4>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                  <th className="py-2 pr-3">Invitee</th>
                  <th className="py-2 pr-3">Role</th>
                  <th className="py-2 pr-3">Branch</th>
                  <th className="py-2 pr-3">Status</th>
                  <th className="py-2 pr-3">Expires</th>
                  <th className="py-2 text-right">Action</th>
                </tr>
              </thead>
              <tbody>
                {invitations.map((inv) => (
                  <tr key={inv.id} className="border-b border-[var(--border-subtle)]/50">
                    <td className="py-2 pr-3">
                      <div className="font-medium">{inv.full_name}</div>
                      <div className="text-[11px] text-[var(--text-secondary)]">{inv.email}</div>
                    </td>
                    <td className="py-2 pr-3">{ROLE_LABELS[inv.role] || inv.role}</td>
                    <td className="py-2 pr-3">{inv.branch_name}</td>
                    <td className="py-2 pr-3 capitalize">{inv.status}</td>
                    <td className="py-2 pr-3 text-[11px] text-[var(--text-secondary)]">
                      {new Date(inv.expires_at).toLocaleDateString()}
                    </td>
                    <td className="py-2 text-right">
                      {inv.status === 'pending' && canManageStaff && (
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => handleResendInvitation(inv.id)}
                            className="px-2.5 py-1 rounded-lg border border-sky-500/40 text-sky-300 text-[11px] inline-flex items-center gap-1"
                          >
                            <Mail className="w-3 h-3" /> Resend
                          </button>
                          <button
                            type="button"
                            onClick={() => handleRevokeInvitation(inv.id)}
                            className="px-2.5 py-1 rounded-lg border border-rose-500/40 text-rose-300 text-[11px] inline-flex items-center gap-1"
                          >
                            <Trash2 className="w-3 h-3" /> Revoke
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Employee Profile, Permissions & Transfer Modal */}
      {selectedEmployee && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 overflow-y-auto">
          <div className="w-full max-w-2xl rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 space-y-4 shadow-2xl my-8">
            <div className="flex items-start justify-between gap-4">
              <div>
                <h3 className="text-base font-bold flex items-center gap-2">
                  <UserCheck className="w-4 h-4 text-sky-400" />
                  {selectedEmployee.full_name}
                </h3>
                <p className="text-xs text-[var(--text-secondary)]">
                  {selectedEmployee.email} • {selectedEmployee.employee_code} •{' '}
                  {ROLE_LABELS[selectedEmployee.role] || selectedEmployee.role}
                </p>
              </div>
              <button type="button" onClick={() => setSelectedEmployee(null)} className="text-[var(--text-secondary)]">
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="flex gap-2 border-b border-[var(--border-subtle)] pb-2 text-xs">
              {(['profile', 'permissions', ...(isCeo ? ['activity'] : [])] as const).map((t) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => setDrawerTab(t as 'profile' | 'permissions' | 'activity')}
                  className={`px-3 py-1.5 rounded-lg capitalize font-medium ${
                    drawerTab === t ? 'bg-sky-600 text-white' : 'text-[var(--text-secondary)]'
                  }`}
                >
                  {t}
                </button>
              ))}
            </div>

            <form onSubmit={handleSaveEmployeeEdit} className="space-y-4 text-xs">
              {drawerTab === 'profile' && (
                <div className="space-y-3">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="text-[var(--text-secondary)] block mb-1">Full Name</label>
                      <input
                        value={editForm.fullName}
                        onChange={(e) => setEditForm({ ...editForm, fullName: e.target.value })}
                        className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                      />
                    </div>
                    <div>
                      <label className="text-[var(--text-secondary)] block mb-1">Phone</label>
                      <input
                        value={editForm.phone}
                        onChange={(e) => setEditForm({ ...editForm, phone: e.target.value })}
                        className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                      />
                    </div>
                    <div>
                      <label className="text-[var(--text-secondary)] block mb-1">Job Role</label>
                      <select
                        disabled={selectedEmployee.role === 'ceo' || !canEditEmployee}
                        value={editForm.role}
                        onChange={(e) => setEditForm({ ...editForm, role: e.target.value })}
                        className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 disabled:opacity-50"
                      >
                        {selectedEmployee.role === 'ceo' ? (
                          <option value="ceo">CEO / Business Owner</option>
                        ) : (
                          assignableRoles.map((r) => (
                            <option key={r} value={r}>
                              {ROLE_LABELS[r] || r}
                            </option>
                          ))
                        )}
                      </select>
                    </div>
                    <div>
                      <label className="text-[var(--text-secondary)] block mb-1">Primary Branch</label>
                      <select
                        disabled={!canAssignBranch}
                        value={editForm.branchId}
                        onChange={(e) =>
                          setEditForm({
                            ...editForm,
                            branchId: e.target.value,
                            departmentId: '',
                            delegatedBranchIds: editForm.delegatedBranchIds.filter((id) => id !== e.target.value),
                          })
                        }
                        className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 disabled:opacity-50"
                      >
                        {nonArchivedBranches.map((b) => (
                          <option key={b.id} value={b.id}>
                            {b.name}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="sm:col-span-2">
                      <label className="text-[var(--text-secondary)] block mb-1">
                        Department{' '}
                        {isDepartmentRequiredForRole(editForm.role) && (
                          <span className="text-amber-400 font-semibold">(Required for operational role)</span>
                        )}
                      </label>
                      <select
                        disabled={!canAssignDepartment}
                        value={editForm.departmentId}
                        onChange={(e) => setEditForm({ ...editForm, departmentId: e.target.value })}
                        className={`w-full rounded-xl border bg-[var(--bg-app)] px-3 py-2 disabled:opacity-50 ${
                          isDepartmentRequiredForRole(editForm.role) && !editForm.departmentId
                            ? 'border-amber-500/60'
                            : 'border-[var(--border-subtle)]'
                        }`}
                      >
                        <option value="">
                          {isDepartmentRequiredForRole(editForm.role)
                            ? `-- Select Department (Required for ${ROLE_LABELS[editForm.role] || editForm.role}) --`
                            : 'All Departments (Management / Security / Central)'}
                        </option>
                        {departments
                          .filter((d) => d.branch_id === editForm.branchId)
                          .map((d) => (
                            <option key={d.id} value={d.id}>
                              {d.name} ({d.type})
                            </option>
                          ))}
                      </select>
                    </div>
                  </div>

                  {canDelegateBranches && selectedEmployee.role !== 'ceo' && (
                    <div>
                      <label className="text-[var(--text-secondary)] block mb-1">
                        Delegated Additional Branches (Multi-Branch Scope)
                      </label>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-28 overflow-y-auto rounded-xl border border-[var(--border-subtle)] p-2">
                        {nonArchivedBranches
                          .filter((b) => b.id !== editForm.branchId)
                          .map((b) => {
                            const checked = editForm.delegatedBranchIds.includes(b.id);
                            return (
                              <label key={b.id} className="flex items-center gap-2 cursor-pointer">
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={(e) => {
                                    const next = e.target.checked
                                      ? [...editForm.delegatedBranchIds, b.id]
                                      : editForm.delegatedBranchIds.filter((x) => x !== b.id);
                                    setEditForm({ ...editForm, delegatedBranchIds: next });
                                  }}
                                />
                                <span>{b.name}</span>
                              </label>
                            );
                          })}
                      </div>
                    </div>
                  )}

                  <div>
                    <label className="text-[var(--text-secondary)] block mb-1">Audit Reason (Optional)</label>
                    <input
                      value={editForm.reason}
                      onChange={(e) => setEditForm({ ...editForm, reason: e.target.value })}
                      placeholder="e.g., Promoted to Abuja Branch Supervisor"
                      className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                    />
                  </div>
                </div>
              )}

              {drawerTab === 'permissions' && (
                <div className="space-y-3">
                  {isCeo &&
                    (editForm.role === 'manager' ||
                      editForm.role === 'branch_manager' ||
                      editForm.role === 'delivery_manager') && (
                      <div className="rounded-xl border border-sky-500/35 bg-sky-500/5 p-3 space-y-2">
                        <div className="text-xs font-semibold text-sky-300 flex items-center gap-1.5">
                          <Shield className="w-3.5 h-3.5" /> Manager Recruitment &amp; Workforce Delegation Controls
                        </div>
                        <p className="text-[11px] text-[var(--text-secondary)]">
                          Toggle each workforce recruitment capability independently for this manager. Disabling a control
                          immediately revokes that action server-side and in their manager portal.
                        </p>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          {RECRUITMENT_PERMISSION_CONTROLS.map((ctrl) => {
                            const inDefault = (
                              ROLE_DEFAULT_PERMISSIONS[editForm.role as StaffRole] || []
                            ).includes(ctrl.permission);
                            const isGranted = editForm.grantOverrides.includes(ctrl.permission);
                            const isRevoked = editForm.revokeOverrides.includes(ctrl.permission);
                            const effective = (inDefault || isGranted) && !isRevoked;

                            return (
                              <label
                                key={ctrl.permission}
                                className="flex items-start justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] p-2 cursor-pointer"
                              >
                                <div>
                                  <div className="text-xs font-semibold">{ctrl.label}</div>
                                  <div className="text-[10px] text-[var(--text-secondary)]">{ctrl.description}</div>
                                </div>
                                <input
                                  type="checkbox"
                                  checked={effective}
                                  onChange={(e) => {
                                    const nextChecked = e.target.checked;
                                    let nextGrants = editForm.grantOverrides.filter((p) => p !== ctrl.permission);
                                    let nextRevokes = editForm.revokeOverrides.filter((p) => p !== ctrl.permission);
                                    if (nextChecked && !inDefault) nextGrants = [...nextGrants, ctrl.permission];
                                    if (!nextChecked && inDefault) nextRevokes = [...nextRevokes, ctrl.permission];
                                    setEditForm({
                                      ...editForm,
                                      grantOverrides: nextGrants,
                                      revokeOverrides: nextRevokes,
                                    });
                                  }}
                                />
                              </label>
                            );
                          })}
                        </div>
                      </div>
                    )}

                  <div className="rounded-xl border border-[var(--border-subtle)] p-3 text-[11px] text-[var(--text-secondary)] flex items-center gap-2">
                    <KeyRound className="w-4 h-4 text-sky-400 shrink-0" />
                    <span>
                      Customize permission grants or revokes on top of the selected role&apos;s defaults (
                      {(ROLE_DEFAULT_PERMISSIONS[editForm.role as StaffRole] || []).length} role defaults).
                    </span>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-64 overflow-y-auto rounded-xl border border-[var(--border-subtle)] p-3">
                    {assignablePermissions.map((perm) => {
                      const inDefault = (
                        ROLE_DEFAULT_PERMISSIONS[editForm.role as StaffRole] || []
                      ).includes(perm);
                      const isGranted = editForm.grantOverrides.includes(perm);
                      const isRevoked = editForm.revokeOverrides.includes(perm);
                      const effective = (inDefault || isGranted) && !isRevoked;

                      return (
                        <label
                          key={perm}
                          className="flex items-center justify-between gap-2 rounded-lg px-2 py-1 hover:bg-white/[0.03] cursor-pointer"
                        >
                          <span className="font-mono text-[11px]">{perm}</span>
                          <input
                            type="checkbox"
                            disabled={selectedEmployee.role === 'ceo' || !canEditEmployee}
                            checked={effective}
                            onChange={(e) => {
                              const nextChecked = e.target.checked;
                              let nextGrants = editForm.grantOverrides.filter((p) => p !== perm);
                              let nextRevokes = editForm.revokeOverrides.filter((p) => p !== perm);
                              if (nextChecked && !inDefault) nextGrants = [...nextGrants, perm];
                              if (!nextChecked && inDefault) nextRevokes = [...nextRevokes, perm];
                              setEditForm({
                                ...editForm,
                                grantOverrides: nextGrants,
                                revokeOverrides: nextRevokes,
                              });
                            }}
                          />
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}

              {drawerTab === 'activity' && isCeo && (
                <div className="space-y-2 max-h-64 overflow-y-auto">
                  {empAuditLogs.length === 0 ? (
                    <div className="py-6 text-center text-[var(--text-secondary)]">
                      No employee-specific audit events recorded yet.
                    </div>
                  ) : (
                    empAuditLogs.map((log) => (
                      <div
                        key={String(log.id)}
                        className="rounded-xl border border-[var(--border-subtle)] p-2.5 space-y-0.5"
                      >
                        <div className="flex items-center justify-between font-medium">
                          <span className="font-mono text-sky-300">{String(log.action)}</span>
                          <span className="text-[10px] text-[var(--text-secondary)]">
                            {new Date(String(log.created_at)).toLocaleString()}
                          </span>
                        </div>
                        <div className="text-[11px] text-[var(--text-secondary)]">Actor: {String(log.actor_name)}</div>
                      </div>
                    ))
                  )}
                </div>
              )}

              <div className="flex justify-end gap-2 pt-2 border-t border-[var(--border-subtle)]">
                <button
                  type="button"
                  onClick={() => setSelectedEmployee(null)}
                  className="px-4 py-2 rounded-xl border border-[var(--border-subtle)]"
                >
                  Close
                </button>
                {(isCeo || (canManageStaff && (canEditEmployee || canAssignBranch || canAssignDepartment))) &&
                  selectedEmployee.user_id !== callerUserId &&
                  selectedEmployee.role !== 'ceo' && (
                  <button
                    type="submit"
                    disabled={submitting}
                    className="px-4 py-2 rounded-xl bg-sky-600 hover:bg-sky-500 disabled:opacity-50 text-white font-semibold"
                  >
                    {submitting ? 'Saving...' : 'Save Changes & Sync Permissions'}
                  </button>
                )}
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Confirmation Dialog for Suspend / Terminate / Archive / Reactivate */}
      {statusModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div className="w-full max-w-md rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 space-y-4 shadow-2xl text-xs">
            <div className="flex items-center gap-2 text-base font-bold">
              {statusModal.nextStatus === 'active' ? (
                <CheckCircle2 className="w-5 h-5 text-emerald-400" />
              ) : (
                <ShieldAlert className="w-5 h-5 text-amber-400" />
              )}
              <span className="capitalize">
                {statusModal.nextStatus === 'active' ? 'Reactivate' : statusModal.nextStatus} Employee Account
              </span>
            </div>
            <p className="text-[var(--text-secondary)] leading-relaxed">
              {statusModal.nextStatus === 'active' ? (
                <>
                  Reactivating <strong>{statusModal.employee.full_name}</strong> consumes <strong>1 staff seat</strong>{' '}
                  and allows them to sign in again with new credentials/sessions.
                </>
              ) : (
                <>
                  Changing <strong>{statusModal.employee.full_name}</strong> to{' '}
                  <strong>{statusModal.nextStatus}</strong> immediately revokes all active sessions, frees their staff
                  seat, and preserves all historical audit and transaction records.
                </>
              )}
            </p>
            <div>
              <label className="block text-[var(--text-secondary)] mb-1">Audit Reason</label>
              <input
                value={statusModal.reason}
                onChange={(e) => setStatusModal({ ...statusModal, reason: e.target.value })}
                placeholder={`Reason for ${statusModal.nextStatus}`}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setStatusModal(null)}
                className="px-4 py-2 rounded-xl border border-[var(--border-subtle)]"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={handleConfirmStatusChange}
                className={`px-4 py-2 rounded-xl font-semibold text-white ${
                  statusModal.nextStatus === 'active'
                    ? 'bg-emerald-600 hover:bg-emerald-500'
                    : 'bg-amber-600 hover:bg-amber-500'
                }`}
              >
                {submitting ? 'Applying...' : 'Confirm'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
