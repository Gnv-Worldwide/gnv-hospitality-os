'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowRightLeft, BedDouble, Edit3, PackagePlus, QrCode, RotateCcw, Trash2, Truck, Wine } from 'lucide-react';
import { formatMoney } from '@/lib/utils/format';
import { QrCodeCard } from '@/components/ui/QrCodeCard';
import { BarBeverageCataloguePanel } from './BarBeverageCataloguePanel';
import { RoomImageManager } from './RoomImageManager';

export function InventoryManagerPanel({
  currency,
  branchId,
  branches,
  departments,
  employees,
  onChanged,
}: {
  currency: string;
  branchId: string;
  branches: Array<{ id: string; name: string }>;
  departments: Array<{ id: string; name: string; type: string; branch_id: string }>;
  employees: Array<{ user_id: string; full_name: string; role: string }>;
  onChanged: () => void;
}) {
  const [subTab, setSubTab] = useState<'products' | 'beverages' | 'rooms' | 'qr' | 'transfer' | 'suppliers'>('products');
  const [data, setData] = useState<{
    products: Array<Record<string, unknown>>;
    productCategories: Array<{ id: string; name: string; department_id: string; department_name: string }>;
    recipes: Array<Record<string, unknown>>;
    roomCategories: Array<{ id: string; name: string; base_price: number; bed_type?: string; max_occupancy?: number }>;
    rooms: Array<Record<string, unknown>>;
    tables: Array<Record<string, unknown>>;
    qrDomain?: { centralQrDomain?: string; customDomain?: string | null };
  }>({ products: [], productCategories: [], recipes: [], roomCategories: [], rooms: [], tables: [] });
  const [suppliers, setSuppliers] = useState<Array<{ id: string; name: string; contact_person: string; phone: string }>>([]);
  const [posList, setPosList] = useState<Array<Record<string, unknown>>>([]);
  const [msg, setMsg] = useState('');
  const [showArchivedProducts, setShowArchivedProducts] = useState(false);
  const [productSearch, setProductSearch] = useState('');
  const [manageProdTarget, setManageProdTarget] = useState<Record<string, unknown> | null>(null);
  const [manageAction, setManageAction] = useState<'remove_from_department' | 'archive' | 'reassign_department' | 'delete'>('remove_from_department');
  const [manageTargetDeptId, setManageTargetDeptId] = useState('');
  const [manageReason, setManageReason] = useState('');
  const abortRef = useRef<AbortController | null>(null);

  const [prodForm, setProdForm] = useState({
    departmentId: departments[0]?.id || '',
    categoryId: '',
    name: '',
    sku: '',
    barcode: '',
    description: '',
    imageUrl: '',
    productType: 'prepared_food',
    unit: 'plate',
    purchasePrice: '0',
    sellingPrice: '0',
    originalPrice: '0',
    openingQty: '50',
    minStockLevel: '5',
    supplierId: '',
    expiryDate: '',
    locationLabel: '',
    custodianUserId: '',
    isPopular: false,
    specialOfferLabel: '',
    isFractional: false,
    bottleVolumeMl: '750',
    servingSizeMl: '50',
  });
  const [newCategoryName, setNewCategoryName] = useState('');
  const [tableForm, setTableForm] = useState({
    branchId: branchId || branches[0]?.id || '',
    departmentId: '',
    tableNumber: '',
    zone: 'Main Hall',
    capacity: '4',
  });
  const [editingTable, setEditingTable] = useState<{
    id: string;
    tableNumber: string;
    zone: string;
    capacity: string;
    status: string;
    departmentId: string;
  } | null>(null);

  const [transferForm, setTransferForm] = useState({
    sourceProductId: '',
    targetDepartmentId: departments[1]?.id || departments[0]?.id || '',
    quantity: '1',
    reason: '',
  });

  const [catForm, setCatForm] = useState({
    branchId: branchId || branches[0]?.id || '',
    name: '',
    basePrice: '50000',
    maxOccupancy: '2',
    bedType: 'King Bed',
    amenitiesText: 'Wi-Fi, Air Conditioning, Smart TV, En-suite Bathroom',
  });
  const [roomForm, setRoomForm] = useState({
    branchId: branchId || branches[0]?.id || '',
    categoryId: '',
    roomNumber: '',
    roomName: '',
    floor: '1',
    bedType: 'King Bed',
    maxOccupancy: '2',
    facilitiesText: 'Wi-Fi, Air Conditioning, Smart TV, Mini Bar',
    pricePerNight: '50000',
    description: '',
    status: 'available',
    isActive: true,
    images: [] as string[],
  });
  const [editingRoom, setEditingRoom] = useState<{
    id: string;
    categoryId: string;
    roomNumber: string;
    roomName: string;
    floor: string;
    bedType: string;
    maxOccupancy: string;
    facilitiesText: string;
    pricePerNight: string;
    description: string;
    status: string;
    isActive: boolean;
    images: string[];
  } | null>(null);
  const [supForm, setSupForm] = useState({ name: '', contactPerson: '', phone: '', email: '' });
  const [poForm, setPoForm] = useState({ departmentId: departments[0]?.id || '', supplierId: '', productId: '', quantity: '10', unitCost: '1000' });

  // Stable callback (no state feedback loop!) eliminates duplicate API calls on mount
  const loadData = useCallback(async () => {
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    try {
      const qs = branchId ? `?branchId=${encodeURIComponent(branchId)}` : '';
      const [pRes, sRes, poRes] = await Promise.all([
        fetch(`/api/manager/products${qs}`, { signal: ctrl.signal }),
        fetch('/api/manager/suppliers', { signal: ctrl.signal }),
        fetch('/api/manager/purchase-orders', { signal: ctrl.signal }),
      ]);
      if (pRes.ok) {
        const pj = await pRes.json();
        setData(pj);
        if (pj.products?.length > 0) {
          setTransferForm((f) => (f.sourceProductId ? f : { ...f, sourceProductId: pj.products[0].id }));
          setPoForm((f) => (f.productId ? f : { ...f, productId: pj.products[0].id }));
        }
        if (pj.roomCategories?.length > 0) {
          setRoomForm((f) => (f.categoryId ? f : { ...f, categoryId: pj.roomCategories[0].id }));
        }
      }
      if (sRes.ok) {
        const sj = await sRes.json();
        setSuppliers(sj.suppliers || []);
        if (sj.suppliers?.length > 0) {
          setPoForm((f) => (f.supplierId ? f : { ...f, supplierId: sj.suppliers[0].id }));
        }
      }
      if (poRes.ok) setPosList((await poRes.json()).purchaseOrders || []);
    } catch {
      // ignore transient or aborted network requests
    }
  }, [branchId]);

  useEffect(() => {
    void loadData();
    return () => abortRef.current?.abort();
  }, [loadData]);

  useEffect(() => {
    if (branchId) {
      setCatForm((c) => ({ ...c, branchId }));
      setRoomForm((r) => ({ ...r, branchId }));
      setTableForm((t) => ({ ...t, branchId }));
    }
  }, [branchId]);

  const handleCreateProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    const res = await fetch('/api/manager/products', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'product',
        ...prodForm,
        purchasePrice: Number(prodForm.purchasePrice),
        sellingPrice: Number(prodForm.sellingPrice),
        originalPrice: Number(prodForm.originalPrice || 0),
        openingQty: Number(prodForm.openingQty),
        minStockLevel: Number(prodForm.minStockLevel),
        bottleVolumeMl: Number(prodForm.bottleVolumeMl),
        servingSizeMl: Number(prodForm.servingSizeMl),
      }),
    });
    const json = await res.json();
    setMsg(res.ok ? `Product created (${json.sku})` : json.error);
    if (res.ok) {
      setProdForm((p) => ({
        ...p,
        name: '',
        sku: '',
        barcode: '',
        description: '',
        imageUrl: '',
        specialOfferLabel: '',
        expiryDate: '',
        locationLabel: '',
      }));
      loadData();
      onChanged();
    }
  };

  const handleCreateMenuCategory = async () => {
    if (!newCategoryName.trim() || !prodForm.departmentId) return;
    const res = await fetch('/api/manager/products', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'product_category',
        departmentId: prodForm.departmentId,
        name: newCategoryName.trim(),
      }),
    });
    if (res.ok) {
      const json = await res.json();
      setNewCategoryName('');
      setProdForm((p) => ({ ...p, categoryId: json.id }));
      setMsg(`Menu category "${json.name}" created.`);
      loadData();
    }
  };

  const handleTransfer = async (e: React.FormEvent) => {
    e.preventDefault();
    const res = await fetch('/api/manager/inventory/transfer', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...transferForm, quantity: Number(transferForm.quantity) }),
    });
    const json = await res.json();
    setMsg(res.ok ? 'Stock transferred between departments cleanly.' : json.error);
    if (res.ok) {
      loadData();
      onChanged();
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-2">
          {[
            ['products', 'Products & Stock'],
            ['beverages', 'Bar Beverage Catalogue'],
            ['rooms', 'Rooms & Gallery'],
            ['qr', 'Tables & QR Codes'],
            ['transfer', 'Stock Transfers'],
            ['suppliers', 'Suppliers & POs'],
          ].map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setSubTab(id as typeof subTab)}
              className={`px-3.5 py-1.5 rounded-xl text-xs font-semibold border flex items-center gap-1.5 ${
                subTab === id
                  ? 'bg-sky-500/15 text-sky-400 border-sky-500/40'
                  : 'border-[var(--border-subtle)] text-[var(--text-secondary)]'
              }`}
            >
              {id === 'beverages' && <Wine className="w-3.5 h-3.5" />}
              {label}
            </button>
          ))}
        </div>
        {msg && <span className="text-xs px-3 py-1 rounded-lg bg-sky-500/15 text-sky-400">{msg}</span>}
      </div>

      {subTab === 'beverages' && (
        <BarBeverageCataloguePanel
          currency={currency}
          branchId={branchId}
          departments={departments}
          suppliers={suppliers}
          onImported={(text) => {
            setMsg(text);
            void loadData();
            onChanged();
          }}
        />
      )}

      {subTab === 'products' && (() => {
        const visibleProducts = data.products.filter((p) => {
          const isAct = Number(p.is_active ?? 1) === 1;
          if (!showArchivedProducts && !isAct) return false;
          if (productSearch.trim()) {
            const q = productSearch.trim().toLowerCase();
            const hay = `${String(p.name)} ${String(p.department_name || '')} ${String(p.sku || '')} ${String(p.barcode || '')}`.toLowerCase();
            if (!hay.includes(q)) return false;
          }
          return true;
        });

        return (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div className="lg:col-span-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 overflow-x-auto space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">Centralized Product & Stock Catalogue ({visibleProducts.length})</h3>
              <div className="flex items-center gap-2 text-xs">
                <input
                  placeholder="Search name, SKU, barcode..."
                  value={productSearch}
                  onChange={(e) => setProductSearch(e.target.value)}
                  className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1"
                />
                <label className="flex items-center gap-1.5 cursor-pointer text-[11px] text-[var(--text-secondary)]">
                  <input
                    type="checkbox"
                    checked={showArchivedProducts}
                    onChange={(e) => setShowArchivedProducts(e.target.checked)}
                  />
                  Show Archived
                </label>
              </div>
            </div>
            <table className="w-full text-xs text-left">
              <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                <tr>
                  <th className="py-2 pr-3">Product / Dept</th>
                  <th className="py-2 pr-3">Cost</th>
                  <th className="py-2 pr-3">Selling</th>
                  <th className="py-2 pr-3">Stock</th>
                  <th className="py-2">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {visibleProducts.map((p) => {
                  const isArchived = Number(p.is_active ?? 1) === 0;
                  return (
                  <tr key={String(p.id)} className={isArchived ? 'opacity-60' : ''}>
                    <td className="py-2 pr-3">
                      <div className="font-semibold flex items-center gap-1.5">
                        {String(p.name)}
                        {isArchived && <span className="px-1.5 py-0.5 rounded bg-slate-500/20 text-slate-300 text-[10px]">ARCHIVED</span>}
                      </div>
                      <div className="text-[11px] text-[var(--text-secondary)]">
                        {String(p.department_name)} • {String(p.sku)}{p.barcode ? ` • Barcode: ${String(p.barcode)}` : ''} • Custodian: <strong className="text-sky-400">{String(p.custodian_name || 'Unassigned')}</strong>
                      </div>
                    </td>
                    <td className="py-2 pr-3 tabular-nums">{formatMoney(Number(p.purchase_price), currency)}</td>
                    <td className="py-2 pr-3 tabular-nums font-semibold">{formatMoney(Number(p.selling_price), currency)}</td>
                    <td className="py-2 pr-3 tabular-nums">
                      <span className={Number(p.current_qty) <= Number(p.min_stock_level) ? 'text-rose-400 font-bold' : ''}>
                        {String(p.current_qty)} {String(p.unit)}
                      </span>
                    </td>
                    <td className="py-2 flex flex-wrap gap-1">
                      <button
                        type="button"
                        onClick={async () => {
                          const np = window.prompt('New selling price:', String(p.selling_price));
                          if (np && Number(np) >= 0) {
                            const r = await fetch('/api/manager/products', {
                              method: 'PATCH',
                              headers: { 'Content-Type': 'application/json' },
                              body: JSON.stringify({ id: p.id, sellingPrice: Number(np) }),
                            });
                            if (!r.ok) setMsg((await r.json()).error || 'Could not update price');
                            loadData();
                          }
                        }}
                        className="px-2 py-1 rounded-lg border border-[var(--border-subtle)] text-[11px]"
                      >
                        Edit Price
                      </button>
                      <button
                        type="button"
                        onClick={async () => {
                          const delta = window.prompt('Stock adjustment delta (e.g. +10 or -2):', '0');
                          if (delta && Number(delta) !== 0) {
                            const r = await fetch('/api/manager/products', {
                              method: 'PATCH',
                              headers: { 'Content-Type': 'application/json' },
                              body: JSON.stringify({
                                id: p.id,
                                stockAdjustmentDelta: Number(delta),
                                movementType: Number(delta) > 0 ? 'received' : 'adjusted',
                                reason: 'Management stock adjustment',
                              }),
                            });
                            if (!r.ok) setMsg((await r.json()).error || 'Could not adjust stock');
                            loadData();
                            onChanged();
                          }
                        }}
                        className="px-2 py-1 rounded-lg border border-[var(--border-subtle)] text-[11px]"
                      >
                        Adjust Qty
                      </button>
                      <select
                        value={String(p.custodian_user_id || '')}
                        onChange={async (e) => {
                          await fetch('/api/manager/products', {
                            method: 'PATCH',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ id: p.id, custodianUserId: e.target.value || null }),
                          });
                          loadData();
                        }}
                        className="px-2 py-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] text-[10px] max-w-[110px]"
                      >
                        <option value="">Custodian...</option>
                        {employees.map((emp) => (
                          <option key={emp.user_id} value={emp.user_id}>
                            {emp.full_name}
                          </option>
                        ))}
                      </select>
                      {isArchived ? (
                        <button
                          type="button"
                          onClick={async () => {
                            const r = await fetch('/api/manager/products', {
                              method: 'PATCH',
                              headers: { 'Content-Type': 'application/json' },
                              body: JSON.stringify({ id: p.id, action: 'restore', reason: 'Restored by management' }),
                            });
                            const j = await r.json();
                            setMsg(r.ok ? 'Product restored to active catalogue.' : j.error);
                            loadData();
                          }}
                          className="px-2 py-1 rounded-lg bg-emerald-600/20 text-emerald-300 border border-emerald-500/30 text-[11px] flex items-center gap-1"
                        >
                          <RotateCcw className="w-3 h-3" /> Restore
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            setManageProdTarget(p);
                            setManageAction('remove_from_department');
                            setManageTargetDeptId(
                              departments.find((d) => d.id !== String(p.department_id) && d.branch_id === String(p.branch_id))?.id || ''
                            );
                            setManageReason('');
                          }}
                          className="px-2 py-1 rounded-lg bg-rose-500/15 text-rose-300 border border-rose-500/30 text-[11px] flex items-center gap-1"
                        >
                          <Trash2 className="w-3 h-3" /> Remove / Move
                        </button>
                      )}
                    </td>
                  </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <form onSubmit={handleCreateProduct} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 text-xs h-fit">
            <h3 className="text-sm font-semibold flex items-center gap-2">
              <PackagePlus className="w-4 h-4 text-sky-400" /> Add Custom Product / Drink / Ingredient
            </h3>
            <select
              value={prodForm.departmentId}
              onChange={(e) => setProdForm((p) => ({ ...p, departmentId: e.target.value, categoryId: '' }))}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            >
              {departments.map((d) => (
                <option key={d.id} value={d.id}>{d.name}</option>
              ))}
            </select>
            <div className="space-y-1.5">
              <select
                value={prodForm.categoryId}
                onChange={(e) => setProdForm((p) => ({ ...p, categoryId: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              >
                <option value="">Select Menu Category (optional)</option>
                {(data.productCategories || [])
                  .filter((c) => !prodForm.departmentId || c.department_id === prodForm.departmentId)
                  .map((c) => (
                    <option key={c.id} value={c.id}>{c.name}</option>
                  ))}
              </select>
              <div className="flex gap-1.5">
                <input
                  placeholder="New category (e.g. Rice dishes, Whisky)"
                  value={newCategoryName}
                  onChange={(e) => setNewCategoryName(e.target.value)}
                  className="flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5"
                />
                <button
                  type="button"
                  onClick={handleCreateMenuCategory}
                  className="px-2.5 py-1.5 rounded-lg border border-sky-500/40 text-sky-400 font-semibold"
                >
                  + Add
                </button>
              </div>
            </div>
            <input
              required
              placeholder="Product Name *"
              value={prodForm.name}
              onChange={(e) => setProdForm((p) => ({ ...p, name: e.target.value }))}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
            <div className="grid grid-cols-2 gap-2">
              <input
                placeholder="Barcode (optional)"
                value={prodForm.barcode}
                onChange={(e) => setProdForm((p) => ({ ...p, barcode: e.target.value }))}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
              />
              <input
                placeholder="Storage Location"
                value={prodForm.locationLabel}
                onChange={(e) => setProdForm((p) => ({ ...p, locationLabel: e.target.value }))}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <select
                value={prodForm.supplierId}
                onChange={(e) => setProdForm((p) => ({ ...p, supplierId: e.target.value }))}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
              >
                <option value="">Supplier (optional)</option>
                {suppliers.map((s) => (
                  <option key={s.id} value={s.id}>{s.name}</option>
                ))}
              </select>
              <input
                type="date"
                title="Expiry date"
                value={prodForm.expiryDate}
                onChange={(e) => setProdForm((p) => ({ ...p, expiryDate: e.target.value }))}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
              />
            </div>
            <input
              placeholder="Description (visible to customers)"
              value={prodForm.description}
              onChange={(e) => setProdForm((p) => ({ ...p, description: e.target.value }))}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
            <input
              placeholder="Product Image URL (or /images/food-rice.svg)"
              value={prodForm.imageUrl}
              onChange={(e) => setProdForm((p) => ({ ...p, imageUrl: e.target.value }))}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
            <div className="grid grid-cols-2 gap-2">
              <select
                value={prodForm.productType}
                onChange={(e) => setProdForm((p) => ({ ...p, productType: e.target.value }))}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
              >
                <option value="prepared_food">Food / Meal</option>
                <option value="beverage">Drink / Beverage</option>
                <option value="ingredient">Ingredient</option>
                <option value="retail">Retail Item</option>
                <option value="service">Service</option>
              </select>
              <input
                placeholder="Unit (plate, kg, L, shot)"
                value={prodForm.unit}
                onChange={(e) => setProdForm((p) => ({ ...p, unit: e.target.value }))}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="text-[10px] text-[var(--text-secondary)]">Cost Price</label>
                <input
                  type="number"
                  step="0.01"
                  value={prodForm.purchasePrice}
                  onChange={(e) => setProdForm((p) => ({ ...p, purchasePrice: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
                />
              </div>
              <div>
                <label className="text-[10px] text-[var(--text-secondary)]">Selling Price</label>
                <input
                  type="number"
                  step="0.01"
                  value={prodForm.sellingPrice}
                  onChange={(e) => setProdForm((p) => ({ ...p, sellingPrice: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
                />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="text-[10px] text-[var(--text-secondary)]">Opening Stock</label>
                <input
                  type="number"
                  step="0.01"
                  value={prodForm.openingQty}
                  onChange={(e) => setProdForm((p) => ({ ...p, openingQty: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
                />
              </div>
              <div>
                <label className="text-[10px] text-[var(--text-secondary)]">Alert Level</label>
                <input
                  type="number"
                  step="0.01"
                  value={prodForm.minStockLevel}
                  onChange={(e) => setProdForm((p) => ({ ...p, minStockLevel: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
                />
              </div>
            </div>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={prodForm.isPopular}
                onChange={(e) => setProdForm((p) => ({ ...p, isPopular: e.target.checked }))}
              />
              <span>Feature on Customer Portal Popular Items</span>
            </label>
            <input
              placeholder="Special Offer badge (e.g. Weekend 15% Off)"
              value={prodForm.specialOfferLabel}
              onChange={(e) => setProdForm((p) => ({ ...p, specialOfferLabel: e.target.value }))}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={prodForm.isFractional}
                onChange={(e) => setProdForm((p) => ({ ...p, isFractional: e.target.checked }))}
              />
              <span>Fractional Bar Bottle (sold by shot/glass)</span>
            </label>
            {prodForm.isFractional && (
              <div className="grid grid-cols-2 gap-2">
                <input
                  type="number"
                  placeholder="Bottle mL (750)"
                  value={prodForm.bottleVolumeMl}
                  onChange={(e) => setProdForm((p) => ({ ...p, bottleVolumeMl: e.target.value }))}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
                />
                <input
                  type="number"
                  placeholder="Serving mL (50)"
                  value={prodForm.servingSizeMl}
                  onChange={(e) => setProdForm((p) => ({ ...p, servingSizeMl: e.target.value }))}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
                />
              </div>
            )}
            <button type="submit" className="w-full rounded-xl bg-sky-600 hover:bg-sky-500 text-white py-2 font-semibold">
              Save Product
            </button>
          </form>
        </div>
        );
      })()}

      {subTab === 'rooms' && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div className="lg:col-span-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 overflow-x-auto">
            <h3 className="text-sm font-semibold mb-3 flex items-center gap-2">
              <BedDouble className="w-4 h-4 text-sky-400" /> Configured Rooms & Galleries ({data.rooms.length})
            </h3>
            <table className="w-full text-xs text-left">
              <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                <tr>
                  <th className="py-2 pr-3">Photo / Room</th>
                  <th className="py-2 pr-3">Category / Bed</th>
                  <th className="py-2 pr-3">Branch</th>
                  <th className="py-2 pr-3">Rate / Night</th>
                  <th className="py-2 pr-3">Status</th>
                  <th className="py-2">Edit</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {data.rooms.map((rm) => {
                  const imgs = Array.isArray(rm.images) ? (rm.images as string[]) : [];
                  const cover = String(rm.primaryImageUrl || imgs[0] || '/images/room-suite.svg');
                  const facs = Array.isArray(rm.facilities) ? (rm.facilities as string[]) : [];
                  return (
                  <tr key={String(rm.id)}>
                    <td className="py-2 pr-3">
                      <div className="flex items-center gap-2.5">
                        <img
                          src={cover}
                          alt={`Room ${String(rm.room_number)}`}
                          loading="lazy"
                          decoding="async"
                          onError={(e) => {
                            (e.currentTarget as HTMLImageElement).src = '/images/room-suite.svg';
                          }}
                          className="w-12 h-10 rounded-lg object-cover border border-[var(--border-subtle)]"
                        />
                        <div>
                          <div className="font-bold">
                            Room {String(rm.room_number)}{rm.room_name ? ` — ${String(rm.room_name)}` : ''}
                          </div>
                          <div className="text-[10px] text-[var(--text-secondary)]">
                            {imgs.length} photo{imgs.length === 1 ? '' : 's'} • Max {String(rm.max_occupancy || 2)} guests
                          </div>
                        </div>
                      </div>
                    </td>
                    <td className="py-2 pr-3">
                      <div>{String(rm.category_name)}</div>
                      <div className="text-[10px] text-[var(--text-secondary)]">{String(rm.bed_type || 'Standard Bed')}</div>
                    </td>
                    <td className="py-2 pr-3">{String(rm.branch_name)}</td>
                    <td className="py-2 pr-3 tabular-nums">{formatMoney(Number(rm.price_per_night), currency)}</td>
                    <td className="py-2 pr-3 uppercase text-[11px]">
                      <div>{String(rm.status)}</div>
                      {Number(rm.is_active ?? 1) === 0 && <span className="text-[9px] text-rose-400">HIDDEN</span>}
                    </td>
                    <td className="py-2">
                      <button
                        type="button"
                        onClick={() =>
                          setEditingRoom({
                            id: String(rm.id),
                            categoryId: String(rm.category_id),
                            roomNumber: String(rm.room_number),
                            roomName: String(rm.room_name || ''),
                            floor: String(rm.floor || '1'),
                            bedType: String(rm.bed_type || ''),
                            maxOccupancy: String(rm.max_occupancy || 2),
                            facilitiesText: facs.join(', '),
                            pricePerNight: String(rm.price_per_night || 0),
                            description: String(rm.description || ''),
                            status: String(rm.status || 'available'),
                            isActive: Number(rm.is_active ?? 1) === 1,
                            images: imgs,
                          })
                        }
                        className="px-2.5 py-1 rounded-lg border border-sky-500/40 text-sky-400 text-[11px] flex items-center gap-1"
                      >
                        <Edit3 className="w-3 h-3" /> Edit & Photos
                      </button>
                    </td>
                  </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="space-y-4 text-xs">
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                const res = await fetch('/api/manager/products', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    kind: 'room_category',
                    branchId: branchId || catForm.branchId,
                    name: catForm.name,
                    basePrice: Number(catForm.basePrice),
                    maxOccupancy: Number(catForm.maxOccupancy || 2),
                    bedType: catForm.bedType,
                    amenities: catForm.amenitiesText.split(',').map((s) => s.trim()).filter(Boolean),
                  }),
                });
                const json = await res.json();
                setMsg(res.ok ? 'Room category added.' : json.error || 'Could not create room category.');
                if (res.ok) {
                  setCatForm((c) => ({ ...c, name: '' }));
                  loadData();
                }
              }}
              className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2.5"
            >
              <h4 className="font-semibold">1. Create Room Category</h4>
              <input
                required
                placeholder="Category (e.g. Executive Suite)"
                value={catForm.name}
                onChange={(e) => setCatForm((c) => ({ ...c, name: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
              <div className="grid grid-cols-2 gap-2">
                <input
                  type="number"
                  placeholder="Base Price"
                  value={catForm.basePrice}
                  onChange={(e) => setCatForm((c) => ({ ...c, basePrice: e.target.value }))}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
                <input
                  type="number"
                  min="1"
                  placeholder="Max Guests"
                  value={catForm.maxOccupancy}
                  onChange={(e) => setCatForm((c) => ({ ...c, maxOccupancy: e.target.value }))}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
              <input
                placeholder="Bed Type (e.g. King Bed, Twin Queens)"
                value={catForm.bedType}
                onChange={(e) => setCatForm((c) => ({ ...c, bedType: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
              <input
                placeholder="Default Facilities (comma-separated)"
                value={catForm.amenitiesText}
                onChange={(e) => setCatForm((c) => ({ ...c, amenitiesText: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
              <button type="submit" className="w-full rounded-xl bg-sky-600 text-white py-2 font-semibold">
                Add Category
              </button>
            </form>

            <form
              onSubmit={async (e) => {
                e.preventDefault();
                const res = await fetch('/api/manager/products', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    kind: 'room',
                    branchId: branchId || roomForm.branchId,
                    categoryId: roomForm.categoryId,
                    roomNumber: roomForm.roomNumber,
                    roomName: roomForm.roomName,
                    floor: roomForm.floor,
                    bedType: roomForm.bedType,
                    maxOccupancy: Number(roomForm.maxOccupancy || 2),
                    facilities: roomForm.facilitiesText.split(',').map((s) => s.trim()).filter(Boolean),
                    pricePerNight: Number(roomForm.pricePerNight),
                    description: roomForm.description,
                    status: roomForm.status,
                    isActive: roomForm.isActive,
                    images: roomForm.images,
                    primaryImageUrl: roomForm.images[0] || '',
                  }),
                });
                const json = await res.json();
                setMsg(res.ok ? 'Room and photographs saved.' : json.error || 'Could not create room.');
                if (res.ok) {
                  setRoomForm((r) => ({ ...r, roomNumber: '', roomName: '', description: '', images: [] }));
                  loadData();
                }
              }}
              className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2.5"
            >
              <h4 className="font-semibold">2. Add Room & Gallery</h4>
              <select
                value={roomForm.categoryId}
                onChange={(e) => setRoomForm((r) => ({ ...r, categoryId: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              >
                {data.roomCategories.map((c) => (
                  <option key={c.id} value={c.id}>{c.name}</option>
                ))}
              </select>
              <div className="grid grid-cols-2 gap-2">
                <input
                  required
                  placeholder="Room Number (e.g. 301) *"
                  value={roomForm.roomNumber}
                  onChange={(e) => setRoomForm((r) => ({ ...r, roomNumber: e.target.value }))}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
                <input
                  placeholder="Room Name (e.g. Ocean Suite)"
                  value={roomForm.roomName}
                  onChange={(e) => setRoomForm((r) => ({ ...r, roomName: e.target.value }))}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <input
                  placeholder="Bed Type (e.g. King Bed)"
                  value={roomForm.bedType}
                  onChange={(e) => setRoomForm((r) => ({ ...r, bedType: e.target.value }))}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
                <input
                  type="number"
                  min="1"
                  placeholder="Occupants"
                  value={roomForm.maxOccupancy}
                  onChange={(e) => setRoomForm((r) => ({ ...r, maxOccupancy: e.target.value }))}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <input
                  type="number"
                  required
                  placeholder="Rate / Night *"
                  value={roomForm.pricePerNight}
                  onChange={(e) => setRoomForm((r) => ({ ...r, pricePerNight: e.target.value }))}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
                <select
                  value={roomForm.status}
                  onChange={(e) => setRoomForm((r) => ({ ...r, status: e.target.value }))}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                >
                  <option value="available">Available</option>
                  <option value="reserved">Reserved</option>
                  <option value="maintenance">Maintenance</option>
                </select>
              </div>
              <textarea
                placeholder="Room description for guests..."
                value={roomForm.description}
                onChange={(e) => setRoomForm((r) => ({ ...r, description: e.target.value }))}
                rows={2}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
              <input
                placeholder="Facilities (Wi-Fi, AC, Balcony, Jacuzzi...)"
                value={roomForm.facilitiesText}
                onChange={(e) => setRoomForm((r) => ({ ...r, facilitiesText: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={roomForm.isActive}
                  onChange={(e) => setRoomForm((r) => ({ ...r, isActive: e.target.checked }))}
                />
                <span>Available for Online Customer Booking</span>
              </label>
              <RoomImageManager
                images={roomForm.images}
                onChange={(imgs) => setRoomForm((r) => ({ ...r, images: imgs }))}
              />
              <button type="submit" className="w-full rounded-xl bg-emerald-600 text-white py-2 font-semibold">
                Create Room
              </button>
            </form>
          </div>
        </div>
      )}

      {subTab === 'qr' && (() => {
        const resolvedQrBaseUrl = data.qrDomain?.customDomain
          ? (data.qrDomain.customDomain.startsWith('http') ? data.qrDomain.customDomain : `https://${data.qrDomain.customDomain}`)
          : data.qrDomain?.centralQrDomain || undefined;
        return (
        <div className="space-y-6">
          <div className="rounded-xl border border-sky-500/30 bg-sky-500/10 p-3 text-xs flex flex-wrap items-center justify-between gap-2">
            <div>
              <span className="font-semibold text-sky-300">Active QR Routing Domain: </span>
              <span className="font-mono text-white">{resolvedQrBaseUrl || 'Current Workspace Origin'}</span>
            </div>
            <span className="text-[11px] text-[var(--text-secondary)]">
              {data.qrDomain?.customDomain
                ? 'Using your verified Custom Domain (white-label mode)'
                : 'Using Central HOSPITALITY OS QR Domain -> routes directly to your branded storefront'}
            </span>
          </div>
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            <div className="lg:col-span-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4">
              <h3 className="text-sm font-semibold flex items-center gap-2">
                <QrCode className="w-4 h-4 text-sky-400" /> Table QR Codes ({data.tables.length})
              </h3>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {data.tables.map((t) => (
                  <div key={String(t.id)} className="space-y-1.5">
                    <QrCodeCard
                      title={`Table ${String(t.table_number)}`}
                      subtitle={`${String(t.branch_name)}${t.department_name ? ` • ${String(t.department_name)}` : ''} • ${String(t.zone)} (${String(t.capacity)} seats)`}
                      qrToken={String(t.qr_token || '')}
                      baseUrl={resolvedQrBaseUrl}
                    />
                    <div className="flex gap-1.5 text-[11px]">
                      <button
                        type="button"
                        onClick={() =>
                          setEditingTable({
                            id: String(t.id),
                            tableNumber: String(t.table_number || ''),
                            zone: String(t.zone || 'Main Hall'),
                            capacity: String(t.capacity || 4),
                            status: String(t.status || 'available'),
                            departmentId: String(t.department_id || ''),
                          })
                        }
                        className="px-2.5 py-1 rounded-lg border border-[var(--border-subtle)] text-sky-300 flex items-center gap-1"
                      >
                        <Edit3 className="w-3 h-3" /> Edit Table
                      </button>
                      <button
                        type="button"
                        onClick={async () => {
                          const r = await fetch('/api/manager/products', {
                            method: 'PATCH',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ kind: 'table', id: t.id, regenerateQr: true }),
                          });
                          const j = await r.json();
                          setMsg(r.ok ? `New QR generated: ${j.qrToken}` : j.error);
                          loadData();
                        }}
                        className="px-2.5 py-1 rounded-lg border border-[var(--border-subtle)] text-emerald-300"
                      >
                        Regenerate QR
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            <form
              onSubmit={async (e) => {
                e.preventDefault();
                const res = await fetch('/api/manager/products', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    kind: 'table',
                    branchId: branchId || tableForm.branchId,
                    departmentId: tableForm.departmentId || null,
                    tableNumber: tableForm.tableNumber,
                    zone: tableForm.zone,
                    capacity: Number(tableForm.capacity || 4),
                  }),
                });
                const json = await res.json();
                setMsg(res.ok ? `Table created with QR token ${json.qrToken}` : json.error);
                if (res.ok) {
                  setTableForm((t) => ({ ...t, tableNumber: '' }));
                  loadData();
                }
              }}
              className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 text-xs h-fit"
            >
              <h4 className="text-sm font-semibold">Add Restaurant / Lounge / Bar Table</h4>
              <select
                value={branchId || tableForm.branchId}
                onChange={(e) => setTableForm((t) => ({ ...t, branchId: e.target.value, departmentId: '' }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              >
                {branches.map((b) => (
                  <option key={b.id} value={b.id}>{b.name}</option>
                ))}
              </select>
              <select
                value={tableForm.departmentId}
                onChange={(e) => setTableForm((t) => ({ ...t, departmentId: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              >
                <option value="">All / Shared Dining & Bar Section</option>
                {departments
                  .filter((d) => !tableForm.branchId || d.branch_id === (branchId || tableForm.branchId))
                  .map((d) => (
                    <option key={d.id} value={d.id}>{d.name} ({d.type})</option>
                  ))}
              </select>
              <input
                required
                placeholder="Table Number (e.g. T7, BAR-1, VIP-1)"
                value={tableForm.tableNumber}
                onChange={(e) => setTableForm((t) => ({ ...t, tableNumber: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
              <input
                placeholder="Zone (e.g. Rooftop Bar, Restaurant Hall)"
                value={tableForm.zone}
                onChange={(e) => setTableForm((t) => ({ ...t, zone: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
              <input
                type="number"
                placeholder="Seats"
                value={tableForm.capacity}
                onChange={(e) => setTableForm((t) => ({ ...t, capacity: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
              <button type="submit" className="w-full rounded-xl bg-sky-600 text-white py-2 font-semibold">
                Create Table & Generate QR
              </button>
            </form>
          </div>

          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4">
            <h3 className="text-sm font-semibold flex items-center gap-2">
              <BedDouble className="w-4 h-4 text-emerald-400" /> Room Service QR Codes ({data.rooms.length})
            </h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              {data.rooms.map((rm) => (
                <QrCodeCard
                  key={String(rm.id)}
                  title={`Room ${String(rm.room_number)}`}
                  subtitle={`${String(rm.branch_name)} • ${String(rm.category_name)}`}
                  qrToken={String(rm.qr_token || '')}
                  baseUrl={resolvedQrBaseUrl}
                />
              ))}
            </div>
          </div>
        </div>
        );
      })()}

      {subTab === 'transfer' && (
        <form onSubmit={handleTransfer} className="max-w-lg rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 text-xs">
          <h3 className="text-sm font-semibold flex items-center gap-2">
            <ArrowRightLeft className="w-4 h-4 text-sky-400" /> Transfer Stock Between Departments
          </h3>
          <div>
            <label className="block text-[var(--text-secondary)] mb-1">Source Product</label>
            <select
              value={transferForm.sourceProductId}
              onChange={(e) => setTransferForm((f) => ({ ...f, sourceProductId: e.target.value }))}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            >
              {data.products.map((p) => (
                <option key={String(p.id)} value={String(p.id)}>
                  {String(p.name)} ({String(p.department_name)}: {String(p.current_qty)} {String(p.unit)})
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-[var(--text-secondary)] mb-1">Target Department</label>
            <select
              value={transferForm.targetDepartmentId}
              onChange={(e) => setTransferForm((f) => ({ ...f, targetDepartmentId: e.target.value }))}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            >
              {departments.map((d) => (
                <option key={d.id} value={d.id}>{d.name}</option>
              ))}
            </select>
          </div>
          <input
            type="number"
            min="0.01"
            step="0.01"
            value={transferForm.quantity}
            onChange={(e) => setTransferForm((f) => ({ ...f, quantity: e.target.value }))}
            placeholder="Quantity"
            className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
          />
          <input
            required
            value={transferForm.reason}
            onChange={(e) => setTransferForm((f) => ({ ...f, reason: e.target.value }))}
            placeholder="Transfer reason / requisition note"
            className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
          />
          <button type="submit" className="rounded-xl bg-sky-600 text-white px-4 py-2 font-semibold">
            Execute Stock Transfer
          </button>
        </form>
      )}

      {subTab === 'suppliers' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 text-xs">
          <div className="space-y-4">
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                const res = await fetch('/api/manager/suppliers', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify(supForm),
                });
                if (res.ok) {
                  setSupForm({ name: '', contactPerson: '', phone: '', email: '' });
                  setMsg('Supplier saved.');
                  loadData();
                }
              }}
              className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-2.5"
            >
              <h3 className="text-sm font-semibold flex items-center gap-2">
                <Truck className="w-4 h-4 text-sky-400" /> Add Supplier
              </h3>
              <input required placeholder="Supplier Company Name" value={supForm.name} onChange={(e) => setSupForm((s) => ({ ...s, name: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
              <div className="grid grid-cols-2 gap-2">
                <input placeholder="Contact Person" value={supForm.contactPerson} onChange={(e) => setSupForm((s) => ({ ...s, contactPerson: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
                <input placeholder="Phone" value={supForm.phone} onChange={(e) => setSupForm((s) => ({ ...s, phone: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
              </div>
              <button type="submit" className="rounded-xl bg-sky-600 text-white px-4 py-2 font-semibold">
                Save Supplier
              </button>
            </form>

            <form
              onSubmit={async (e) => {
                e.preventDefault();
                const res = await fetch('/api/manager/purchase-orders', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    departmentId: poForm.departmentId,
                    supplierId: poForm.supplierId || null,
                    items: [{ productId: poForm.productId, quantity: Number(poForm.quantity), unitCost: Number(poForm.unitCost) }],
                  }),
                });
                if (res.ok) {
                  setMsg('Purchase order created.');
                  loadData();
                }
              }}
              className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-2.5"
            >
              <h3 className="text-sm font-semibold">Create Purchase Order</h3>
              <select value={poForm.supplierId} onChange={(e) => setPoForm((p) => ({ ...p, supplierId: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2">
                {suppliers.map((s) => (
                  <option key={s.id} value={s.id}>{s.name}</option>
                ))}
              </select>
              <select value={poForm.productId} onChange={(e) => setPoForm((p) => ({ ...p, productId: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2">
                {data.products.map((p) => (
                  <option key={String(p.id)} value={String(p.id)}>{String(p.name)}</option>
                ))}
              </select>
              <div className="grid grid-cols-2 gap-2">
                <input type="number" placeholder="Qty" value={poForm.quantity} onChange={(e) => setPoForm((p) => ({ ...p, quantity: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
                <input type="number" placeholder="Unit Cost" value={poForm.unitCost} onChange={(e) => setPoForm((p) => ({ ...p, unitCost: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
              </div>
              <button type="submit" className="rounded-xl bg-emerald-600 text-white px-4 py-2 font-semibold">
                Issue Purchase Order
              </button>
            </form>
          </div>

          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
            <h3 className="text-sm font-semibold">Purchase History & Receiving Notes</h3>
            {posList.map((po) => (
              <div key={String(po.id)} className="rounded-xl border border-[var(--border-subtle)] p-3 flex items-center justify-between gap-2">
                <div>
                  <div className="font-mono font-bold text-sky-400">{String(po.po_number)}</div>
                  <div>{String(po.supplier_name || 'Direct Vendor')} • {formatMoney(Number(po.total_cost), currency)}</div>
                  <div className="text-[11px] text-[var(--text-secondary)]">Status: {String(po.status).toUpperCase()}</div>
                </div>
                {po.status === 'ordered' && (
                  <button
                    type="button"
                    onClick={async () => {
                      await fetch('/api/manager/purchase-orders', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ action: 'receive', purchaseOrderId: po.id, receivingNote: 'Received & counted by management' }),
                      });
                      loadData();
                      onChanged();
                    }}
                    className="px-3 py-1.5 rounded-lg bg-emerald-600 text-white font-semibold"
                  >
                    Mark Received
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
      {manageProdTarget && (
        <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 text-xs">
            <h4 className="text-sm font-semibold">Manage Product / Department Menu Assignment</h4>
            <p className="text-[var(--text-secondary)]">
              Item: <strong className="text-white">{String(manageProdTarget.name)}</strong> ({String(manageProdTarget.department_name)})
            </p>
            <select
              value={manageAction}
              onChange={(e) => setManageAction(e.target.value as typeof manageAction)}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            >
              <option value="remove_from_department">Remove from Department Menu (Safe Archive)</option>
              <option value="reassign_department">Move / Reassign to Another Department</option>
              <option value="archive">Archive Product</option>
              <option value="delete">Permanently Delete (Only If Zero Order/Stock History)</option>
            </select>
            {manageAction === 'reassign_department' && (
              <select
                value={manageTargetDeptId}
                onChange={(e) => setManageTargetDeptId(e.target.value)}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              >
                <option value="">Select Target Department...</option>
                {departments
                  .filter((d) => d.id !== String(manageProdTarget.department_id) && d.branch_id === String(manageProdTarget.branch_id))
                  .map((d) => (
                    <option key={d.id} value={d.id}>{d.name} ({d.type})</option>
                  ))}
              </select>
            )}
            <div className="rounded-xl border border-sky-500/30 bg-sky-500/10 p-2.5 text-[11px] text-sky-200">
              {manageAction === 'delete'
                ? 'Permanent deletion works ONLY if this custom entry has zero historical orders or stock movements. The Global Food & Beverage Catalogue is never modified.'
                : manageAction === 'reassign_department'
                  ? 'Moves this product cleanly to the selected department while preserving its stock and order history.'
                  : 'Removes this item cleanly from active department/menu listings while preserving all historical sales, stock movements, and Global Catalogue entries.'}
            </div>
            <input
              placeholder="Reason / Audit Note (optional)"
              value={manageReason}
              onChange={(e) => setManageReason(e.target.value)}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
            <div className="flex justify-end gap-2 pt-1">
              <button type="button" onClick={() => setManageProdTarget(null)} className="px-3 py-1.5 rounded-xl border border-[var(--border-subtle)]">
                Cancel
              </button>
              <button
                type="button"
                onClick={async () => {
                  const res = await fetch('/api/manager/products', {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      id: manageProdTarget.id,
                      action: manageAction,
                      targetDepartmentId: manageTargetDeptId || undefined,
                      reason: manageReason,
                    }),
                  });
                  let json: Record<string, unknown> = {};
                  if (manageAction === 'delete') {
                    const delRes = await fetch(
                      `/api/manager/products?id=${encodeURIComponent(String(manageProdTarget.id))}&mode=delete&reason=${encodeURIComponent(manageReason)}`,
                      { method: 'DELETE' }
                    );
                    json = await delRes.json();
                    setMsg(delRes.ok ? 'Custom unused record deleted safely.' : String(json.error || 'Could not delete'));
                    if (delRes.ok) {
                      setManageProdTarget(null);
                      loadData();
                      onChanged();
                    }
                    return;
                  }
                  json = await res.json();
                  setMsg(res.ok ? `Item ${String(json.actionTaken || 'updated')} cleanly.` : String(json.error || 'Failed'));
                  if (res.ok) {
                    setManageProdTarget(null);
                    loadData();
                    onChanged();
                  }
                }}
                className="px-4 py-1.5 rounded-xl bg-rose-600 text-white font-semibold"
              >
                Confirm Action
              </button>
            </div>
          </div>
        </div>
      )}

      {editingRoom && (
        <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4 overflow-y-auto">
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              const res = await fetch('/api/manager/products', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  kind: 'room',
                  id: editingRoom.id,
                  categoryId: editingRoom.categoryId,
                  roomNumber: editingRoom.roomNumber,
                  roomName: editingRoom.roomName,
                  floor: editingRoom.floor,
                  bedType: editingRoom.bedType,
                  maxOccupancy: Number(editingRoom.maxOccupancy || 2),
                  facilities: editingRoom.facilitiesText.split(',').map((s) => s.trim()).filter(Boolean),
                  pricePerNight: Number(editingRoom.pricePerNight || 0),
                  description: editingRoom.description,
                  status: editingRoom.status,
                  isActive: editingRoom.isActive,
                  images: editingRoom.images,
                  primaryImageUrl: editingRoom.images[0] || '',
                }),
              });
              const j = await res.json();
              setMsg(res.ok ? `Room ${editingRoom.roomNumber} updated.` : j.error || 'Update failed');
              if (res.ok) {
                setEditingRoom(null);
                loadData();
              }
            }}
            className="w-full max-w-2xl rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 text-xs my-6"
          >
            <div className="flex items-center justify-between">
              <h4 className="text-sm font-semibold">Edit Room {editingRoom.roomNumber} & Photo Gallery</h4>
              <button type="button" onClick={() => setEditingRoom(null)} className="text-[var(--text-secondary)]">Close</button>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <input
                required
                placeholder="Room Number"
                value={editingRoom.roomNumber}
                onChange={(e) => setEditingRoom((r) => (r ? { ...r, roomNumber: e.target.value } : r))}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
              <input
                placeholder="Room Name"
                value={editingRoom.roomName}
                onChange={(e) => setEditingRoom((r) => (r ? { ...r, roomName: e.target.value } : r))}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
              <select
                value={editingRoom.categoryId}
                onChange={(e) => setEditingRoom((r) => (r ? { ...r, categoryId: e.target.value } : r))}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              >
                {data.roomCategories.map((c) => (
                  <option key={c.id} value={c.id}>{c.name}</option>
                ))}
              </select>
              <input
                placeholder="Bed Type"
                value={editingRoom.bedType}
                onChange={(e) => setEditingRoom((r) => (r ? { ...r, bedType: e.target.value } : r))}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
              <input
                type="number"
                min="1"
                placeholder="Max Occupants"
                value={editingRoom.maxOccupancy}
                onChange={(e) => setEditingRoom((r) => (r ? { ...r, maxOccupancy: e.target.value } : r))}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
              <input
                type="number"
                required
                placeholder="Rate / Night"
                value={editingRoom.pricePerNight}
                onChange={(e) => setEditingRoom((r) => (r ? { ...r, pricePerNight: e.target.value } : r))}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
              <select
                value={editingRoom.status}
                onChange={(e) => setEditingRoom((r) => (r ? { ...r, status: e.target.value } : r))}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              >
                <option value="available">Available</option>
                <option value="occupied">Occupied</option>
                <option value="reserved">Reserved</option>
                <option value="maintenance">Maintenance</option>
              </select>
              <input
                placeholder="Facilities (comma-separated)"
                value={editingRoom.facilitiesText}
                onChange={(e) => setEditingRoom((r) => (r ? { ...r, facilitiesText: e.target.value } : r))}
                className="sm:col-span-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
            </div>
            <textarea
              rows={2}
              placeholder="Room Description"
              value={editingRoom.description}
              onChange={(e) => setEditingRoom((r) => (r ? { ...r, description: e.target.value } : r))}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={editingRoom.isActive}
                onChange={(e) => setEditingRoom((r) => (r ? { ...r, isActive: e.target.checked } : r))}
              />
              <span>Available / Active for Customer Booking</span>
            </label>
            <RoomImageManager
              images={editingRoom.images}
              onChange={(imgs) => setEditingRoom((r) => (r ? { ...r, images: imgs } : r))}
            />
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setEditingRoom(null)} className="px-3 py-1.5 rounded-xl border border-[var(--border-subtle)]">Cancel</button>
              <button type="submit" className="px-4 py-1.5 rounded-xl bg-emerald-600 text-white font-semibold">Save Room Changes</button>
            </div>
          </form>
        </div>
      )}

      {editingTable && (
        <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4">
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              const res = await fetch('/api/manager/products', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  kind: 'table',
                  id: editingTable.id,
                  tableNumber: editingTable.tableNumber,
                  zone: editingTable.zone,
                  capacity: Number(editingTable.capacity || 4),
                  status: editingTable.status,
                  departmentId: editingTable.departmentId || null,
                }),
              });
              const j = await res.json();
              setMsg(res.ok ? `Table ${editingTable.tableNumber} updated.` : j.error || 'Could not update table');
              if (res.ok) {
                setEditingTable(null);
                loadData();
              }
            }}
            className="w-full max-w-md rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 text-xs"
          >
            <h4 className="text-sm font-semibold">Edit Table</h4>
            <input
              required
              placeholder="Table Number"
              value={editingTable.tableNumber}
              onChange={(e) => setEditingTable((t) => (t ? { ...t, tableNumber: e.target.value } : t))}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
            <input
              placeholder="Zone"
              value={editingTable.zone}
              onChange={(e) => setEditingTable((t) => (t ? { ...t, zone: e.target.value } : t))}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
            <input
              type="number"
              min="1"
              placeholder="Seats"
              value={editingTable.capacity}
              onChange={(e) => setEditingTable((t) => (t ? { ...t, capacity: e.target.value } : t))}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
            <select
              value={editingTable.departmentId}
              onChange={(e) => setEditingTable((t) => (t ? { ...t, departmentId: e.target.value } : t))}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            >
              <option value="">Shared Dining / Bar</option>
              {departments.map((d) => (
                <option key={d.id} value={d.id}>{d.name} ({d.type})</option>
              ))}
            </select>
            <select
              value={editingTable.status}
              onChange={(e) => setEditingTable((t) => (t ? { ...t, status: e.target.value } : t))}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            >
              <option value="available">Available</option>
              <option value="occupied">Occupied</option>
              <option value="reserved">Reserved</option>
            </select>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setEditingTable(null)} className="px-3 py-1.5 rounded-xl border border-[var(--border-subtle)]">Cancel</button>
              <button type="submit" className="px-4 py-1.5 rounded-xl bg-sky-600 text-white font-semibold">Save Table</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
