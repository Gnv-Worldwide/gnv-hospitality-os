'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  ChefHat,
  ClipboardList,
  DollarSign,
  FileText,
  LayoutDashboard,
  Lock,
  Package,
  Plus,
  Receipt,
  Send,
  ShoppingBag,
  User,
  Wallet,
  Wine,
} from 'lucide-react';
import { PortalShell, NavItem } from '@/components/ui/PortalShell';
import { ReceptionPanel } from '@/components/staff/ReceptionPanel';
import { ShiftClosingPanel } from '@/components/staff/ShiftClosingPanel';
import { CashierDrawerPanel, StaffApprovalsAndCountPanel } from '@/components/staff/CashierAndCountPanels';
import { AddCustomerBillPanel } from '@/components/staff/AddCustomerBillPanel';
import { ReceiptPreviewModal } from '@/components/receipts/ReceiptPreviewModal';
import { formatMoney } from '@/lib/utils/format';
import { enqueueOfflineTx, loadAuthorizedCache, saveAuthorizedCache } from '@/lib/offline/idb';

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
  business: { name: string; currency: string; tax_rate: number; service_charge_rate: number };
  branch: { id: string; name: string; closing_time: string; timezone: string };
  department: { id: string; name: string; type: string; description: string };
  availableDepartments: Array<{ id: string; name: string; type: string }>;
  activeShift: { id: string; business_date: string; scheduled_close_at: string };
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
    status: string;
    subtotal: number;
    payment_status: string;
    created_at: string;
    items: Array<{ id: string; product_name: string; quantity: number; serving_unit: string; line_total: number }>;
  }>;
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
  const [selectedDeptId, setSelectedDeptId] = useState<string>('');
  const [activeTab, setActiveTab] = useState('dashboard');
  const [feedback, setFeedback] = useState<string>('');
  const [receiptFolioId, setReceiptFolioId] = useState<string | null>(null);

  // Quick POS state
  const [posItems, setPosItems] = useState<Array<{ productId: string; name: string; unitPrice: number; quantity: number; servingUnit: string }>>([]);
  const [posCustomer, setPosCustomer] = useState('Walk-in Guest');
  const [posLabel, setPosLabel] = useState('');
  const [posPayMethod, setPosPayMethod] = useState<'cash' | 'pos_card' | 'bank_transfer'>('cash');
  const [posSplitCard, setPosSplitCard] = useState('');

  // Stock Wastage / Movement state
  const [stockForm, setStockForm] = useState({ productId: '', movementType: 'wastage', quantity: '1', reason: '' });

  const loadWorkspace = useCallback(async () => {
    try {
      const qs = selectedDeptId ? `?departmentId=${encodeURIComponent(selectedDeptId)}` : '';
      const res = await fetch(`/api/staff/workspace${qs}`);
      if (res.status === 401 || res.status === 403) {
        router.push('/staff/login');
        return;
      }
      if (!res.ok) return;
      const json = (await res.json()) as StaffWorkspace;
      setWorkspace(json);
      await saveAuthorizedCache('staff_workspace_latest', json);
      if (!stockForm.productId && json.products?.length > 0) {
        setStockForm((p) => ({ ...p, productId: json.products[0].id }));
      }
    } catch {
      const cached = await loadAuthorizedCache<StaffWorkspace>('staff_workspace_latest');
      if (cached) setWorkspace(cached);
    }
  }, [router, selectedDeptId, stockForm.productId]);

  useEffect(() => {
    loadWorkspace();
    const id = setInterval(loadWorkspace, 12_000);
    return () => clearInterval(id);
  }, [loadWorkspace]);

  if (!workspace) {
    return (
      <div className="min-h-screen bg-[var(--bg-app)] flex items-center justify-center text-sm text-[var(--text-secondary)]">
        Loading department workspace...
      </div>
    );
  }

  const { session, business, branch, department, products, departmentOrders, transactions, closingReports } = workspace;
  const currency = business.currency || 'NGN';
  const isReception = department.type === 'reception';
  const perms = session.permissions || [];
  const hasPerm = (p: string) => session.role === 'ceo' || perms.includes(p);

  const navItems: NavItem[] = [
    { id: 'dashboard', label: 'Dashboard', icon: <LayoutDashboard className="w-4 h-4" /> },
    { id: 'add-bill', label: 'Add Customer Bill', icon: <Receipt className="w-4 h-4" /> },
    {
      id: 'orders',
      label: isReception ? 'Bookings & Rooms' : 'Orders & POS',
      icon: isReception ? <ClipboardList className="w-4 h-4" /> : department.type === 'bar' ? <Wine className="w-4 h-4" /> : <ChefHat className="w-4 h-4" />,
      badge: departmentOrders.filter((o) => !['completed', 'cancelled'].includes(o.status)).length,
    },
    ...(hasPerm('inventory.view') || hasPerm('pos.orders.manage')
      ? [{ id: 'products', label: 'Products & Menu', icon: <ShoppingBag className="w-4 h-4" /> }]
      : []),
    ...(hasPerm('inventory.view')
      ? [{ id: 'inventory', label: 'Inventory & Waste', icon: <Package className="w-4 h-4" /> }]
      : []),
    { id: 'transactions', label: 'Transactions', icon: <DollarSign className="w-4 h-4" /> },
    ...(hasPerm('pos.payments.collect')
      ? [{ id: 'cashier', label: 'Cashier Drawer', icon: <Wallet className="w-4 h-4" /> }]
      : []),
    { id: 'approvals', label: 'Counts & Approvals', icon: <Send className="w-4 h-4" /> },
    ...(hasPerm('shift.open_close')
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
      departmentId: department.id,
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

  const handleStockMovement = async (e: React.FormEvent) => {
    e.preventDefault();
    const res = await fetch('/api/staff/inventory', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        productId: stockForm.productId,
        movementType: stockForm.movementType,
        quantity: Number(stockForm.quantity),
        reason: stockForm.reason,
      }),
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
      portalTitle={`${business.name} — ${department.name}`}
      subtitle={`${branch.name} • Shift Date: ${workspace.activeShift.business_date}`}
      userName={session.fullName}
      userRoleLabel={`${session.role?.toUpperCase()} • ${department.name}`}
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
                value={department.id}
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
            <button
              type="button"
              onClick={() => setActiveTab('add-bill')}
              className="inline-flex items-center gap-1.5 rounded-xl bg-sky-600 hover:bg-sky-500 text-white px-3.5 py-2 text-xs font-bold shadow"
            >
              <Receipt className="w-3.5 h-3.5" /> ADD CUSTOMER BILL / ORDER
            </button>
            {hasPerm('shift.open_close') && (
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
        {activeTab === 'add-bill' && (
          <AddCustomerBillPanel
            branchId={branch.id}
            departmentId={department.id}
            departmentName={department.name}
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
            {isReception ? (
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
                  <h2 className="text-sm font-semibold">Incoming {department.name} Order Queue</h2>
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
                              <div className="flex items-center justify-between text-xs">
                                <span className="font-mono font-bold text-sky-400">{ord.order_ref}</span>
                                <span className="px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-400 font-semibold uppercase">
                                  {ord.status}
                                </span>
                              </div>
                              <div className="text-xs">
                                <strong>{ord.customer_name}</strong> • {ord.order_type.replace('_', ' ')}{' '}
                                {ord.table_or_room_label ? `(${ord.table_or_room_label})` : ''}
                              </div>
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
                                <button
                                  type="button"
                                  onClick={() => handleAdvanceStatus(ord.id, 'cancelled')}
                                  className="px-3 rounded-lg border border-rose-500/40 text-rose-400 text-xs"
                                >
                                  Cancel
                                </button>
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

        {/* PRODUCTS */}
        {activeTab === 'products' && (
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 overflow-x-auto space-y-3">
            <h2 className="text-sm font-semibold">Department Products & Recipes</h2>
            <table className="w-full text-xs text-left">
              <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                <tr>
                  <th className="py-2 pr-3">Product</th>
                  <th className="py-2 pr-3">Type</th>
                  <th className="py-2 pr-3">Price</th>
                  <th className="py-2 pr-3">Stock</th>
                  <th className="py-2">Availability</th>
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
                        {p.is_available ? 'Available' : 'Marked Out'}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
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
              <h3 className="text-sm font-semibold">Record Wastage / Damaged / Returned</h3>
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
                  <option value="damaged">Damaged / Breakage</option>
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
              <button type="submit" className="w-full rounded-xl bg-amber-600 hover:bg-amber-500 text-white py-2 font-semibold">
                Log Stock Movement
              </button>
            </form>
          </div>
        )}

        {/* TRANSACTIONS */}
        {activeTab === 'transactions' && (
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 overflow-x-auto">
            <h2 className="text-sm font-semibold mb-3">Department Transaction Ledger</h2>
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
        )}

        {/* CASHIER DRAWER */}
        {activeTab === 'cashier' && (
          <CashierDrawerPanel departmentId={department.id} currency={currency} onChanged={loadWorkspace} />
        )}

        {/* PHYSICAL COUNTS & MANAGEMENT APPROVALS */}
        {activeTab === 'approvals' && (
          <StaffApprovalsAndCountPanel
            departmentId={department.id}
            products={products}
            orders={departmentOrders}
            currency={currency}
            onChanged={loadWorkspace}
          />
        )}

        {/* SHIFT CLOSING */}
        {activeTab === 'shift' && (
          <ShiftClosingPanel departmentId={department.id} currency={currency} onClosed={loadWorkspace} />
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

        {/* PROFILE */}
        {activeTab === 'profile' && (
          <div className="max-w-lg rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 space-y-3 text-xs">
            <h2 className="text-base font-bold">Employee Account & Permissions</h2>
            <div>Name: <strong>{session.fullName}</strong></div>
            <div>Email: <strong>{session.email}</strong></div>
            <div>Role: <strong className="uppercase">{session.role}</strong></div>
            <div>Assigned Department: <strong>{department.name}</strong></div>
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
          </div>
        )}
      </div>
      {receiptFolioId && <ReceiptPreviewModal folioId={receiptFolioId} onClose={() => setReceiptFolioId(null)} />}
    </PortalShell>
  );
}
