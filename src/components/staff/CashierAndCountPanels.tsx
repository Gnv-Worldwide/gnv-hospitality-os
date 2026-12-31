'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, ClipboardCheck, Lock, Send, Wallet } from 'lucide-react';
import { formatMoney } from '@/lib/utils/format';

interface CashierDrawer {
  id: string;
  cashierName: string;
  openingCash: number;
  cashSales: number;
  cashRefunds: number;
  cashExpenses: number;
  expectedCash: number;
  actualCash: number | null;
  cashVariance: number;
  status: 'open' | 'closed';
  openedAt: string;
  closedAt: string | null;
}

export function CashierDrawerPanel({
  departmentId,
  currency,
  onChanged,
}: {
  departmentId: string;
  currency: string;
  onChanged: () => void;
}) {
  const [activeDrawer, setActiveDrawer] = useState<CashierDrawer | null>(null);
  const [history, setHistory] = useState<CashierDrawer[]>([]);
  const [openingCash, setOpeningCash] = useState('0');
  const [actualCash, setActualCash] = useState('');
  const [closeNotes, setCloseNotes] = useState('');
  const [expForm, setExpForm] = useState({ category: 'Supplies', description: '', amount: '' });
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const loadDrawer = useCallback(async () => {
    const res = await fetch(`/api/staff/cashier?departmentId=${encodeURIComponent(departmentId)}`);
    if (!res.ok) return;
    const json = await res.json();
    setActiveDrawer(json.activeDrawer || null);
    setHistory(json.history || []);
    if (json.activeDrawer && !actualCash) {
      setActualCash(String(json.activeDrawer.expectedCash));
    }
  }, [actualCash, departmentId]);

  useEffect(() => {
    loadDrawer();
  }, [loadDrawer]);

  const handleOpen = async (e: React.FormEvent) => {
    e.preventDefault();
    const res = await fetch('/api/staff/cashier', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'open', departmentId, openingCash: Number(openingCash || 0) }),
    });
    const json = await res.json();
    setMsg(res.ok ? { ok: true, text: 'Cashier drawer opened.' } : { ok: false, text: json.error });
    loadDrawer();
    onChanged();
  };

  const handleExpense = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeDrawer) return;
    const res = await fetch('/api/staff/cashier', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'expense',
        departmentId,
        cashierSessionId: activeDrawer.id,
        category: expForm.category,
        description: expForm.description,
        amount: Number(expForm.amount || 0),
      }),
    });
    const json = await res.json();
    setMsg(res.ok ? { ok: true, text: 'Cash payout expense logged against drawer.' } : { ok: false, text: json.error });
    if (res.ok) {
      setExpForm({ category: 'Supplies', description: '', amount: '' });
      loadDrawer();
    }
  };

  const handleClose = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeDrawer) return;
    const res = await fetch('/api/staff/cashier', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'close',
        departmentId,
        cashierSessionId: activeDrawer.id,
        actualCash: Number(actualCash || 0),
        notes: closeNotes,
      }),
    });
    const json = await res.json();
    setMsg(
      res.ok
        ? {
            ok: true,
            text: `Drawer closed! Expected: ${formatMoney(json.drawer.expectedCash, currency)}, Actual: ${formatMoney(
              json.drawer.actualCash,
              currency
            )}, Variance: ${formatMoney(json.drawer.cashVariance, currency)}`,
          }
        : { ok: false, text: json.error }
    );
    loadDrawer();
    onChanged();
  };

  return (
    <div className="space-y-5">
      {msg && (
        <div
          className={`rounded-xl border p-3.5 text-xs flex items-center gap-2 ${
            msg.ok ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-400' : 'border-rose-500/40 bg-rose-500/10 text-rose-400'
          }`}
        >
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{msg.text}</span>
        </div>
      )}

      {!activeDrawer ? (
        <form onSubmit={handleOpen} className="max-w-md rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 space-y-4 text-xs">
          <h3 className="text-base font-bold flex items-center gap-2">
            <Wallet className="w-4 h-4 text-sky-400" /> Open Personal Cashier Drawer
          </h3>
          <p className="text-[var(--text-secondary)]">
            Every cashier tracks an individual opening float, cash sales, refunds, drawer payouts, and expected vs actual closing cash.
          </p>
          <div>
            <label className="block text-[var(--text-secondary)] mb-1">Opening Cash Balance</label>
            <input
              type="number"
              min="0"
              step="0.01"
              value={openingCash}
              onChange={(e) => setOpeningCash(e.target.value)}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 text-sm font-bold"
            />
          </div>
          <button type="submit" className="w-full rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white py-2.5 font-semibold">
            Open Cashier Drawer
          </button>
        </form>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
          <div className="lg:col-span-2 space-y-4">
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
              {[
                ['Opening Float', activeDrawer.openingCash, 'text-[var(--text-primary)]'],
                ['+ Cash Sales', activeDrawer.cashSales, 'text-emerald-400'],
                ['- Cash Refunds', activeDrawer.cashRefunds, 'text-amber-400'],
                ['- Cash Expenses', activeDrawer.cashExpenses, 'text-rose-400'],
                ['= Expected Cash', activeDrawer.expectedCash, 'text-sky-400'],
              ].map(([label, val, cls]) => (
                <div key={String(label)} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5">
                  <div className="text-[11px] text-[var(--text-secondary)]">{label}</div>
                  <div className={`text-base font-bold tabular-nums mt-1 ${cls}`}>
                    {formatMoney(Number(val), currency)}
                  </div>
                </div>
              ))}
            </div>

            <form onSubmit={handleExpense} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 text-xs">
              <h4 className="font-semibold text-sm">Record Cash Drawer Payout / Expense</h4>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <input
                  placeholder="Category (e.g. Ice, Fuel)"
                  value={expForm.category}
                  onChange={(e) => setExpForm((f) => ({ ...f, category: e.target.value }))}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
                <input
                  required
                  placeholder="Description"
                  value={expForm.description}
                  onChange={(e) => setExpForm((f) => ({ ...f, description: e.target.value }))}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
                <input
                  type="number"
                  required
                  min="1"
                  step="0.01"
                  placeholder="Amount"
                  value={expForm.amount}
                  onChange={(e) => setExpForm((f) => ({ ...f, amount: e.target.value }))}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
              <button type="submit" className="rounded-xl bg-amber-600 text-white px-4 py-2 font-semibold">
                Deduct Drawer Expense
              </button>
            </form>
          </div>

          <form onSubmit={handleClose} className="rounded-2xl border border-rose-500/30 bg-[var(--bg-surface)] p-5 space-y-3 text-xs h-fit">
            <h4 className="font-bold text-sm flex items-center gap-2">
              <Lock className="w-4 h-4 text-rose-400" /> Close Cashier Drawer
            </h4>
            <div>
              <span className="text-[var(--text-secondary)]">Expected Cash in Drawer:</span>{' '}
              <strong className="text-sky-400">{formatMoney(activeDrawer.expectedCash, currency)}</strong>
            </div>
            <div>
              <label className="block text-[var(--text-secondary)] mb-1">Actual Cash Counted *</label>
              <input
                type="number"
                required
                min="0"
                step="0.01"
                value={actualCash}
                onChange={(e) => setActualCash(e.target.value)}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 text-sm font-bold"
              />
            </div>
            <input
              placeholder="Closing notes (optional)"
              value={closeNotes}
              onChange={(e) => setCloseNotes(e.target.value)}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
            <button type="submit" className="w-full rounded-xl bg-rose-600 hover:bg-rose-500 text-white py-2.5 font-bold">
              Reconcile & Close Drawer
            </button>
          </form>
        </div>
      )}

      {history.length > 0 && (
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 overflow-x-auto">
          <h4 className="text-sm font-semibold mb-3">My Cashier Accountability History</h4>
          <table className="w-full text-xs text-left">
            <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
              <tr>
                <th className="py-2 pr-3">Opened</th>
                <th className="py-2 pr-3">Opening</th>
                <th className="py-2 pr-3">Sales</th>
                <th className="py-2 pr-3">Refunds</th>
                <th className="py-2 pr-3">Expenses</th>
                <th className="py-2 pr-3">Expected</th>
                <th className="py-2 pr-3">Actual</th>
                <th className="py-2">Variance</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-subtle)]">
              {history.map((h) => (
                <tr key={h.id}>
                  <td className="py-2 pr-3">{new Date(h.openedAt).toLocaleString()}</td>
                  <td className="py-2 pr-3 tabular-nums">{formatMoney(h.openingCash, currency)}</td>
                  <td className="py-2 pr-3 tabular-nums text-emerald-400">{formatMoney(h.cashSales, currency)}</td>
                  <td className="py-2 pr-3 tabular-nums">{formatMoney(h.cashRefunds, currency)}</td>
                  <td className="py-2 pr-3 tabular-nums">{formatMoney(h.cashExpenses, currency)}</td>
                  <td className="py-2 pr-3 tabular-nums font-semibold">{formatMoney(h.expectedCash, currency)}</td>
                  <td className="py-2 pr-3 tabular-nums">
                    {h.actualCash !== null ? formatMoney(h.actualCash, currency) : 'Open'}
                  </td>
                  <td className={`py-2 tabular-nums font-bold ${h.cashVariance !== 0 ? 'text-rose-400' : 'text-emerald-400'}`}>
                    {h.status === 'closed' ? formatMoney(h.cashVariance, currency) : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

interface ApprovalProductOption {
  id: string;
  name: string;
  sku?: string;
  current_qty: number;
  selling_price: number;
  unit: string;
}

interface ApprovalOrderOption {
  id: string;
  order_ref: string;
  customer_name?: string;
  total_amount?: number;
  amount_paid?: number;
  payment_status?: string;
  status?: string;
}

export function StaffApprovalsAndCountPanel({
  departmentId,
  products,
  orders,
  currency,
  onChanged,
}: {
  departmentId: string;
  products: Array<{ id: string; name: string; current_qty: number; selling_price: number; unit: string }>;
  orders: Array<{ id: string; order_id: string; order_ref: string; subtotal: number }>;
  currency: string;
  onChanged: () => void;
}) {
  const [requests, setRequests] = useState<Array<Record<string, unknown>>>([]);
  const [audits, setAudits] = useState<Array<Record<string, unknown>>>([]);
  const [targetOptions, setTargetOptions] = useState<{
    products: ApprovalProductOption[];
    refundOrders: ApprovalOrderOption[];
    reversalOrders: ApprovalOrderOption[];
    branchId: string;
  }>({
    products: [],
    refundOrders: [],
    reversalOrders: [],
    branchId: '',
  });
  const [loadingTargets, setLoadingTargets] = useState(true);
  const [targetsError, setTargetsError] = useState('');
  const [reqForm, setReqForm] = useState({
    requestType: 'inventory_adjustment',
    entityId: '',
    value: '',
    reason: '',
  });
  const [countForm, setCountForm] = useState({
    productId: products[0]?.id || '',
    countedQty: '',
    notes: '',
  });
  const [submittingReq, setSubmittingReq] = useState(false);
  const [msg, setMsg] = useState('');
  const [reqErr, setReqErr] = useState('');

  const loadData = useCallback(async () => {
    setLoadingTargets(true);
    setTargetsError('');
    try {
      const deptQs = departmentId ? `?departmentId=${encodeURIComponent(departmentId)}` : '';
      const [aRes, cRes] = await Promise.all([
        fetch(`/api/staff/approvals${deptQs}`, { cache: 'no-store' }),
        fetch(`/api/staff/inventory/count?departmentId=${encodeURIComponent(departmentId)}`, {
          cache: 'no-store',
        }),
      ]);
      if (!aRes.ok) {
        const errJson = (await aRes.json().catch(() => ({}))) as { error?: string };
        setTargetsError(errJson.error || 'Failed to load management approval options.');
      } else {
        const aJson = (await aRes.json()) as {
          requests?: Array<Record<string, unknown>>;
          targets?: {
            products?: ApprovalProductOption[];
            refundOrders?: ApprovalOrderOption[];
            reversalOrders?: ApprovalOrderOption[];
          };
          context?: { branchId?: string | null };
        };
        setRequests(aJson.requests || []);
        setTargetOptions({
          products: Array.isArray(aJson.targets?.products) ? aJson.targets.products : [],
          refundOrders: Array.isArray(aJson.targets?.refundOrders) ? aJson.targets.refundOrders : [],
          reversalOrders: Array.isArray(aJson.targets?.reversalOrders) ? aJson.targets.reversalOrders : [],
          branchId: String(aJson.context?.branchId || ''),
        });
      }
      if (cRes.ok) setAudits((await cRes.json()).audits || []);
    } catch {
      setTargetsError('Network error while loading target records for approval.');
    } finally {
      setLoadingTargets(false);
    }
  }, [departmentId]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  // Keep Physical Stock Count product selector in sync when department/products change
  useEffect(() => {
    setCountForm((c) => {
      if (c.productId && products.some((p) => p.id === c.productId)) return c;
      return { ...c, productId: products[0]?.id || '' };
    });
  }, [products, departmentId]);

  const effectiveProducts: ApprovalProductOption[] =
    targetOptions.products.length > 0 ? targetOptions.products : loadingTargets ? products : [];

  const fallbackOrders: ApprovalOrderOption[] = (() => {
    const seen = new Set<string>();
    const list: ApprovalOrderOption[] = [];
    for (const o of orders) {
      const ordId = String(o.order_id || o.id || '').trim();
      if (!ordId || seen.has(ordId)) continue;
      seen.add(ordId);
      list.push({
        id: ordId,
        order_ref: String(o.order_ref || ordId),
        total_amount: Number(o.subtotal || 0),
        amount_paid: Number(o.subtotal || 0),
      });
    }
    return list;
  })();

  const isOrderCategory =
    reqForm.requestType === 'refund' || reqForm.requestType === 'sale_reversal';

  const currentCategoryTargets: Array<ApprovalProductOption | ApprovalOrderOption> =
    reqForm.requestType === 'refund'
      ? targetOptions.refundOrders.length > 0
        ? targetOptions.refundOrders
        : loadingTargets
          ? fallbackOrders
          : []
      : reqForm.requestType === 'sale_reversal'
        ? targetOptions.reversalOrders.length > 0
          ? targetOptions.reversalOrders
          : loadingTargets
            ? fallbackOrders
            : []
        : effectiveProducts;

  // Clear invalid/stale targetEntityId whenever category, department, or options list updates
  useEffect(() => {
    const validIds = new Set(currentCategoryTargets.map((item) => String(item.id)));
    setReqForm((prev) => {
      if (prev.entityId && validIds.has(prev.entityId)) return prev;
      if (prev.entityId) return { ...prev, entityId: '' };
      return prev;
    });
  }, [reqForm.requestType, departmentId, currentCategoryTargets]);

  const handleRequestSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg('');
    setReqErr('');

    const targetEntityId = String(reqForm.entityId || '').trim();
    const validTarget = currentCategoryTargets.find((item) => String(item.id) === targetEntityId);
    if (!targetEntityId || !validTarget) {
      setReqErr('Please select a valid target record from the dropdown before submitting.');
      return;
    }

    if (!reqForm.reason.trim()) {
      setReqErr('Please enter a reason for management authorization.');
      return;
    }

    const isOrderReq = reqForm.requestType === 'refund' || reqForm.requestType === 'sale_reversal';
    if (reqForm.requestType === 'price_change') {
      const p = Number(reqForm.value);
      if (!Number.isFinite(p) || p < 0) {
        setReqErr('Please enter a valid proposed selling price.');
        return;
      }
    } else if (reqForm.requestType === 'inventory_adjustment') {
      const d = Number(reqForm.value);
      if (!Number.isFinite(d) || d === 0) {
        setReqErr('Please enter a non-zero quantity delta.');
        return;
      }
    } else if (reqForm.requestType === 'refund') {
      const amt = Number(reqForm.value);
      if (!Number.isFinite(amt) || amt <= 0) {
        setReqErr('Please enter a valid positive refund amount.');
        return;
      }
    }

    const payload =
      reqForm.requestType === 'price_change'
        ? { newSellingPrice: Number(reqForm.value) }
        : reqForm.requestType === 'inventory_adjustment'
        ? { quantityDelta: Number(reqForm.value) }
        : reqForm.requestType === 'refund'
        ? { amount: Number(reqForm.value), departmentId, paymentMethod: 'cash' }
        : { departmentId };

    setSubmittingReq(true);
    try {
      const res = await fetch('/api/staff/approvals', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          departmentId,
          branchId: targetOptions.branchId || undefined,
          requestType: reqForm.requestType,
          entityType: isOrderReq ? 'order' : 'product',
          targetEntityId,
          entityId: targetEntityId,
          payload,
          reason: reqForm.reason.trim(),
        }),
      });
      const json = (await res.json().catch(() => ({}))) as { id?: string; error?: string };
      if (!res.ok) {
        setReqErr(json.error || 'Failed to submit management authorization request.');
        return;
      }
      setMsg(`Approval request sent to management (${json.id}).`);
      setReqForm((f) => ({ ...f, value: '', reason: '' }));
      loadData();
    } catch {
      setReqErr('Network error while submitting authorization request.');
    } finally {
      setSubmittingReq(false);
    }
  };

  const handleCountSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const res = await fetch('/api/staff/inventory/count', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        productId: countForm.productId,
        countedQty: Number(countForm.countedQty),
        notes: countForm.notes,
      }),
    });
    const json = await res.json();
    setMsg(
      res.ok
        ? json.flagged
          ? `Variance flagged! Expected ${json.expectedQty}, Counted ${json.countedQty} (Diff: ${json.varianceQty}). Custodian: ${json.custodianName}`
          : `Physical count verified with 0 variance. Custodian: ${json.custodianName}`
        : json.error
    );
    if (res.ok) {
      setCountForm((c) => ({ ...c, countedQty: '', notes: '' }));
      loadData();
      onChanged();
    }
  };

  return (
    <div className="space-y-6">
      {msg && <div className="rounded-xl border border-sky-500/30 bg-sky-500/10 p-3 text-xs text-sky-300">{msg}</div>}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 text-xs">
        {/* Physical Stock Count with Custodian Detection */}
        <form onSubmit={handleCountSubmit} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
          <h3 className="text-sm font-semibold flex items-center gap-2">
            <ClipboardCheck className="w-4 h-4 text-amber-400" /> Physical Stock Count & Variance Check
          </h3>
          <p className="text-[var(--text-secondary)]">
            Count physical units on hand. Any shortage/surplus records the variance, identifies the stock custodian, and alerts management.
          </p>
          <select
            value={countForm.productId}
            onChange={(e) => setCountForm((c) => ({ ...c, productId: e.target.value }))}
            className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
          >
            {products.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} (System expects: {p.current_qty} {p.unit})
              </option>
            ))}
          </select>
          <input
            type="number"
            required
            min="0"
            step="0.01"
            placeholder="Actual Physical Count *"
            value={countForm.countedQty}
            onChange={(e) => setCountForm((c) => ({ ...c, countedQty: e.target.value }))}
            className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
          />
          <input
            placeholder="Count notes"
            value={countForm.notes}
            onChange={(e) => setCountForm((c) => ({ ...c, notes: e.target.value }))}
            className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
          />
          <button type="submit" className="w-full rounded-xl bg-amber-600 hover:bg-amber-500 text-white py-2 font-semibold">
            Submit Physical Count
          </button>
        </form>

        {/* Management Approval Request Form */}
        <form onSubmit={handleRequestSubmit} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-semibold flex items-center gap-2">
              <Send className="w-4 h-4 text-sky-400" /> Request Management Authorization
            </h3>
            <button
              type="button"
              onClick={loadData}
              disabled={loadingTargets}
              className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-[11px] hover:border-sky-500 disabled:opacity-50"
            >
              {loadingTargets ? 'Loading...' : 'Refresh Targets'}
            </button>
          </div>
          <p className="text-[var(--text-secondary)]">
            Price changes, refunds, sale reversals, and stock adjustments require CEO/Manager approval.
          </p>
          {reqErr && (
            <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-2.5 text-rose-300">
              {reqErr}
            </div>
          )}
          {targetsError && (
            <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-2.5 text-amber-300 flex items-center justify-between gap-2">
              <span>{targetsError}</span>
              <button type="button" onClick={loadData} className="underline font-semibold shrink-0">
                Retry
              </button>
            </div>
          )}

          <div>
            <label className="block text-[11px] text-[var(--text-secondary)] mb-1">
              Approval Category *
            </label>
            <select
              aria-label="Approval Category"
              value={reqForm.requestType}
              onChange={(e) => {
                const nextType = e.target.value;
                setReqErr('');
                setReqForm((f) => ({
                  ...f,
                  requestType: nextType,
                  entityId: '',
                  value: '',
                }));
              }}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            >
              <option value="inventory_adjustment">Inventory Adjustment</option>
              <option value="price_change">Product Price Change</option>
              <option value="refund">Customer Refund</option>
              <option value="sale_reversal">Void / Reverse Sale</option>
            </select>
          </div>

          <div>
            <label className="block text-[11px] text-[var(--text-secondary)] mb-1">
              {isOrderCategory ? 'Target Order *' : 'Target Product *'}
            </label>
            {loadingTargets && currentCategoryTargets.length === 0 ? (
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 text-[var(--text-secondary)]">
                Loading eligible {isOrderCategory ? 'orders' : 'products'}...
              </div>
            ) : currentCategoryTargets.length === 0 ? (
              <div className="rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2.5 text-[var(--text-secondary)]">
                {reqForm.requestType === 'refund'
                  ? 'No paid non-cancelled orders found for customer refund in this scope.'
                  : reqForm.requestType === 'sale_reversal'
                    ? 'No active non-cancelled orders found to void/reverse in this scope.'
                    : 'No active products found in this department.'}
              </div>
            ) : (
              <select
                required
                aria-label="Target Entity"
                value={reqForm.entityId}
                onChange={(e) => {
                  setReqErr('');
                  setReqForm((f) => ({ ...f, entityId: e.target.value }));
                }}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              >
                <option value="">
                  {isOrderCategory ? '-- Select an order --' : '-- Select a product --'}
                </option>
                {reqForm.requestType === 'refund' || reqForm.requestType === 'sale_reversal'
                  ? (currentCategoryTargets as ApprovalOrderOption[]).map((o) => (
                      <option key={o.id} value={o.id}>
                        {o.order_ref}
                        {o.customer_name ? ` • ${o.customer_name}` : ''}
                        {` • Paid ${formatMoney(Number(o.amount_paid ?? 0), currency)} / ${formatMoney(Number(o.total_amount ?? 0), currency)}`}
                      </option>
                    ))
                  : (currentCategoryTargets as ApprovalProductOption[]).map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                        {p.sku ? ` (${p.sku})` : ''}
                        {` • Price: ${formatMoney(p.selling_price, currency)}, Qty: ${p.current_qty} ${p.unit}`}
                      </option>
                    ))}
              </select>
            )}
          </div>

          {reqForm.requestType !== 'sale_reversal' && (
            <input
              type="number"
              required
              step="0.01"
              placeholder={
                reqForm.requestType === 'price_change'
                  ? 'Proposed New Selling Price'
                  : reqForm.requestType === 'refund'
                  ? 'Refund Amount'
                  : 'Quantity Delta (e.g. -3 or +5)'
              }
              value={reqForm.value}
              onChange={(e) => setReqForm((f) => ({ ...f, value: e.target.value }))}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
          )}

          <input
            required
            placeholder="Reason for authorization *"
            value={reqForm.reason}
            onChange={(e) => setReqForm((f) => ({ ...f, reason: e.target.value }))}
            className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
          />
          <button
            type="submit"
            disabled={submittingReq || loadingTargets || !reqForm.entityId || currentCategoryTargets.length === 0}
            className="w-full rounded-xl bg-sky-600 hover:bg-sky-500 disabled:opacity-50 disabled:cursor-not-allowed text-white py-2 font-semibold"
          >
            {submittingReq ? 'Submitting...' : 'Submit to Management'}
          </button>
        </form>
      </div>

      {/* Audit & Approval Logs */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 text-xs">
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-2">
          <h4 className="text-sm font-semibold">Recent Physical Stock Audits</h4>
          {audits.length === 0 ? (
            <div className="text-[var(--text-secondary)] py-4">No physical counts logged yet.</div>
          ) : (
            audits.slice(0, 10).map((a) => (
              <div key={String(a.id)} className="rounded-xl bg-[var(--bg-elevated)] p-3 flex justify-between items-center gap-2">
                <div>
                  <div className="font-semibold">{String(a.product_name)}</div>
                  <div className="text-[11px] text-[var(--text-secondary)]">
                    Expected: {String(a.expected_qty)} • Counted: {String(a.counted_qty)} • Custodian: <strong>{String(a.custodian_name)}</strong>
                  </div>
                </div>
                <span className={`font-bold ${Number(a.variance_qty) !== 0 ? 'text-rose-400' : 'text-emerald-400'}`}>
                  {Number(a.variance_qty) > 0 ? `+${a.variance_qty}` : String(a.variance_qty)}
                </span>
              </div>
            ))
          )}
        </div>

        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-2">
          <h4 className="text-sm font-semibold">My Management Approval Requests</h4>
          {requests.length === 0 ? (
            <div className="text-[var(--text-secondary)] py-4">No approval requests submitted.</div>
          ) : (
            requests.slice(0, 10).map((r) => (
              <div key={String(r.id)} className="rounded-xl bg-[var(--bg-elevated)] p-3 flex justify-between items-center gap-2">
                <div>
                  <div className="font-semibold uppercase">{String(r.request_type).replace(/_/g, ' ')}</div>
                  <div className="text-[11px] text-[var(--text-secondary)]">{String(r.reason)}</div>
                </div>
                <span
                  className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                    r.status === 'approved'
                      ? 'bg-emerald-500/15 text-emerald-400'
                      : r.status === 'rejected'
                      ? 'bg-rose-500/15 text-rose-400'
                      : 'bg-amber-500/15 text-amber-400'
                  }`}
                >
                  {String(r.status)}
                </span>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
