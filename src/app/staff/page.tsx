'use client';

import React, { useCallback, useEffect, useState } from 'react';
import dynamic from 'next/dynamic';
import { useRouter } from 'next/navigation';
import {
  AlertTriangle,
  ChefHat,
  ClipboardList,
  DollarSign,
  FileText,
  LayoutDashboard,
  Lock,
  LogOut,
  Package,
  Plus,
  Receipt,
  Send,
  Shield,
  ShoppingBag,
  User,
  Wallet,
  Wine,
} from 'lucide-react';
import { PortalShell, NavItem } from '@/components/ui/PortalShell';
import { BrandLoadingScreen } from '@/components/ui/BrandLoadingScreen';
import { PanelSkeleton } from '@/components/ui/PanelSkeleton';
import { formatMoney } from '@/lib/utils/format';
import { subscribeRealtimeChannels } from '@/lib/events/realtime-client';
import { clearSensitiveOfflineCache, enqueueOfflineTx, loadAuthorizedCache, saveAuthorizedCache } from '@/lib/offline/idb';
import { checkClientAuthMe, confirmSessionStillAuthenticated } from '@/lib/auth/client-session';
import { resolveAuthorizedPortalPath, type ClientSessionPolicy } from '@/lib/auth/session-config';

const ReceptionPanel = dynamic(() => import('@/components/staff/ReceptionPanel').then((m) => m.ReceptionPanel), { loading: () => <PanelSkeleton /> });
const ShiftClosingPanel = dynamic(() => import('@/components/staff/ShiftClosingPanel').then((m) => m.ShiftClosingPanel), { loading: () => <PanelSkeleton /> });
const CashierDrawerPanel = dynamic(() => import('@/components/staff/CashierAndCountPanels').then((m) => m.CashierDrawerPanel), { loading: () => <PanelSkeleton /> });
const StaffApprovalsAndCountPanel = dynamic(() => import('@/components/staff/CashierAndCountPanels').then((m) => m.StaffApprovalsAndCountPanel), { loading: () => <PanelSkeleton /> });
const AddCustomerBillPanel = dynamic(() => import('@/components/staff/AddCustomerBillPanel').then((m) => m.AddCustomerBillPanel), { loading: () => <PanelSkeleton /> });
const ReceiptPreviewModal = dynamic(() => import('@/components/receipts/ReceiptPreviewModal').then((m) => m.ReceiptPreviewModal));
const DeviceSessionsPanel = dynamic(() => import('@/components/ui/DeviceSessionsPanel').then((m) => m.DeviceSessionsPanel), { loading: () => <PanelSkeleton /> });
const SecurityOperationsPanel = dynamic(() => import('@/components/staff/SecurityOperationsPanel').then((m) => m.SecurityOperationsPanel), { loading: () => <PanelSkeleton /> });
import type { StaffAssignedShiftItem, StaffShiftsSummary } from '@/components/staff/StaffAssignedShiftsPanel';
const StaffAssignedShiftsPanel = dynamic(
  () => import('@/components/staff/StaffAssignedShiftsPanel').then((m) => m.StaffAssignedShiftsPanel),
  { loading: () => <PanelSkeleton /> }
);
import {
  DepartmentOrderRespondModal,
  NotificationPrefsBar,
  StaffNotificationPrefs,
} from '@/components/staff/DepartmentOrderWorkflowModal';

interface StaffWorkspace {
  session: {
    userId: string;
    fullName: string;
    email: string;
    role: string;
    permissions: string[];
    businessId: string;
    branchId: string;
  };
  business: { name: string; currency: string; tax_rate: number; service_charge_rate: number; logo_url?: string };
  branch: { id: string; name: string; closing_time: string; timezone: string };
  department: { id: string; name: string; type: string; description: string } | null;
  securityMode?: boolean;
  availableDepartments: Array<{ id: string; name: string; type: string }>;
  activeShift: { id: string; business_date: string; scheduled_close_at: string } | null;
  products: Array<{
    id: string;
    name: string;
    sku: string;
    product_type: string;
    unit: string;
    selling_price: number;
    current_qty: number;
    min_stock_level: number;
    is_fractional: number;
    bottle_volume_ml: number;
    serving_size_ml: number;
    open_bottle_remaining_ml: number;
    is_available: number;
  }>;
  recipes: Array<{ product_id: string; ingredient_name: string; quantity_required: number; unit: string; ingredient_qty: number; stock_unit: string }>;
  tables: Array<{ id: string; table_number: string; zone: string }>;
  departmentOrders: Array<{
    id: string;
    order_id: string;
    order_ref: string;
    order_type: string;
    customer_name: string;
    table_or_room_label: string;
    special_instructions: string;
    delivery_address?: string;
    status: string;
    subtotal: number;
    payment_status: string;
    estimated_prep_minutes?: number | null;
    estimated_ready_at?: string | null;
    escalated_at?: string | null;
    delivery_ref?: string | null;
    delivery_status?: string | null;
    rider_name?: string | null;
    created_at: string;
    items: Array<{ id: string; product_name: string; quantity: number; serving_unit: string; line_total: number }>;
  }>;
  notificationPreferences?: StaffNotificationPrefs;
  transactions: Array<{
    id: string;
    payment_ref: string;
    payment_method: string;
    payment_type: string;
    amount: number;
    recorded_by_name: string;
    order_ref: string | null;
    booking_ref: string | null;
    created_at: string;
  }>;
  closingReports: Array<{
    id: string;
    report_ref: string;
    business_date: string;
    close_type: string;
    closed_by_name: string;
    closed_at: string;
    items_sold_count: number;
    net_sales: number;
    cash_total: number;
    card_total: number;
    transfer_total: number;
  }>;
}

const NEXT_ORDER_STATUS: Record<string, string> = {
  received: 'accepted',
  accepted: 'preparing',
  preparing: 'ready',
  ready: 'served',
  served: 'completed',
};

export default function StaffPortalPage() {
  const router = useRouter();
  const [workspace, setWorkspace] = useState<StaffWorkspace | null>(null);
  const [sessionUserId, setSessionUserId] = useState<string | null>(null);
  const [sessionPolicy, setSessionPolicy] = useState<ClientSessionPolicy | null>(null);
  const [selectedDeptId, setSelectedDeptId] = useState<string>('');
  const [activeTab, setActiveTab] = useState('dashboard');
  const [feedback, setFeedback] = useState<string>('');
  const [workspaceError, setWorkspaceError] = useState<{ title: string; message: string; code?: string } | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  const [receiptFolioId, setReceiptFolioId] = useState<string | null>(null);
  const [respondModal, setRespondModal] = useState<{
    deptOrderId: string;
    orderRef: string;
    customerName: string;
    mode: 'accept' | 'reject' | 'request_more_time';
    defaultMinutes: number;
  } | null>(null);
  const [notifPrefs, setNotifPrefs] = useState<StaffNotificationPrefs>({
    inAppEnabled: true,
    soundEnabled: true,
    pushEnabled: false,
    emailEnabled: true,
    mutedCategories: [],
  });

  // Quick POS state
  const [posItems, setPosItems] = useState<Array<{ productId: string; name: string; unitPrice: number; quantity: number; servingUnit: string }>>([]);
  const [posCustomer, setPosCustomer] = useState('Walk-in Guest');
  const [posLabel, setPosLabel] = useState('');
  const [posPayMethod, setPosPayMethod] = useState<'cash' | 'pos_card' | 'bank_transfer'>('cash');
  const [posSplitCard, setPosSplitCard] = useState('');

  // Stock Wastage / Movement state
  const [stockForm, setStockForm] = useState({ productId: '', movementType: 'wastage', quantity: '1', reason: '' });
  const [damagePhotos, setDamagePhotos] = useState<string[]>([]);
  const [uploadingDamagePhoto, setUploadingDamagePhoto] = useState(false);
  const [damageReports, setDamageReports] = useState<Array<Record<string, unknown>>>([]);
  const [staffTables, setStaffTables] = useState<Array<Record<string, unknown>>>([]);
  const [tableForm, setTableForm] = useState({ id: '', tableNumber: '', zone: '', seats: '4' });
  const [staffSchedules, setStaffSchedules] = useState<StaffAssignedShiftItem[]>([]);
  const [staffShiftSummary, setStaffShiftSummary] = useState<StaffShiftsSummary | null>(null);
  const [shiftsLoading, setShiftsLoading] = useState(false);
  const [shiftsError, setShiftsError] = useState('');
  const [staffMenu, setStaffMenu] = useState<{
    localClock?: { weekdayName?: string; localDate: string; currentHHmm?: string; timezone: string };
    items: Array<{
      id: string;
      name: string;
      product_type: string;
      selling_price: number;
      availabilityStatus: string;
      availabilityLabel: string;
      sold_out_manual: number;
      sold_out_reason?: string;
      availability_updated_by?: string;
    }>;
  }>({ items: [] });

  const loadWorkspace = useCallback(async () => {
    try {
      const authCheck = await checkClientAuthMe();
      if (authCheck.status === 'unauthenticated') {
        await clearSensitiveOfflineCache();
        router.push('/staff/login?next=/staff');
        return;
      }
      if (authCheck.status === 'transient_error') {
        const [cached, cachedMenu] = await Promise.all([
          loadAuthorizedCache<StaffWorkspace>('staff_workspace_latest'),
          loadAuthorizedCache<typeof staffMenu>('staff_menu_latest'),
        ]);
        if (cached) setWorkspace(cached);
        if (cachedMenu) setStaffMenu(cachedMenu);
        return;
      }
      if (authCheck.user.mustChangePassword) {
        router.replace('/change-password');
        return;
      }
      setSessionUserId(String(authCheck.user.userId || authCheck.user.id || ''));
      if (authCheck.sessionPolicy) {
        setSessionPolicy(authCheck.sessionPolicy);
      }
      if (
        authCheck.user.portalType === 'customer' ||
        authCheck.user.portalType === 'platform_admin' ||
        authCheck.user.role === 'rider' ||
        authCheck.user.role === 'accountant'
      ) {
        router.replace(resolveAuthorizedPortalPath(authCheck.user));
        return;
      }

      setWorkspaceError(null);
      setShiftsLoading(true);
      setShiftsError('');
      const qs = selectedDeptId ? `?departmentId=${encodeURIComponent(selectedDeptId)}` : '';
      const [res, menuRes, hrRes] = await Promise.all([
        fetch(`/api/staff/workspace${qs}`, { cache: 'no-store' }),
        fetch(`/api/staff/menu${qs}`, { cache: 'no-store' }),
        fetch('/api/staff/hr', { cache: 'no-store' }),
      ]);
      if (hrRes.ok) {
        const hrJson = (await hrRes.json().catch(() => ({}))) as {
          schedules?: StaffAssignedShiftItem[];
          summary?: StaffShiftsSummary;
        };
        setStaffSchedules(Array.isArray(hrJson.schedules) ? hrJson.schedules : []);
        setStaffShiftSummary(hrJson.summary || null);
      } else {
        setShiftsError('Unable to refresh your assigned shifts.');
      }
      setShiftsLoading(false);
      if (res.status === 401) {
        const verified = await confirmSessionStillAuthenticated();
        if (verified === 'invalid') {
          await clearSensitiveOfflineCache();
          router.push('/staff/login?next=/staff');
        }
        return;
      }
      if (!res.ok) {
        const errJson = (await res.json().catch(() => ({}))) as {
          error?: string;
          code?: string;
          requiresDepartmentAssignment?: boolean;
        };
        if (
          res.status === 409 ||
          res.status === 404 ||
          errJson.requiresDepartmentAssignment ||
          errJson.code === 'NO_ASSIGNED_DEPARTMENT' ||
          errJson.code === 'DEPARTMENT_INACTIVE'
        ) {
          setWorkspaceError({
            title: 'No Department Assigned',
            message:
              errJson.error ||
              'No active department is assigned to your account. Please contact your manager or CEO to receive a department assignment.',
            code: errJson.code,
          });
        } else if (res.status === 403) {
          setWorkspaceError({
            title: 'Workspace Access Restricted',
            message: errJson.error || 'Your account does not have permission to access this staff workspace.',
            code: errJson.code,
          });
        } else {
          setWorkspaceError({
            title: 'Workspace Unavailable',
            message: errJson.error || 'Unable to load your staff operations workspace. Please sign out and try again.',
            code: errJson.code,
          });
        }
        return;
      }
      const json = (await res.json()) as StaffWorkspace;
      setWorkspace(json);
      if (json.notificationPreferences) setNotifPrefs(json.notificationPreferences);
      if (menuRes.ok) {
        const menuJson = await menuRes.json();
        setStaffMenu(menuJson);
        await saveAuthorizedCache('staff_menu_latest', menuJson);
      }
      await saveAuthorizedCache('staff_workspace_latest', json);
      if (json.products?.length > 0) {
        setStockForm((p) => (p.productId ? p : { ...p, productId: json.products[0].id }));
      }
    } catch {
      const [cached, cachedMenu] = await Promise.all([
        loadAuthorizedCache<StaffWorkspace>('staff_workspace_latest'),
        loadAuthorizedCache<typeof staffMenu>('staff_menu_latest'),
      ]);
      if (cached) setWorkspace(cached);
      if (cachedMenu) setStaffMenu(cachedMenu);
      setShiftsLoading(false);
    }
  }, [router, selectedDeptId]);

  const loadAssignedShifts = useCallback(async () => {
    setShiftsLoading(true);
    setShiftsError('');
    try {
      const hrRes = await fetch('/api/staff/hr', { cache: 'no-store' });
      if (!hrRes.ok) {
        const j = (await hrRes.json().catch(() => ({}))) as { error?: string };
        setShiftsError(j.error || 'Could not load assigned shifts.');
        return;
      }
      const hrJson = (await hrRes.json()) as {
        schedules?: StaffAssignedShiftItem[];
        summary?: StaffShiftsSummary;
      };
      setStaffSchedules(Array.isArray(hrJson.schedules) ? hrJson.schedules : []);
      setStaffShiftSummary(hrJson.summary || null);
    } catch {
      setShiftsError('Network error while refreshing shifts.');
    } finally {
      setShiftsLoading(false);
    }
  }, []);

  const hasWorkspace = Boolean(workspace);

  useEffect(() => {
    loadWorkspace();
  }, [loadWorkspace]);

  useEffect(() => {
    if (!hasWorkspace) return;
    let sseOpen = false;
    let rtOpen = false;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleRefresh = () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        if (typeof document === 'undefined' || document.visibilityState === 'visible') {
          loadWorkspace();
        }
      }, 250);
    };

    const unsubRealtime = subscribeRealtimeChannels({
      departmentId: selectedDeptId || undefined,
      onConnectionChange: (ok) => {
        rtOpen = ok;
      },
      onEvent: () => {
        scheduleRefresh();
      },
    });

    const qs = selectedDeptId ? `?departmentId=${encodeURIComponent(selectedDeptId)}` : '';
    const es = new EventSource(`/api/staff/orders/stream${qs}`);
    let hasConnectedOnce = false;
    es.addEventListener('connected', () => {
      const isReconnect = hasConnectedOnce;
      hasConnectedOnce = true;
      sseOpen = true;
      if (isReconnect) {
        scheduleRefresh();
      }
    });
    es.addEventListener('department_event', () => {
      scheduleRefresh();
    });
    es.onerror = () => {
      sseOpen = false;
    };

    // Fallback polling only when both Supabase Realtime & SSE are disconnected and tab is visible
    const id = setInterval(() => {
      if (!sseOpen && !rtOpen && typeof document !== 'undefined' && document.visibilityState === 'visible') {
        loadWorkspace();
      }
    }, 30_000);

    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        loadWorkspace();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      unsubRealtime();
      es.close();
      clearInterval(id);
      if (debounceTimer) clearTimeout(debounceTimer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [hasWorkspace, loadWorkspace, selectedDeptId]);

  const loadDamageReports = useCallback(async () => {
    try {
      const res = await fetch('/api/staff/damaged-goods', { cache: 'no-store' });
      if (res.ok) {
        const j = await res.json();
        setDamageReports(j.reports || []);
      }
    } catch {
      // keep existing state
    }
  }, []);

  const loadStaffTables = useCallback(async () => {
    try {
      const res = await fetch('/api/staff/tables', { cache: 'no-store' });
      if (res.ok) {
        const j = await res.json();
        setStaffTables(j.tables || []);
      }
    } catch {
      // keep existing state
    }
  }, []);

  useEffect(() => {
    if (!hasWorkspace) return;
    if (activeTab === 'inventory') loadDamageReports();
    if (activeTab === 'tables') loadStaffTables();
  }, [activeTab, hasWorkspace, loadDamageReports, loadStaffTables]);

  const handleSignOut = async () => {
    setSigningOut(true);
    try {
      await fetch('/api/auth/logout', { method: 'POST' }).catch(() => {});
      await clearSensitiveOfflineCache();
      router.push('/staff/login');
    } finally {
      setSigningOut(false);
    }
  };

  if (workspaceError) {
    return (
      <div className="min-h-screen bg-[var(--bg-app)] flex items-center justify-center p-6">
        <div className="w-full max-w-md rounded-2xl border border-amber-500/40 bg-[var(--bg-surface)] p-6 space-y-4 shadow-2xl text-center">
          <div className="w-12 h-12 rounded-2xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center mx-auto">
            <AlertTriangle className="w-6 h-6 text-amber-400" />
          </div>
          <div className="space-y-1.5">
            <h1 className="text-lg font-bold text-[var(--text-primary)]">{workspaceError.title}</h1>
            <p className="text-xs leading-relaxed text-[var(--text-secondary)]">{workspaceError.message}</p>
            {workspaceError.title === 'No Department Assigned' && (
              <p className="text-[11px] text-amber-300/90 pt-1">
                Please contact your manager or CEO to receive a department assignment before accessing operations.
              </p>
            )}
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2 pt-2">
            <button
              type="button"
              onClick={loadWorkspace}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] hover:bg-[var(--bg-surface)] px-4 py-2 text-xs font-semibold"
            >
              Retry
            </button>
            <button
              type="button"
              disabled={signingOut}
              onClick={handleSignOut}
              className="inline-flex items-center gap-1.5 rounded-xl bg-rose-600 hover:bg-rose-500 disabled:opacity-50 text-white px-4 py-2 text-xs font-semibold"
            >
              <LogOut className="w-3.5 h-3.5" />
              {signingOut ? 'Signing Out...' : 'Sign Out'}
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!workspace) {
    return (
      <BrandLoadingScreen
        label="Loading Department Operations Workspace..."
        sublabel="Powered by HOSPITALITY OS"
      />
    );
  }

  const { session, business, branch, department, products, departmentOrders, transactions, closingReports } = workspace;
  const currency = business.currency || 'NGN';
  const isSecurityRole =
    Boolean(workspace.securityMode) || session.role === 'security' || department?.type === 'security';
  const isReception = !isSecurityRole && department?.type === 'reception';
  const deptIdSafe = department?.id || '';
  const deptNameSafe = department?.name || (isSecurityRole ? 'Security & Gate Operations' : 'Operations');
  const perms = session.permissions || [];
  const hasPerm = (p: string) => session.role === 'ceo' || perms.includes(p);

  const navItems: NavItem[] = isSecurityRole
    ? [
        { id: 'dashboard', label: 'Security Desk', icon: <Shield className="w-4 h-4" /> },
        ...(department && hasPerm('shift.open_close')
          ? [{ id: 'shift', label: 'Shift Handover', icon: <Lock className="w-4 h-4" /> }]
          : []),
        { id: 'profile', label: 'Profile', icon: <User className="w-4 h-4" /> },
      ]
    : [
        { id: 'dashboard', label: 'Dashboard', icon: <LayoutDashboard className="w-4 h-4" /> },
        ...(hasPerm('billing.add_charge')
          ? [{ id: 'add-bill', label: 'Add Customer Bill', icon: <Receipt className="w-4 h-4" /> }]
          : []),
        ...(isReception || hasPerm('pos.orders.manage') || hasPerm('pos.orders.view')
          ? [
              {
                id: 'orders',
                label: isReception ? 'Bookings & Rooms' : 'Orders & POS',
                icon: isReception ? (
                  <ClipboardList className="w-4 h-4" />
                ) : department?.type === 'bar' ? (
                  <Wine className="w-4 h-4" />
                ) : (
                  <ChefHat className="w-4 h-4" />
                ),
                badge: departmentOrders.filter((o) => !['completed', 'cancelled'].includes(o.status)).length,
              },
            ]
          : []),
        ...(hasPerm('inventory.view') || hasPerm('pos.orders.manage')
          ? [{ id: 'products', label: 'Products & Menu', icon: <ShoppingBag className="w-4 h-4" /> }]
          : []),
        ...(hasPerm('inventory.view')
          ? [{ id: 'inventory', label: 'Inventory & Waste', icon: <Package className="w-4 h-4" /> }]
          : []),
        ...(hasPerm('tables.manage')
          ? [{ id: 'tables', label: 'Tables & QR', icon: <ClipboardList className="w-4 h-4" /> }]
          : []),
        ...(hasPerm('pos.payments.collect') || hasPerm('pos.orders.view')
          ? [{ id: 'transactions', label: 'Transactions', icon: <DollarSign className="w-4 h-4" /> }]
          : []),
        ...(hasPerm('pos.payments.collect')
          ? [{ id: 'cashier', label: 'Cashier Drawer', icon: <Wallet className="w-4 h-4" /> }]
          : []),
        ...(department
          ? [{ id: 'approvals', label: 'Counts & Approvals', icon: <Send className="w-4 h-4" /> }]
          : []),
        ...(department && hasPerm('shift.open_close')
          ? [{ id: 'shift', label: 'Shift Closing', icon: <Lock className="w-4 h-4" /> }]
          : []),
        { id: 'reports', label: 'Reports', icon: <FileText className="w-4 h-4" /> },
        { id: 'profile', label: 'Profile', icon: <User className="w-4 h-4" /> },
      ];

  const handleAdvanceStatus = async (deptOrderId: string, nextStatus: string) => {
    const res = await fetch(`/api/staff/orders/${deptOrderId}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: nextStatus }),
    });
    if (res.ok) {
      setFeedback(`Order updated to ${nextStatus.toUpperCase()}.`);
      loadWorkspace();
    }
  };

  const handleSubmitPosOrder = async () => {
    if (posItems.length === 0) return;
    const subtotal = posItems.reduce((a, b) => a + b.unitPrice * b.quantity, 0);
    const total = subtotal * (1 + (business.tax_rate + business.service_charge_rate) / 100);
    const cardSplitAmt = Number(posSplitCard || 0);
    const payments =
      cardSplitAmt > 0 && cardSplitAmt < total
        ? [
            { method: 'pos_card' as const, amount: cardSplitAmt },
            { method: posPayMethod, amount: Math.round((total - cardSplitAmt) * 100) / 100 },
          ]
        : [{ method: posPayMethod, amount: Math.round(total * 100) / 100 }];

    const payload = {
      branchId: branch.id,
      departmentId: deptIdSafe,
      customerName: posCustomer || 'Walk-in Guest',
      orderType: 'dine_in',
      tableOrRoomLabel: posLabel,
      items: posItems.map((i) => ({ productId: i.productId, quantity: i.quantity, servingUnit: i.servingUnit })),
      payments,
    };

    if (!navigator.onLine) {
      const clientTxId = `off-ord-${crypto.randomUUID()}`;
      await enqueueOfflineTx({
        clientTxId,
        type: 'pos_order',
        label: `POS Order (${posItems.length} items)`,
        createdAt: new Date().toISOString(),
        employeeName: session.fullName,
        status: 'pending',
        payload,
      });
      window.dispatchEvent(new Event('hos-offline-queue-updated'));
      setPosItems([]);
      setFeedback(`Offline mode active: order queued locally (${clientTxId}).`);
      return;
    }

    const res = await fetch('/api/staff/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const json = await res.json();
    if (!res.ok) {
      setFeedback(json.error || 'Failed to record sale');
      return;
    }
    setPosItems([]);
    setPosSplitCard('');
    setFeedback(`Sale ${json.orderRef} recorded and stock updated.`);
    loadWorkspace();
  };

  const handleDamagePhotoUpload = async (file: File) => {
    if (file.size > 4 * 1024 * 1024) {
      setFeedback('Damage evidence photo must be 4 MB or smaller.');
      return;
    }
    setUploadingDamagePhoto(true);
    try {
      const fd = new FormData();
      fd.append('purpose', 'damage_evidence');
      fd.append('file', file);
      const res = await fetch('/api/upload', { method: 'POST', body: fd });
      const json = await res.json();
      if (!res.ok) {
        setFeedback(json.error || 'Could not upload damage photo.');
        return;
      }
      setDamagePhotos((prev) => [...prev, String(json.url)].slice(0, 5));
      setFeedback('Damage evidence photo uploaded.');
    } finally {
      setUploadingDamagePhoto(false);
    }
  };

  const handleSaveStaffTable = async (e: React.FormEvent) => {
    e.preventDefault();
    const isEdit = Boolean(tableForm.id);
    const res = await fetch('/api/staff/tables', {
      method: isEdit ? 'PATCH' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: tableForm.id || undefined,
        branchId: branch.id,
        departmentId: department?.id || undefined,
        tableNumber: tableForm.tableNumber,
        zone: tableForm.zone,
        seats: Number(tableForm.seats || 4),
      }),
    });
    const json = await res.json();
    if (!res.ok) {
      setFeedback(json.error || 'Failed to save table');
      return;
    }
    setFeedback(isEdit ? `Table ${tableForm.tableNumber} updated.` : `Table ${tableForm.tableNumber} created.`);
    setTableForm({ id: '', tableNumber: '', zone: '', seats: '4' });
    loadStaffTables();
    loadWorkspace();
  };

  const handleStockMovement = async (e: React.FormEvent) => {
    e.preventDefault();
    const isDamagedWorkflow = stockForm.movementType === 'damaged' || stockForm.movementType === 'expired';
    const payload = {
      productId: stockForm.productId,
      movementType: stockForm.movementType,
      quantity: Number(stockForm.quantity),
      reason: stockForm.reason,
      photoUrls: isDamagedWorkflow ? damagePhotos : undefined,
    };

    if (!navigator.onLine && (stockForm.movementType === 'wastage' || isDamagedWorkflow)) {
      const prodName = products.find((p) => p.id === stockForm.productId)?.name || 'Stock Item';
      const clientTxId = `off-stk-${crypto.randomUUID()}`;
      await enqueueOfflineTx({
        clientTxId,
        type: 'stock_wastage',
        label: `${stockForm.movementType.toUpperCase()}: ${prodName} (${stockForm.quantity})`,
        createdAt: new Date().toISOString(),
        employeeName: session.fullName,
        status: 'pending',
        payload,
      });
      window.dispatchEvent(new Event('hos-offline-queue-updated'));
      setFeedback(`Offline mode: stock ${stockForm.movementType} queued locally (${clientTxId}).`);
      setStockForm((p) => ({ ...p, reason: '' }));
      setDamagePhotos([]);
      return;
    }

    if (isDamagedWorkflow) {
      const res = await fetch('/api/staff/damaged-goods', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          productId: stockForm.productId,
          quantityDamaged: Number(stockForm.quantity),
          damageReason: stockForm.movementType,
          description: stockForm.reason,
          photoUrls: damagePhotos,
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        setFeedback(json.error || 'Could not submit damaged/expired goods report');
        return;
      }
      setFeedback(
        `Submitted report ${json.reportRef || ''} pending CEO approval — stock remains unchanged until approved.`
      );
      setStockForm((p) => ({ ...p, reason: '' }));
      setDamagePhotos([]);
      loadDamageReports();
      return;
    }

    const res = await fetch('/api/staff/inventory', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const json = await res.json();
    if (!res.ok) {
      setFeedback(json.error || 'Action blocked');
      return;
    }
    setFeedback(`Inventory movement recorded. New qty: ${json.newQty}`);
    setStockForm((p) => ({ ...p, reason: '' }));
    loadWorkspace();
  };

  const todaySalesTotal = transactions
    .filter((t) => t.payment_type !== 'refund' && t.created_at.slice(0, 10) === new Date().toISOString().slice(0, 10))
    .reduce((a, b) => a + b.amount, 0);

  return (
    <PortalShell
      portalTitle={`${business.name} — ${deptNameSafe}`}
      subtitle={`${branch.name} • Shift Date: ${workspace.activeShift?.business_date || 'Live Branch Operations'}`}
      businessLogoUrl={String(business.logo_url || '')}
      userId={sessionUserId}
      userName={session.fullName}
      userRoleLabel={`${session.role?.toUpperCase()} • ${deptNameSafe}`}
      sessionPolicy={sessionPolicy}
      logoutRedirectPath="/staff/login"
      navItems={navItems}
      activeTab={activeTab}
      onSelectTab={setActiveTab}
      showOfflineBar
      onSynced={loadWorkspace}
    >
      <div className="space-y-5">
        {/* Top Department Quick Bar */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            {workspace.availableDepartments.length > 1 && (
              <select
                value={deptIdSafe}
                onChange={(e) => setSelectedDeptId(e.target.value)}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium"
              >
                {workspace.availableDepartments.map((d) => (
                  <option key={d.id} value={d.id}>
                    Switch Dept: {d.name}
                  </option>
                ))}
              </select>
            )}
            {feedback && (
              <span className="text-xs px-3 py-1.5 rounded-xl bg-sky-500/15 text-sky-400 border border-sky-500/30">
                {feedback}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {!isSecurityRole && (
              <NotificationPrefsBar
                pendingNewCount={departmentOrders.filter((o) => o.status === 'received').length}
                prefs={notifPrefs}
                onSaved={(next) => setNotifPrefs(next)}
              />
            )}
            {!isSecurityRole && hasPerm('billing.add_charge') && (
              <button
                type="button"
                onClick={() => setActiveTab('add-bill')}
                className="inline-flex items-center gap-1.5 rounded-xl bg-sky-600 hover:bg-sky-500 text-white px-3.5 py-2 text-xs font-bold shadow"
              >
                <Receipt className="w-3.5 h-3.5" /> ADD CUSTOMER BILL / ORDER
              </button>
            )}
            {department && hasPerm('shift.open_close') && (
              <button
                type="button"
                onClick={() => setActiveTab('shift')}
                className="inline-flex items-center gap-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-white px-4 py-2 text-xs font-bold shadow"
              >
                <Lock className="w-3.5 h-3.5" /> END SALES / CLOSE SHIFT
              </button>
            )}
          </div>
        </div>

        {/* ADD CUSTOMER BILL / WALK-IN ORDER */}
        {activeTab === 'add-bill' && department && (
          <AddCustomerBillPanel
            branchId={branch.id}
            departmentId={deptIdSafe}
            departmentName={deptNameSafe}
            currency={currency}
            taxRate={business.tax_rate}
            serviceChargeRate={business.service_charge_rate}
            employeeName={session.fullName}
            canCollectPayment={hasPerm('pos.payments.collect')}
            products={products}
            onBilled={loadWorkspace}
            onViewReceipt={(fId) => setReceiptFolioId(fId)}
          />
        )}

        {/* DASHBOARD */}
        {activeTab === 'dashboard' && (
          <div className="space-y-6">
            <StaffAssignedShiftsPanel
              schedules={staffSchedules}
              summary={staffShiftSummary}
              loading={shiftsLoading}
              error={shiftsError}
              onRefresh={loadAssignedShifts}
            />
            {isSecurityRole ? (
              <SecurityOperationsPanel branchId={branch.id} />
            ) : isReception ? (
              <ReceptionPanel currency={currency} employeeName={session.fullName} branchId={branch.id} />
            ) : (
              <>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
                  <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
                    <div className="text-xs text-[var(--text-secondary)]">Pending Queue</div>
                    <div className="text-2xl font-bold mt-1 tabular-nums text-amber-400">
                      {departmentOrders.filter((o) => !['completed', 'cancelled'].includes(o.status)).length}
                    </div>
                  </div>
                  <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
                    <div className="text-xs text-[var(--text-secondary)]">Today Dept Collections</div>
                    <div className="text-2xl font-bold mt-1 tabular-nums text-emerald-400">
                      {formatMoney(todaySalesTotal, currency)}
                    </div>
                  </div>
                  <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
                    <div className="text-xs text-[var(--text-secondary)]">Catalogue Items</div>
                    <div className="text-2xl font-bold mt-1 tabular-nums">{products.length}</div>
                  </div>
                  <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
                    <div className="text-xs text-[var(--text-secondary)]">Low Stock Warnings</div>
                    <div className="text-2xl font-bold mt-1 tabular-nums text-rose-400">
                      {products.filter((p) => p.current_qty <= p.min_stock_level).length}
                    </div>
                  </div>
                </div>

                {/* Live Incoming Queue */}
                <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4">
                  <h2 className="text-sm font-semibold">Incoming {deptNameSafe} Order Queue</h2>
                  {departmentOrders.filter((o) => !['completed', 'cancelled'].includes(o.status)).length === 0 ? (
                    <div className="py-8 text-center text-xs text-[var(--text-secondary)]">
                      No active orders in queue right now.
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      {departmentOrders
                        .filter((o) => !['completed', 'cancelled'].includes(o.status))
                        .map((ord) => {
                          const nextSt = NEXT_ORDER_STATUS[ord.status];
                          return (
                            <div
                              key={ord.id}
                              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 p-4 space-y-3"
                            >
                              <div className="flex items-center justify-between text-xs gap-2">
                                <span className="font-mono font-bold text-sky-400">{ord.order_ref}</span>
                                <div className="flex items-center gap-1.5">
                                  {ord.escalated_at && ord.status === 'received' && (
                                    <span className="px-2 py-0.5 rounded-full bg-rose-500/20 text-rose-300 font-bold uppercase text-[10px]">
                                      SLA Overdue
                                    </span>
                                  )}
                                  <span className="px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-400 font-semibold uppercase">
                                    {ord.status}
                                  </span>
                                </div>
                              </div>
                              <div className="text-xs">
                                <strong>{ord.customer_name}</strong> • {ord.order_type.replace('_', ' ')}{' '}
                                {ord.table_or_room_label ? `(${ord.table_or_room_label})` : ''}
                                {ord.estimated_prep_minutes && (
                                  <span className="ml-2 text-emerald-400 font-semibold">
                                    • ETA: {ord.estimated_prep_minutes}m
                                    {ord.estimated_ready_at
                                      ? ` (~${new Date(ord.estimated_ready_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})`
                                      : ''}
                                  </span>
                                )}
                              </div>
                              {ord.delivery_ref && (
                                <div className="text-[11px] text-sky-300 bg-sky-500/10 px-2.5 py-1 rounded-lg">
                                  Delivery {ord.delivery_ref} ({String(ord.delivery_status || '').replace(/_/g, ' ')})
                                  {ord.rider_name ? ` • Rider: ${ord.rider_name}` : ''}
                                </div>
                              )}
                              {ord.special_instructions && (
                                <div className="text-[11px] text-amber-300 bg-amber-500/10 px-2.5 py-1 rounded-lg">
                                  Note: {ord.special_instructions}
                                </div>
                              )}
                              <ul className="text-xs space-y-1">
                                {ord.items.map((it) => (
                                  <li key={it.id} className="flex justify-between">
                                    <span>
                                      {it.quantity}× {it.product_name} ({it.serving_unit})
                                    </span>
                                    <span className="tabular-nums">{formatMoney(it.line_total, currency)}</span>
                                  </li>
                                ))}
                              </ul>
                              <div className="flex flex-wrap gap-2 pt-1">
                                {ord.status === 'received' ? (
                                  <>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setRespondModal({
                                          deptOrderId: ord.id,
                                          orderRef: ord.order_ref,
                                          customerName: ord.customer_name,
                                          mode: 'accept',
                                          defaultMinutes: Number(ord.estimated_prep_minutes || 20),
                                        })
                                      }
                                      className="flex-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white py-2 px-3 text-xs font-bold"
                                    >
                                      ACCEPT ORDER (Set ETA)
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setRespondModal({
                                          deptOrderId: ord.id,
                                          orderRef: ord.order_ref,
                                          customerName: ord.customer_name,
                                          mode: 'reject',
                                          defaultMinutes: 20,
                                        })
                                      }
                                      className="rounded-lg border border-rose-500/40 text-rose-400 px-3 py-2 text-xs font-semibold"
                                    >
                                      REJECT
                                    </button>
                                  </>
                                ) : (
                                  <>
                                    {ord.status === 'ready' && ord.order_type === 'delivery' && (
                                      <button
                                        type="button"
                                        onClick={() => handleAdvanceStatus(ord.id, 'out_for_delivery')}
                                        className="rounded-lg bg-sky-600 hover:bg-sky-500 text-white px-3 py-1.5 text-xs font-semibold"
                                      >
                                        Out for Delivery
                                      </button>
                                    )}
                                    {nextSt && (
                                      <button
                                        type="button"
                                        onClick={() => handleAdvanceStatus(ord.id, nextSt)}
                                        className="flex-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white py-1.5 text-xs font-semibold capitalize"
                                      >
                                        Mark {nextSt}
                                      </button>
                                    )}
                                    {['accepted', 'preparing'].includes(ord.status) && (
                                      <button
                                        type="button"
                                        onClick={() =>
                                          setRespondModal({
                                            deptOrderId: ord.id,
                                            orderRef: ord.order_ref,
                                            customerName: ord.customer_name,
                                            mode: 'request_more_time',
                                            defaultMinutes: Number(ord.estimated_prep_minutes || 25) + 10,
                                          })
                                        }
                                        className="px-3 rounded-lg border border-amber-500/40 text-amber-300 text-xs font-semibold"
                                      >
                                        + More Time
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      onClick={() => handleAdvanceStatus(ord.id, 'cancelled')}
                                      className="px-3 rounded-lg border border-rose-500/40 text-rose-400 text-xs"
                                    >
                                      Cancel
                                    </button>
                                  </>
                                )}
                              </div>
                            </div>
                          );
                        })}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        )}

        {/* ORDERS / POS */}
        {activeTab === 'orders' && (
          isReception ? (
            <ReceptionPanel currency={currency} employeeName={session.fullName} branchId={branch.id} />
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
              <div className="lg:col-span-2 grid grid-cols-1 sm:grid-cols-2 gap-3">
                {products
                  .filter((p) => p.product_type !== 'ingredient' && p.selling_price > 0 && p.is_available)
                  .map((p) => (
                    <div key={p.id} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 flex flex-col justify-between gap-2">
                      <div>
                        <div className="flex justify-between items-start gap-2">
                          <h3 className="font-semibold text-sm">{p.name}</h3>
                          <span className="font-bold text-sm tabular-nums text-emerald-400">
                            {formatMoney(p.selling_price, currency)}
                          </span>
                        </div>
                        <div className="text-[11px] text-[var(--text-secondary)]">
                          Stock: {p.current_qty} {p.is_fractional ? 'bottles' : p.unit}
                          {p.is_fractional ? ` • Open bottle: ${p.open_bottle_remaining_ml} mL` : ''}
                        </div>
                      </div>
                      <div className="flex gap-2 pt-1">
                        <button
                          type="button"
                          onClick={() =>
                            setPosItems((prev) => {
                              const idx = prev.findIndex((x) => x.productId === p.id && x.servingUnit === p.unit);
                              if (idx >= 0) {
                                const copy = [...prev];
                                copy[idx].quantity += 1;
                                return copy;
                              }
                              return [...prev, { productId: p.id, name: p.name, unitPrice: p.selling_price, quantity: 1, servingUnit: p.unit }];
                            })
                          }
                          className="flex-1 inline-flex items-center justify-center gap-1 rounded-xl bg-sky-600 hover:bg-sky-500 text-white py-1.5 text-xs font-semibold"
                        >
                          <Plus className="w-3.5 h-3.5" /> Add {p.unit}
                        </button>
                        {p.is_fractional === 1 && p.bottle_volume_ml > 0 && p.serving_size_ml > 0 && (
                          <button
                            type="button"
                            onClick={() => {
                              const bottlePrice = Math.round(p.selling_price * (p.bottle_volume_ml / p.serving_size_ml) * 100) / 100;
                              setPosItems((prev) => [
                                ...prev,
                                { productId: p.id, name: `${p.name} (Full Bottle)`, unitPrice: bottlePrice, quantity: 1, servingUnit: 'bottle' },
                              ]);
                            }}
                            className="px-3 rounded-xl border border-[var(--border-subtle)] text-xs font-medium"
                          >
                            + Bottle
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
              </div>

              {/* POS Ticket */}
              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4 h-fit text-xs">
                <h3 className="text-sm font-semibold">Department POS Ticket</h3>
                <input
                  value={posCustomer}
                  onChange={(e) => setPosCustomer(e.target.value)}
                  placeholder="Guest Name"
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
                <input
                  value={posLabel}
                  onChange={(e) => setPosLabel(e.target.value)}
                  placeholder="Table / Room #"
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
                <div className="space-y-1.5 max-h-48 overflow-y-auto border-y border-[var(--border-subtle)] py-2">
                  {posItems.length === 0 ? (
                    <div className="text-[var(--text-secondary)] py-4 text-center">Select items from the left</div>
                  ) : (
                    posItems.map((it, idx) => (
                      <div key={`${it.productId}-${idx}`} className="flex justify-between items-center">
                        <span>
                          {it.quantity}× {it.name}
                        </span>
                        <div className="flex items-center gap-2">
                          <span className="tabular-nums font-semibold">{formatMoney(it.unitPrice * it.quantity, currency)}</span>
                          <button
                            type="button"
                            onClick={() => setPosItems((p) => p.filter((_, i) => i !== idx))}
                            className="text-rose-400"
                          >
                            ×
                          </button>
                        </div>
                      </div>
                    ))
                  )}
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <select
                    value={posPayMethod}
                    onChange={(e) => setPosPayMethod(e.target.value as 'cash' | 'pos_card' | 'bank_transfer')}
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
                  >
                    <option value="cash">Cash</option>
                    <option value="pos_card">POS Card</option>
                    <option value="bank_transfer">Transfer</option>
                  </select>
                  <input
                    type="number"
                    value={posSplitCard}
                    onChange={(e) => setPosSplitCard(e.target.value)}
                    placeholder="Split Card Amt"
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
                  />
                </div>
                <button
                  type="button"
                  disabled={posItems.length === 0}
                  onClick={handleSubmitPosOrder}
                  className="w-full rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white py-2.5 font-bold disabled:opacity-50"
                >
                  Complete Sale ({formatMoney(posItems.reduce((a, b) => a + b.unitPrice * b.quantity, 0) * (1 + (business.tax_rate + business.service_charge_rate) / 100), currency)})
                </button>
              </div>
            </div>
          )
        )}

        {/* PRODUCTS & LIVE SMART MENU OVERRIDE */}
        {activeTab === 'products' && (
          <div className="space-y-4">
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 overflow-x-auto space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold">Today&apos;s Department Live Menu & Sold-Out Override</h2>
                  <p className="text-[11px] text-[var(--text-secondary)]">
                    {staffMenu.localClock
                      ? `${staffMenu.localClock.weekdayName || ''}, ${staffMenu.localClock.localDate} ${staffMenu.localClock.currentHHmm || ''} (${staffMenu.localClock.timezone}) — Instant sync to Customer Portal & QR Menus`
                      : 'Toggle live sold-out or available status for today.'}
                  </p>
                </div>
              </div>
              <table className="w-full text-xs text-left">
                <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                  <tr>
                    <th className="py-2 pr-3">Product / Meal</th>
                    <th className="py-2 pr-3">Price</th>
                    <th className="py-2 pr-3">Today&apos;s Schedule Status</th>
                    <th className="py-2 pr-3">Updated By</th>
                    <th className="py-2">Live Customer Menu Control</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {staffMenu.items.map((item) => {
                    const isOut = Number(item.sold_out_manual) === 1 || item.availabilityStatus === 'SOLD_OUT';
                    return (
                    <tr key={item.id}>
                      <td className="py-2.5 pr-3 font-semibold">{item.name}</td>
                      <td className="py-2.5 pr-3 tabular-nums">{formatMoney(Number(item.selling_price || 0), currency)}</td>
                      <td className="py-2.5 pr-3">
                        <span
                          className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                            item.availabilityStatus === 'AVAILABLE_TODAY'
                              ? 'bg-emerald-500/15 text-emerald-400'
                              : item.availabilityStatus === 'SOLD_OUT'
                                ? 'bg-rose-500/15 text-rose-400'
                                : 'bg-amber-500/15 text-amber-400'
                          }`}
                        >
                          {item.availabilityLabel}
                        </span>
                        {item.sold_out_reason && <div className="text-[10px] text-[var(--text-secondary)] mt-0.5">{item.sold_out_reason}</div>}
                      </td>
                      <td className="py-2.5 pr-3 text-[11px] text-[var(--text-secondary)]">
                        {item.availability_updated_by || 'Auto Scheduler'}
                      </td>
                      <td className="py-2.5">
                        <button
                          type="button"
                          onClick={async () => {
                            const nextAvail = isOut;
                            const res = await fetch('/api/staff/menu', {
                              method: 'POST',
                              headers: { 'Content-Type': 'application/json' },
                              body: JSON.stringify({
                                productId: item.id,
                                available: nextAvail,
                                reason: nextAvail ? 'Fresh batch ready' : 'Out of stock in kitchen/bar',
                              }),
                            });
                            if (res.ok) {
                              setFeedback(
                                nextAvail
                                  ? `${item.name} marked AVAILABLE on customer portal.`
                                  : `${item.name} marked SOLD OUT on customer portal.`
                              );
                              loadWorkspace();
                            }
                          }}
                          className={`px-3 py-1 rounded-xl text-[11px] font-bold ${
                            isOut
                              ? 'bg-emerald-600 text-white'
                              : 'border border-rose-500/40 text-rose-400 hover:bg-rose-500/10'
                          }`}
                        >
                          {isOut ? 'MARK AS AVAILABLE' : 'MARK AS SOLD OUT'}
                        </button>
                      </td>
                    </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 overflow-x-auto space-y-3">
              <h2 className="text-sm font-semibold">Department Stock Items & Quick Toggle</h2>
              <table className="w-full text-xs text-left">
                <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                  <tr>
                    <th className="py-2 pr-3">Product</th>
                    <th className="py-2 pr-3">Type</th>
                    <th className="py-2 pr-3">Price</th>
                    <th className="py-2 pr-3">Stock</th>
                    <th className="py-2">Active Flag</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {products.map((p) => (
                    <tr key={p.id}>
                      <td className="py-2.5 pr-3">
                        <div className="font-semibold">{p.name}</div>
                        <div className="text-[11px] text-[var(--text-secondary)]">{p.sku}</div>
                      </td>
                      <td className="py-2.5 pr-3 capitalize">{p.product_type.replace('_', ' ')}</td>
                      <td className="py-2.5 pr-3 tabular-nums">{formatMoney(p.selling_price, currency)}</td>
                      <td className="py-2.5 pr-3 tabular-nums">
                        {p.current_qty} {p.unit}
                      </td>
                      <td className="py-2.5">
                        <button
                          type="button"
                          onClick={async () => {
                            await fetch('/api/staff/inventory', {
                              method: 'POST',
                              headers: { 'Content-Type': 'application/json' },
                              body: JSON.stringify({
                                action: 'toggle_availability',
                                productId: p.id,
                                isAvailable: !p.is_available,
                              }),
                            });
                            loadWorkspace();
                          }}
                          className={`px-2.5 py-1 rounded-full text-[11px] font-semibold ${
                            p.is_available ? 'bg-emerald-500/15 text-emerald-400' : 'bg-rose-500/15 text-rose-400'
                          }`}
                        >
                          {p.is_available ? 'Active' : 'Disabled'}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* INVENTORY & WASTAGE */}
        {activeTab === 'inventory' && (
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            <div className="lg:col-span-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 overflow-x-auto space-y-3">
              <h2 className="text-sm font-semibold">Department Stock Levels</h2>
              <table className="w-full text-xs text-left">
                <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                  <tr>
                    <th className="py-2 pr-3">Item</th>
                    <th className="py-2 pr-3">Current Qty</th>
                    <th className="py-2 pr-3">Min Level</th>
                    <th className="py-2">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {products.map((p) => (
                    <tr key={p.id}>
                      <td className="py-2 pr-3 font-medium">{p.name}</td>
                      <td className="py-2 pr-3 tabular-nums font-bold">
                        {p.current_qty} {p.unit}
                      </td>
                      <td className="py-2 pr-3 tabular-nums">{p.min_stock_level}</td>
                      <td className="py-2">
                        <span
                          className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                            p.current_qty <= p.min_stock_level
                              ? 'bg-rose-500/15 text-rose-400'
                              : 'bg-emerald-500/15 text-emerald-400'
                          }`}
                        >
                          {p.current_qty <= p.min_stock_level ? 'Low Stock' : 'Healthy'}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <form onSubmit={handleStockMovement} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 text-xs h-fit">
              <h3 className="text-sm font-semibold">Report Damaged / Expired / Stock Movement</h3>
              <div>
                <label className="block text-[var(--text-secondary)] mb-1">Product / Ingredient</label>
                <select
                  value={stockForm.productId}
                  onChange={(e) => setStockForm((p) => ({ ...p, productId: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                >
                  {products.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({p.current_qty} {p.unit})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-[var(--text-secondary)] mb-1">Movement Type</label>
                <select
                  value={stockForm.movementType}
                  onChange={(e) => setStockForm((p) => ({ ...p, movementType: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                >
                  <option value="wastage">Wastage / Spoilage</option>
                  <option value="damaged">Damaged / Breakage (Requires CEO Approval)</option>
                  <option value="expired">Expired Product / Expiry Loss (Requires CEO Approval)</option>
                  <option value="returned">Returned to Stock</option>
                  <option value="consumed">Manual Kitchen/Bar Consumption</option>
                </select>
              </div>
              <div>
                <label className="block text-[var(--text-secondary)] mb-1">Quantity</label>
                <input
                  type="number"
                  min="0.01"
                  step="0.01"
                  required
                  value={stockForm.quantity}
                  onChange={(e) => setStockForm((p) => ({ ...p, quantity: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-[var(--text-secondary)] mb-1">Reason *</label>
                <input
                  required
                  value={stockForm.reason}
                  onChange={(e) => setStockForm((p) => ({ ...p, reason: e.target.value }))}
                  placeholder="Describe reason..."
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
              {(stockForm.movementType === 'damaged' || stockForm.movementType === 'expired') && (
                <div className="space-y-2 rounded-xl border border-amber-500/30 bg-amber-500/5 p-3">
                  <div className="text-[11px] text-amber-300">
                    CEO verification required: inventory will only be deducted after CEO approval.
                  </div>
                  <label className="block text-[11px] text-[var(--text-secondary)]">
                    Photo Evidence (optional, max 4 MB)
                  </label>
                  <input
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    disabled={uploadingDamagePhoto}
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) handleDamagePhotoUpload(f);
                      e.target.value = '';
                    }}
                    className="w-full text-[11px]"
                  />
                  {damagePhotos.length > 0 && (
                    <div className="text-[11px] text-emerald-400">
                      {damagePhotos.length} photo(s) attached
                    </div>
                  )}
                </div>
              )}
              <button type="submit" className="w-full rounded-xl bg-amber-600 hover:bg-amber-500 text-white py-2 font-semibold">
                {stockForm.movementType === 'damaged' || stockForm.movementType === 'expired'
                  ? 'Submit for CEO Approval'
                  : 'Log Stock Movement'}
              </button>
              {damageReports.length > 0 && (
                <div className="pt-3 border-t border-[var(--border-subtle)] space-y-1.5">
                  <div className="text-[11px] font-semibold text-[var(--text-secondary)]">
                    Recent Damaged/Expired Reports
                  </div>
                  {damageReports.slice(0, 5).map((r) => (
                    <div key={String(r.id)} className="flex items-center justify-between text-[11px] rounded-lg bg-[var(--bg-app)] px-2.5 py-1.5">
                      <span className="truncate pr-2">
                        {String(r.report_ref)}: {String(r.product_name)} ({String(r.quantity_damaged)})
                      </span>
                      <span className={`uppercase font-bold text-[10px] ${
                        r.status === 'approved' ? 'text-emerald-400' : r.status === 'rejected' ? 'text-rose-400' : 'text-amber-300'
                      }`}>
                        {String(r.status)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </form>
          </div>
        )}

        {/* TABLES & QR MANAGEMENT */}
        {activeTab === 'tables' && hasPerm('tables.manage') && (
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 text-xs">
            <div className="lg:col-span-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 overflow-x-auto">
              <h2 className="text-sm font-semibold">Department Tables &amp; QR Access ({staffTables.length})</h2>
              <table className="w-full text-left">
                <thead>
                  <tr className="border-b border-[var(--border-subtle)] text-[var(--text-secondary)]">
                    <th className="py-2 pr-3">Table</th>
                    <th className="py-2 pr-3">Zone</th>
                    <th className="py-2 pr-3">Seats</th>
                    <th className="py-2 pr-3">QR Token</th>
                    <th className="py-2 text-right">Edit</th>
                  </tr>
                </thead>
                <tbody>
                  {staffTables.map((t) => (
                    <tr key={String(t.id)} className="border-b border-[var(--border-subtle)]/50">
                      <td className="py-2 pr-3 font-semibold">{String(t.table_number)}</td>
                      <td className="py-2 pr-3">{String(t.zone || 'Main')}</td>
                      <td className="py-2 pr-3">{String(t.seats || 4)}</td>
                      <td className="py-2 pr-3 font-mono text-[11px] text-sky-300">{String(t.qr_token || '')}</td>
                      <td className="py-2 text-right">
                        <button
                          type="button"
                          onClick={() =>
                            setTableForm({
                              id: String(t.id),
                              tableNumber: String(t.table_number || ''),
                              zone: String(t.zone || ''),
                              seats: String(t.seats || 4),
                            })
                          }
                          className="px-2.5 py-1 rounded-lg border border-[var(--border-subtle)] hover:border-sky-500"
                        >
                          Edit
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <form onSubmit={handleSaveStaffTable} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 h-fit">
              <h3 className="text-sm font-semibold">{tableForm.id ? 'Edit Table' : 'Add Table & QR Code'}</h3>
              <input
                required
                placeholder="Table Number / Label (e.g. BAR-04)"
                value={tableForm.tableNumber}
                onChange={(e) => setTableForm((f) => ({ ...f, tableNumber: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
              <input
                placeholder="Zone / Floor Area"
                value={tableForm.zone}
                onChange={(e) => setTableForm((f) => ({ ...f, zone: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
              <input
                type="number"
                min="1"
                value={tableForm.seats}
                onChange={(e) => setTableForm((f) => ({ ...f, seats: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
              <div className="flex gap-2">
                <button type="submit" className="flex-1 rounded-xl bg-sky-600 text-white py-2 font-semibold">
                  {tableForm.id ? 'Save Table' : 'Create Table'}
                </button>
                {tableForm.id && (
                  <button
                    type="button"
                    onClick={() => setTableForm({ id: '', tableNumber: '', zone: '', seats: '4' })}
                    className="px-3 py-2 rounded-xl border border-[var(--border-subtle)]"
                  >
                    Cancel
                  </button>
                )}
              </div>
            </form>
          </div>
        )}

        {/* TRANSACTIONS */}
        {activeTab === 'transactions' && (
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 sm:p-5 space-y-3">
            <h2 className="text-sm font-semibold">Department Transaction Ledger</h2>
            <div className="md:hidden space-y-2.5 text-xs">
              {transactions.map((t) => (
                <div key={t.id} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-3 space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono font-bold text-sky-400 truncate">{t.payment_ref}</span>
                    <span className="font-bold tabular-nums">{formatMoney(t.amount, currency)}</span>
                  </div>
                  <div className="text-[11px] text-[var(--text-secondary)]">
                    {t.order_ref || t.booking_ref || '—'} • {t.payment_method.replace('_', ' ').toUpperCase()}
                  </div>
                  <div className="text-[10px] text-[var(--text-secondary)]">
                    By {t.recorded_by_name} • {new Date(t.created_at).toLocaleString()}
                  </div>
                </div>
              ))}
            </div>
            <div className="hidden md:block overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                <tr>
                  <th className="py-2 pr-3">Ref</th>
                  <th className="py-2 pr-3">Order / Booking</th>
                  <th className="py-2 pr-3">Channel</th>
                  <th className="py-2 pr-3">Amount</th>
                  <th className="py-2 pr-3">Recorded By</th>
                  <th className="py-2">Time</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {transactions.map((t) => (
                  <tr key={t.id}>
                    <td className="py-2 pr-3 font-mono text-sky-400">{t.payment_ref}</td>
                    <td className="py-2 pr-3">{t.order_ref || t.booking_ref || '—'}</td>
                    <td className="py-2 pr-3 uppercase">{t.payment_method.replace('_', ' ')}</td>
                    <td className="py-2 pr-3 font-bold tabular-nums">{formatMoney(t.amount, currency)}</td>
                    <td className="py-2 pr-3">{t.recorded_by_name}</td>
                    <td className="py-2 text-[var(--text-secondary)]">{new Date(t.created_at).toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
          </div>
        )}

        {/* CASHIER DRAWER */}
        {activeTab === 'cashier' && department && (
          <CashierDrawerPanel departmentId={deptIdSafe} currency={currency} onChanged={loadWorkspace} />
        )}

        {/* PHYSICAL COUNTS & MANAGEMENT APPROVALS */}
        {activeTab === 'approvals' && department && (
          <StaffApprovalsAndCountPanel
            departmentId={deptIdSafe}
            products={products}
            orders={departmentOrders}
            currency={currency}
            onChanged={loadWorkspace}
          />
        )}

        {/* SHIFT CLOSING */}
        {activeTab === 'shift' && department && (
          <ShiftClosingPanel departmentId={deptIdSafe} currency={currency} onClosed={loadWorkspace} />
        )}

        {/* DEPARTMENT REPORTS */}
        {activeTab === 'reports' && (
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 overflow-x-auto">
            <h2 className="text-sm font-semibold mb-3">Permanent Department Daily Closing Reports</h2>
            <table className="w-full text-xs text-left">
              <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                <tr>
                  <th className="py-2 pr-3">Report Ref</th>
                  <th className="py-2 pr-3">Date</th>
                  <th className="py-2 pr-3">Close Label</th>
                  <th className="py-2 pr-3">Closed By</th>
                  <th className="py-2 pr-3">Items Sold</th>
                  <th className="py-2 pr-3">Net Sales</th>
                  <th className="py-2">Closed At</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {closingReports.map((r) => (
                  <tr key={r.id}>
                    <td className="py-2 pr-3 font-mono font-bold text-sky-400">{r.report_ref}</td>
                    <td className="py-2 pr-3">{r.business_date}</td>
                    <td className="py-2 pr-3">
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                          r.close_type === 'automatically_closed'
                            ? 'bg-amber-500/15 text-amber-400'
                            : 'bg-emerald-500/15 text-emerald-400'
                        }`}
                      >
                        {r.close_type === 'automatically_closed' ? 'AUTOMATICALLY CLOSED' : 'STAFF CLOSED'}
                      </span>
                    </td>
                    <td className="py-2 pr-3">{r.closed_by_name}</td>
                    <td className="py-2 pr-3 tabular-nums">{r.items_sold_count}</td>
                    <td className="py-2 pr-3 tabular-nums font-bold">{formatMoney(r.net_sales, currency)}</td>
                    <td className="py-2 text-[var(--text-secondary)]">{new Date(r.closed_at).toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/* PROFILE & DEVICE SECURITY */}
        {activeTab === 'profile' && (
          <div className="space-y-5 max-w-2xl">
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 text-xs">
              <h2 className="text-base font-bold">Employee Account & Permissions</h2>
              <div>Name: <strong>{session.fullName}</strong></div>
              <div>Email: <strong>{session.email}</strong></div>
              <div>Role: <strong className="uppercase">{session.role}</strong></div>
              <div>Assigned Department: <strong>{deptNameSafe}</strong></div>
              <div>Branch: <strong>{branch.name}</strong></div>
              <div className="pt-2">
                <div className="text-[var(--text-secondary)] mb-1">Granted Permissions:</div>
                <div className="flex flex-wrap gap-1.5">
                  {perms.map((p) => (
                    <span key={p} className="px-2 py-0.5 rounded-md bg-[var(--bg-elevated)] font-mono text-[10px]">
                      {p}
                    </span>
                  ))}
                </div>
              </div>
              <div className="flex flex-wrap gap-2 pt-3 border-t border-[var(--border-subtle)]">
                <button
                  type="button"
                  onClick={async () => {
                    const r = await fetch('/api/staff/hr', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ action: 'clock_in' }),
                    });
                    if (r.ok) setFeedback('Attendance clock-in recorded for today.');
                  }}
                  className="rounded-xl bg-emerald-600 text-white px-3.5 py-2 font-semibold"
                >
                  Clock In Today
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    const r = await fetch('/api/staff/hr', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ action: 'clock_out' }),
                    });
                    if (r.ok) setFeedback('Attendance clock-out recorded.');
                  }}
                  className="rounded-xl border border-[var(--border-subtle)] px-3.5 py-2 font-semibold"
                >
                  Clock Out
                </button>
              </div>
            </div>
            <DeviceSessionsPanel />
          </div>
        )}
      </div>
      {receiptFolioId && <ReceiptPreviewModal folioId={receiptFolioId} onClose={() => setReceiptFolioId(null)} />}
      {respondModal && (
        <DepartmentOrderRespondModal
          mode={respondModal.mode}
          orderRef={respondModal.orderRef}
          customerName={respondModal.customerName}
          defaultMinutes={respondModal.defaultMinutes}
          onClose={() => setRespondModal(null)}
          onSubmit={async ({ estimatedPrepMinutes, reason }) => {
            const res = await fetch(`/api/staff/orders/${respondModal.deptOrderId}/respond`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                action: respondModal.mode,
                estimatedPrepMinutes,
                reason,
              }),
            });
            const json = await res.json();
            if (!res.ok) {
              throw new Error(json.error || 'Could not update order');
            }
            setFeedback(
              respondModal.mode === 'accept'
                ? `Accepted ${respondModal.orderRef} (${estimatedPrepMinutes}m prep ETA). Customer notified.`
                : respondModal.mode === 'reject'
                  ? `Rejected ${respondModal.orderRef}. Customer & management notified.`
                  : `Updated ${respondModal.orderRef} ETA to ${estimatedPrepMinutes}m.`
            );
            loadWorkspace();
          }}
        />
      )}
    </PortalShell>
  );
}
