'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { ArrowRightLeft, BedDouble, PackagePlus, QrCode, Truck } from 'lucide-react';
import { formatMoney } from '@/lib/utils/format';
import { QrCodeCard } from '@/components/ui/QrCodeCard';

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
  const [subTab, setSubTab] = useState<'products' | 'rooms' | 'qr' | 'transfer' | 'suppliers'>('products');
  const [data, setData] = useState<{
    products: Array<Record<string, unknown>>;
    productCategories: Array<{ id: string; name: string; department_id: string; department_name: string }>;
    recipes: Array<Record<string, unknown>>;
    roomCategories: Array<{ id: string; name: string; base_price: number }>;
    rooms: Array<Record<string, unknown>>;
    tables: Array<Record<string, unknown>>;
    qrDomain?: { centralQrDomain?: string; customDomain?: string | null };
  }>({ products: [], productCategories: [], recipes: [], roomCategories: [], rooms: [], tables: [] });
  const [suppliers, setSuppliers] = useState<Array<{ id: string; name: string; contact_person: string; phone: string }>>([]);
  const [posList, setPosList] = useState<Array<Record<string, unknown>>>([]);
  const [msg, setMsg] = useState('');

  const [prodForm, setProdForm] = useState({
    departmentId: departments[0]?.id || '',
    categoryId: '',
    name: '',
    sku: '',
    description: '',
    imageUrl: '',
    productType: 'prepared_food',
    unit: 'plate',
    purchasePrice: '0',
    sellingPrice: '0',
    originalPrice: '0',
    openingQty: '50',
    minStockLevel: '5',
    custodianUserId: '',
    isPopular: false,
    specialOfferLabel: '',
    isFractional: false,
    bottleVolumeMl: '750',
    servingSizeMl: '50',
  });
  const [newCategoryName, setNewCategoryName] = useState('');
  const [tableForm, setTableForm] = useState({ branchId: branchId || branches[0]?.id || '', tableNumber: '', zone: 'Main Hall', capacity: '4' });

  const [transferForm, setTransferForm] = useState({
    sourceProductId: '',
    targetDepartmentId: departments[1]?.id || departments[0]?.id || '',
    quantity: '1',
    reason: '',
  });

  const [catForm, setCatForm] = useState({ branchId: branches[0]?.id || '', name: '', basePrice: '50000', maxOccupancy: '2' });
  const [roomForm, setRoomForm] = useState({ branchId: branches[0]?.id || '', categoryId: '', roomNumber: '', pricePerNight: '50000', description: '' });
  const [supForm, setSupForm] = useState({ name: '', contactPerson: '', phone: '', email: '' });
  const [poForm, setPoForm] = useState({ departmentId: departments[0]?.id || '', supplierId: '', productId: '', quantity: '10', unitCost: '1000' });

  const loadData = useCallback(async () => {
    try {
      const qs = branchId ? `?branchId=${encodeURIComponent(branchId)}` : '';
      const [pRes, sRes, poRes] = await Promise.all([
        fetch(`/api/manager/products${qs}`),
        fetch('/api/manager/suppliers'),
        fetch('/api/manager/purchase-orders'),
      ]);
      if (pRes.ok) {
        const pj = await pRes.json();
        setData(pj);
        if (!transferForm.sourceProductId && pj.products?.length > 0) {
          setTransferForm((f) => ({ ...f, sourceProductId: pj.products[0].id }));
        }
        if (!roomForm.categoryId && pj.roomCategories?.length > 0) {
          setRoomForm((f) => ({ ...f, categoryId: pj.roomCategories[0].id }));
        }
        if (!poForm.productId && pj.products?.length > 0) {
          setPoForm((f) => ({ ...f, productId: pj.products[0].id }));
        }
      }
      if (sRes.ok) {
        const sj = await sRes.json();
        setSuppliers(sj.suppliers || []);
        if (!poForm.supplierId && sj.suppliers?.length > 0) {
          setPoForm((f) => ({ ...f, supplierId: sj.suppliers[0].id }));
        }
      }
      if (poRes.ok) setPosList((await poRes.json()).purchaseOrders || []);
    } catch {
      // ignore transient network errors
    }
  }, [branchId, poForm.productId, poForm.supplierId, roomForm.categoryId, transferForm.sourceProductId]);

  useEffect(() => {
    loadData();
  }, [loadData]);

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
      setProdForm((p) => ({ ...p, name: '', sku: '', description: '', imageUrl: '', specialOfferLabel: '' }));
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
            ['products', 'Products & Prices'],
            ['rooms', 'Rooms & Categories'],
            ['qr', 'Tables & QR Codes'],
            ['transfer', 'Stock Transfers'],
            ['suppliers', 'Suppliers & POs'],
          ].map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setSubTab(id as typeof subTab)}
              className={`px-3.5 py-1.5 rounded-xl text-xs font-semibold border ${
                subTab === id
                  ? 'bg-sky-500/15 text-sky-400 border-sky-500/40'
                  : 'border-[var(--border-subtle)] text-[var(--text-secondary)]'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        {msg && <span className="text-xs px-3 py-1 rounded-lg bg-sky-500/15 text-sky-400">{msg}</span>}
      </div>

      {subTab === 'products' && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div className="lg:col-span-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 overflow-x-auto">
            <h3 className="text-sm font-semibold mb-3">Centralized Product & Stock Catalogue</h3>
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
                {data.products.map((p) => (
                  <tr key={String(p.id)}>
                    <td className="py-2 pr-3">
                      <div className="font-semibold">{String(p.name)}</div>
                      <div className="text-[11px] text-[var(--text-secondary)]">
                        {String(p.department_name)} • {String(p.sku)} • Custodian: <strong className="text-sky-400">{String(p.custodian_name || 'Unassigned')}</strong>
                      </div>
                    </td>
                    <td className="py-2 pr-3 tabular-nums">{formatMoney(Number(p.purchase_price), currency)}</td>
                    <td className="py-2 pr-3 tabular-nums font-semibold">{formatMoney(Number(p.selling_price), currency)}</td>
                    <td className="py-2 pr-3 tabular-nums">
                      <span className={Number(p.current_qty) <= Number(p.min_stock_level) ? 'text-rose-400 font-bold' : ''}>
                        {String(p.current_qty)} {String(p.unit)}
                      </span>
                    </td>
                    <td className="py-2 flex gap-1.5">
                      <button
                        type="button"
                        onClick={async () => {
                          const np = window.prompt('New selling price:', String(p.selling_price));
                          if (np && Number(np) >= 0) {
                            await fetch('/api/manager/products', {
                              method: 'PATCH',
                              headers: { 'Content-Type': 'application/json' },
                              body: JSON.stringify({ id: p.id, sellingPrice: Number(np) }),
                            });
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
                            await fetch('/api/manager/products', {
                              method: 'PATCH',
                              headers: { 'Content-Type': 'application/json' },
                              body: JSON.stringify({
                                id: p.id,
                                stockAdjustmentDelta: Number(delta),
                                movementType: Number(delta) > 0 ? 'received' : 'adjusted',
                                reason: 'CEO inventory adjustment',
                              }),
                            });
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
                        className="px-2 py-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] text-[10px] max-w-[120px]"
                      >
                        <option value="">Custodian...</option>
                        {employees.map((emp) => (
                          <option key={emp.user_id} value={emp.user_id}>
                            {emp.full_name}
                          </option>
                        ))}
                      </select>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <form onSubmit={handleCreateProduct} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 text-xs h-fit">
            <h3 className="text-sm font-semibold flex items-center gap-2">
              <PackagePlus className="w-4 h-4 text-sky-400" /> Add Product / Ingredient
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
                  placeholder="New category (e.g. Rice dishes)"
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
      )}

      {subTab === 'rooms' && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div className="lg:col-span-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 overflow-x-auto">
            <h3 className="text-sm font-semibold mb-3 flex items-center gap-2">
              <BedDouble className="w-4 h-4 text-sky-400" /> Configured Rooms ({data.rooms.length})
            </h3>
            <table className="w-full text-xs text-left">
              <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                <tr>
                  <th className="py-2 pr-3">Room #</th>
                  <th className="py-2 pr-3">Category</th>
                  <th className="py-2 pr-3">Branch</th>
                  <th className="py-2 pr-3">Rate / Night</th>
                  <th className="py-2">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {data.rooms.map((rm) => (
                  <tr key={String(rm.id)}>
                    <td className="py-2 pr-3 font-bold">{String(rm.room_number)}</td>
                    <td className="py-2 pr-3">{String(rm.category_name)}</td>
                    <td className="py-2 pr-3">{String(rm.branch_name)}</td>
                    <td className="py-2 pr-3 tabular-nums">{formatMoney(Number(rm.price_per_night), currency)}</td>
                    <td className="py-2 uppercase text-[11px]">{String(rm.status)}</td>
                  </tr>
                ))}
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
                  body: JSON.stringify({ kind: 'room_category', ...catForm, basePrice: Number(catForm.basePrice) }),
                });
                if (res.ok) {
                  setCatForm((c) => ({ ...c, name: '' }));
                  setMsg('Room category added.');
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
              <input
                type="number"
                placeholder="Base Price"
                value={catForm.basePrice}
                onChange={(e) => setCatForm((c) => ({ ...c, basePrice: e.target.value }))}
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
                  body: JSON.stringify({ kind: 'room', ...roomForm, pricePerNight: Number(roomForm.pricePerNight) }),
                });
                if (res.ok) {
                  setRoomForm((r) => ({ ...r, roomNumber: '', description: '' }));
                  setMsg('Room added.');
                  loadData();
                }
              }}
              className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2.5"
            >
              <h4 className="font-semibold">2. Add Room</h4>
              <select
                value={roomForm.categoryId}
                onChange={(e) => setRoomForm((r) => ({ ...r, categoryId: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              >
                {data.roomCategories.map((c) => (
                  <option key={c.id} value={c.id}>{c.name}</option>
                ))}
              </select>
              <input
                required
                placeholder="Room Number (e.g. 301)"
                value={roomForm.roomNumber}
                onChange={(e) => setRoomForm((r) => ({ ...r, roomNumber: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
              <input
                type="number"
                placeholder="Price per night"
                value={roomForm.pricePerNight}
                onChange={(e) => setRoomForm((r) => ({ ...r, pricePerNight: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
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
                  <QrCodeCard
                    key={String(t.id)}
                    title={`Table ${String(t.table_number)}`}
                    subtitle={`${String(t.branch_name)} • ${String(t.zone)} (${String(t.capacity)} seats)`}
                    qrToken={String(t.qr_token || '')}
                    baseUrl={resolvedQrBaseUrl}
                  />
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
              <h4 className="text-sm font-semibold">Add Restaurant / Lounge Table</h4>
              <select
                value={branchId || tableForm.branchId}
                onChange={(e) => setTableForm((t) => ({ ...t, branchId: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              >
                {branches.map((b) => (
                  <option key={b.id} value={b.id}>{b.name}</option>
                ))}
              </select>
              <input
                required
                placeholder="Table Number (e.g. T7, VIP-1)"
                value={tableForm.tableNumber}
                onChange={(e) => setTableForm((t) => ({ ...t, tableNumber: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
              <input
                placeholder="Zone (e.g. Rooftop, Main Hall)"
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
    </div>
  );
}
