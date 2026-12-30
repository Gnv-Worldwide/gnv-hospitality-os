'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Plus, Search, Wine } from 'lucide-react';
import { formatMoney } from '@/lib/utils/format';

interface BeverageVariant {
  label: string;
  volumeMl: number;
  suggestedPrice: number;
  isFractional?: boolean;
  servingSizeMl?: number;
}

interface CatalogueBeverage {
  id: string;
  code: string;
  name: string;
  brand: string;
  barcode: string;
  sizeLabel: string;
  bottleVolumeMl: number;
  servingSizeMl: number;
  availableSizes: BeverageVariant[];
  isFractional: boolean;
  abv: number;
  superCategory: string;
  subCategory: string;
  countryOfOrigin: string;
  defaultUnit: string;
  description: string;
  imageUrl: string;
  isAlcoholic: boolean;
  suggestedPrice: number;
}

const BEVERAGE_CATEGORIES = [
  { key: 'drinks_all', label: 'All Beverages' },
  { key: 'whisky_cognac', label: 'A. Whisky & Cognac' },
  { key: 'red_wines', label: 'B. Red Wines' },
  { key: 'white_wines', label: 'C. White Wines' },
  { key: 'beer_stout', label: 'D. Beer & Stout' },
  { key: 'soft_drinks', label: 'E. Soft Drinks & Malt' },
  { key: 'spirits_liqueurs', label: 'F. Vodka, Gin, Rum, Brandy & Tequila' },
  { key: 'champagne_sparkling', label: 'Champagne & Sparkling Wine' },
  { key: 'energy_water_juices', label: 'Energy Drinks, Water & Fruit Juices' },
  { key: 'cocktails_mocktails', label: 'Cocktails, Mocktails & Non-Alcoholic' },
];

export function BarBeverageCataloguePanel({
  currency,
  branchId,
  departments,
  suppliers,
  onImported,
}: {
  currency: string;
  branchId: string;
  departments: Array<{ id: string; name: string; type: string; branch_id: string }>;
  suppliers: Array<{ id: string; name: string }>;
  onImported: (message: string) => void;
}) {
  const barDepts = departments.filter((d) => String(d.type).toLowerCase() === 'bar');
  const selectableDepts = barDepts.length > 0 ? barDepts : departments;

  const [selectedDeptId, setSelectedDeptId] = useState(selectableDepts[0]?.id || '');
  const [categoryFilter, setCategoryFilter] = useState('drinks_all');
  const [searchQuery, setSearchQuery] = useState('');
  const [items, setItems] = useState<CatalogueBeverage[]>([]);
  const [loading, setLoading] = useState(false);
  const [activeBev, setActiveBev] = useState<CatalogueBeverage | null>(null);
  const [showCustomForm, setShowCustomForm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [localError, setLocalError] = useState('');
  const abortRef = useRef<AbortController | null>(null);

  const [adoptForm, setAdoptForm] = useState({
    sizeLabel: '',
    bottleVolumeMl: '750',
    servingSizeMl: '35',
    isFractional: false,
    purchasePrice: '0',
    sellingPrice: '0',
    openingQty: '24',
    minStockLevel: '6',
    supplierId: '',
    barcode: '',
    expiryDate: '',
    storageLocation: 'Main Bar Store',
  });

  const [customForm, setCustomForm] = useState({
    name: '',
    brand: '',
    sizeLabel: '75cl Bottle',
    bottleVolumeMl: '750',
    servingSizeMl: '35',
    isFractional: false,
    unit: 'bottle',
    barcode: '',
    purchasePrice: '0',
    sellingPrice: '0',
    openingQty: '12',
    minStockLevel: '4',
    supplierId: '',
    expiryDate: '',
    storageLocation: 'Bar Counter',
    isAlcoholic: true,
    description: '',
  });

  useEffect(() => {
    if (!selectedDeptId && selectableDepts[0]?.id) {
      setSelectedDeptId(selectableDepts[0].id);
    }
  }, [selectableDepts, selectedDeptId]);

  const fetchCatalogue = useCallback(async (cat: string, q: string) => {
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setLoading(true);
    try {
      const qs = new URLSearchParams({
        mode: 'catalogue',
        departmentType: 'bar',
        productType: 'beverage',
        limit: '120',
      });
      if (cat && cat !== 'drinks_all') qs.set('superCategory', cat);
      if (q.trim()) qs.set('q', q.trim());

      const res = await fetch(`/api/manager/menu?${qs.toString()}`, { signal: ctrl.signal });
      if (res.ok) {
        const json = await res.json();
        setItems(json.catalogue || []);
      }
    } catch (err) {
      if ((err as Error)?.name !== 'AbortError') {
        setLocalError('Could not load global beverage catalogue.');
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => {
      void fetchCatalogue(categoryFilter, searchQuery);
    }, 220);
    return () => {
      clearTimeout(timer);
      abortRef.current?.abort();
    };
  }, [categoryFilter, searchQuery, fetchCatalogue]);

  const openAdoptModal = (bev: CatalogueBeverage) => {
    const defaultSize = bev.availableSizes?.[0] || {
      label: bev.sizeLabel || 'Standard',
      volumeMl: bev.bottleVolumeMl || 750,
      suggestedPrice: bev.suggestedPrice || 2000,
      isFractional: bev.isFractional,
      servingSizeMl: bev.servingSizeMl || 0,
    };
    const price = defaultSize.suggestedPrice || bev.suggestedPrice || 0;
    setActiveBev(bev);
    setLocalError('');
    setAdoptForm({
      sizeLabel: defaultSize.label,
      bottleVolumeMl: String(defaultSize.volumeMl || bev.bottleVolumeMl || 0),
      servingSizeMl: String(defaultSize.servingSizeMl ?? bev.servingSizeMl ?? 0),
      isFractional: Boolean(defaultSize.isFractional ?? bev.isFractional),
      purchasePrice: String(Math.round(price * 0.55)),
      sellingPrice: String(price),
      openingQty: '24',
      minStockLevel: '6',
      supplierId: '',
      barcode: bev.barcode || '',
      expiryDate: '',
      storageLocation: 'Main Bar Store',
    });
  };

  const handleSizeChange = (sizeLabel: string) => {
    if (!activeBev) return;
    const match = activeBev.availableSizes.find((s) => s.label === sizeLabel);
    if (match) {
      setAdoptForm((prev) => ({
        ...prev,
        sizeLabel: match.label,
        bottleVolumeMl: String(match.volumeMl || 0),
        servingSizeMl: String(match.servingSizeMl ?? prev.servingSizeMl),
        isFractional: Boolean(match.isFractional ?? prev.isFractional),
        sellingPrice: String(match.suggestedPrice || prev.sellingPrice),
        purchasePrice: String(Math.round((match.suggestedPrice || 0) * 0.55)),
      }));
    } else {
      setAdoptForm((prev) => ({ ...prev, sizeLabel }));
    }
  };

  const handleAdoptSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeBev || !selectedDeptId) return;
    setSaving(true);
    setLocalError('');
    try {
      const dept = selectableDepts.find((d) => d.id === selectedDeptId);
      const res = await fetch('/api/manager/menu', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'adopt_catalogue',
          branchId: branchId || dept?.branch_id || '',
          departmentId: selectedDeptId,
          selections: [
            {
              catalogueId: activeBev.id,
              sizeLabel: adoptForm.sizeLabel,
              bottleVolumeMl: Number(adoptForm.bottleVolumeMl || 0),
              servingSizeMl: Number(adoptForm.servingSizeMl || 0),
              isFractional: adoptForm.isFractional,
              purchasePrice: Number(adoptForm.purchasePrice || 0),
              sellingPrice: Number(adoptForm.sellingPrice || 0),
              openingQty: Number(adoptForm.openingQty || 0),
              minStockLevel: Number(adoptForm.minStockLevel || 5),
              supplierId: adoptForm.supplierId || null,
              barcode: adoptForm.barcode,
              expiryDate: adoptForm.expiryDate,
              storageLocation: adoptForm.storageLocation,
            },
          ],
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        setLocalError(json.error || 'Could not add beverage to inventory.');
      } else {
        const addedLabel = `${activeBev.name}${adoptForm.sizeLabel ? ` (${adoptForm.sizeLabel})` : ''}`;
        setActiveBev(null);
        onImported(`Added "${addedLabel}" to your business Bar inventory.`);
      }
    } finally {
      setSaving(false);
    }
  };

  const handleCreateCustomBeverage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedDeptId || !customForm.name.trim()) return;
    setSaving(true);
    setLocalError('');
    try {
      const fullName = customForm.sizeLabel.trim()
        ? `${customForm.name.trim()} (${customForm.sizeLabel.trim()})`
        : customForm.name.trim();
      const res = await fetch('/api/manager/products', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'product',
          departmentId: selectedDeptId,
          name: customForm.brand.trim() && !fullName.toLowerCase().includes(customForm.brand.trim().toLowerCase())
            ? `${customForm.brand.trim()} ${fullName}`
            : fullName,
          productType: 'beverage',
          unit: customForm.unit || 'bottle',
          barcode: customForm.barcode,
          purchasePrice: Number(customForm.purchasePrice || 0),
          sellingPrice: Number(customForm.sellingPrice || 0),
          openingQty: Number(customForm.openingQty || 0),
          minStockLevel: Number(customForm.minStockLevel || 5),
          supplierId: customForm.supplierId || null,
          expiryDate: customForm.expiryDate,
          locationLabel: customForm.storageLocation,
          isFractional: customForm.isFractional,
          bottleVolumeMl: Number(customForm.bottleVolumeMl || 0),
          servingSizeMl: Number(customForm.servingSizeMl || 0),
          description: customForm.description || `${customForm.brand ? customForm.brand + ' • ' : ''}${customForm.sizeLabel}`,
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        setLocalError(json.error || 'Could not create custom beverage.');
      } else {
        setShowCustomForm(false);
        setCustomForm((f) => ({ ...f, name: '', brand: '', barcode: '', description: '' }));
        onImported(`Custom tenant beverage "${fullName}" added (${json.sku}). It remains private to your business.`);
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="rounded-2xl border border-amber-500/30 bg-amber-500/5 p-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold flex items-center gap-2 text-amber-300">
            <Wine className="w-4 h-4" /> Global Beverage & Bar Inventory Catalogue
          </h3>
          <p className="text-[11px] text-[var(--text-secondary)]">
            Select a beverage category, choose bottle/can size (33cl, 50cl, 60cl, 75cl, 1L, etc.), set your business pricing & stock, or add a custom tenant beverage.
          </p>
        </div>
        <button
          type="button"
          onClick={() => {
            setShowCustomForm((s) => !s);
            setLocalError('');
          }}
          className="px-3 py-1.5 rounded-xl bg-amber-600 hover:bg-amber-500 text-white text-xs font-semibold flex items-center gap-1.5"
        >
          <Plus className="w-3.5 h-3.5" /> {showCustomForm ? 'Close Custom Form' : 'Add New Beverage'}
        </button>
      </div>

      {localError && (
        <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
          {localError}
        </div>
      )}

      {showCustomForm && (
        <form onSubmit={handleCreateCustomBeverage} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3 text-xs">
          <div className="flex items-center justify-between">
            <h4 className="font-semibold text-sm">Add Custom Beverage (Tenant-Only)</h4>
            <span className="text-[10px] text-[var(--text-secondary)]">Saved only to your business inventory (not global catalogue)</span>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
            <select
              value={selectedDeptId}
              onChange={(e) => setSelectedDeptId(e.target.value)}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            >
              {selectableDepts.map((d) => (
                <option key={d.id} value={d.id}>{d.name} ({d.type})</option>
              ))}
            </select>
            <input
              required
              placeholder="Beverage Name (e.g. Signature Hibiscus Spritz) *"
              value={customForm.name}
              onChange={(e) => setCustomForm((f) => ({ ...f, name: e.target.value }))}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
            <input
              placeholder="Brand (optional)"
              value={customForm.brand}
              onChange={(e) => setCustomForm((f) => ({ ...f, brand: e.target.value }))}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
            <input
              placeholder="Size Label (33cl, 50cl, 75cl, 1L)"
              value={customForm.sizeLabel}
              onChange={(e) => setCustomForm((f) => ({ ...f, sizeLabel: e.target.value }))}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
            <input
              placeholder="Unit (bottle, can, glass)"
              value={customForm.unit}
              onChange={(e) => setCustomForm((f) => ({ ...f, unit: e.target.value }))}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
            <input
              placeholder="Barcode / EAN (optional)"
              value={customForm.barcode}
              onChange={(e) => setCustomForm((f) => ({ ...f, barcode: e.target.value }))}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
            <input
              type="number"
              placeholder="Cost Price"
              value={customForm.purchasePrice}
              onChange={(e) => setCustomForm((f) => ({ ...f, purchasePrice: e.target.value }))}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
            <input
              type="number"
              required
              placeholder="Selling Price *"
              value={customForm.sellingPrice}
              onChange={(e) => setCustomForm((f) => ({ ...f, sellingPrice: e.target.value }))}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
            <input
              type="number"
              placeholder="Opening Quantity"
              value={customForm.openingQty}
              onChange={(e) => setCustomForm((f) => ({ ...f, openingQty: e.target.value }))}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
            <input
              placeholder="Storage Location (e.g. VIP Bar Chiller)"
              value={customForm.storageLocation}
              onChange={(e) => setCustomForm((f) => ({ ...f, storageLocation: e.target.value }))}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
            <input
              type="date"
              placeholder="Expiry Date"
              value={customForm.expiryDate}
              onChange={(e) => setCustomForm((f) => ({ ...f, expiryDate: e.target.value }))}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
            <select
              value={customForm.supplierId}
              onChange={(e) => setCustomForm((f) => ({ ...f, supplierId: e.target.value }))}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            >
              <option value="">Supplier (optional)</option>
              {suppliers.map((s) => (
                <option key={s.id} value={s.id}>{s.name}</option>
              ))}
            </select>
          </div>
          <div className="flex justify-end gap-2">
            <button type="submit" disabled={saving} className="px-4 py-2 rounded-xl bg-emerald-600 text-white font-semibold disabled:opacity-60">
              {saving ? 'Saving...' : 'Save Custom Beverage'}
            </button>
          </div>
        </form>
      )}

      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3">
        <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5 text-xs">
          <select
            value={selectedDeptId}
            onChange={(e) => setSelectedDeptId(e.target.value)}
            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
          >
            {selectableDepts.map((d) => (
              <option key={d.id} value={d.id}>Target Dept: {d.name}</option>
            ))}
          </select>
          <select
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value)}
            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
          >
            {BEVERAGE_CATEGORIES.map((c) => (
              <option key={c.key} value={c.key}>{c.label}</option>
            ))}
          </select>
          <div className="relative">
            <Search className="w-3.5 h-3.5 absolute left-3 top-2.5 text-[var(--text-secondary)]" />
            <input
              placeholder="Search drink, brand, wine varietal, barcode..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] pl-8 pr-3 py-2"
            />
          </div>
        </div>

        {loading && <p className="text-xs text-[var(--text-secondary)]">Loading beverages...</p>}

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 max-h-[460px] overflow-y-auto pr-1">
          {items.map((bev) => (
            <div key={bev.id} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3 flex flex-col justify-between gap-2 text-xs">
              <div>
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="font-semibold text-white">{bev.name}</div>
                    <div className="text-[11px] text-[var(--text-secondary)]">
                      {bev.brand ? `${bev.brand} • ` : ''}{bev.subCategory}
                    </div>
                  </div>
                  <span className={`px-1.5 py-0.5 rounded text-[10px] font-semibold ${bev.isAlcoholic ? 'bg-amber-500/15 text-amber-300' : 'bg-emerald-500/15 text-emerald-300'}`}>
                    {bev.isAlcoholic ? 'Alcoholic' : 'Non-Alc'}
                  </span>
                </div>
                {bev.sizeLabel && (
                  <div className="mt-1 text-[11px] text-sky-400">
                    Sizes: {bev.availableSizes?.length ? bev.availableSizes.map((s) => s.label.split(' ')[0]).join(', ') : bev.sizeLabel}
                  </div>
                )}
              </div>
              <div className="flex items-center justify-between pt-2 border-t border-[var(--border-subtle)]">
                <span className="font-semibold text-emerald-400">{formatMoney(bev.suggestedPrice, currency)}</span>
                <button
                  type="button"
                  onClick={() => openAdoptModal(bev)}
                  className="px-2.5 py-1 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-[11px] font-semibold flex items-center gap-1"
                >
                  <Check className="w-3 h-3" /> Select & Stock
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>

      {activeBev && (
        <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4">
          <form
            onSubmit={handleAdoptSubmit}
            className="w-full max-w-lg rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 text-xs"
          >
            <div className="flex items-center justify-between">
              <h4 className="text-sm font-semibold">Add Beverage to Bar Inventory: {activeBev.name}</h4>
              <button type="button" onClick={() => setActiveBev(null)} className="text-[var(--text-secondary)] hover:text-white">
                Close
              </button>
            </div>
            <div className="grid grid-cols-2 gap-2.5">
              <div className="col-span-2">
                <label className="text-[10px] text-[var(--text-secondary)]">Bottle / Can Size</label>
                {activeBev.availableSizes?.length > 0 ? (
                  <select
                    value={adoptForm.sizeLabel}
                    onChange={(e) => handleSizeChange(e.target.value)}
                    className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                  >
                    {activeBev.availableSizes.map((sz) => (
                      <option key={sz.label} value={sz.label}>
                        {sz.label} ({sz.volumeMl} mL) — Ref {formatMoney(sz.suggestedPrice, currency)}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    value={adoptForm.sizeLabel}
                    onChange={(e) => setAdoptForm((f) => ({ ...f, sizeLabel: e.target.value }))}
                    placeholder="Size (33cl, 50cl, 60cl, 75cl, 1L)"
                    className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                  />
                )}
              </div>
              <div>
                <label className="text-[10px] text-[var(--text-secondary)]">Cost / Purchase Price</label>
                <input
                  type="number"
                  step="0.01"
                  required
                  value={adoptForm.purchasePrice}
                  onChange={(e) => setAdoptForm((f) => ({ ...f, purchasePrice: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
              <div>
                <label className="text-[10px] text-[var(--text-secondary)]">Selling Price</label>
                <input
                  type="number"
                  step="0.01"
                  required
                  value={adoptForm.sellingPrice}
                  onChange={(e) => setAdoptForm((f) => ({ ...f, sellingPrice: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
              <div>
                <label className="text-[10px] text-[var(--text-secondary)]">Quantity in Stock</label>
                <input
                  type="number"
                  step="0.01"
                  required
                  value={adoptForm.openingQty}
                  onChange={(e) => setAdoptForm((f) => ({ ...f, openingQty: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
              <div>
                <label className="text-[10px] text-[var(--text-secondary)]">Minimum Stock Threshold</label>
                <input
                  type="number"
                  step="0.01"
                  value={adoptForm.minStockLevel}
                  onChange={(e) => setAdoptForm((f) => ({ ...f, minStockLevel: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
              <div>
                <label className="text-[10px] text-[var(--text-secondary)]">Barcode</label>
                <input
                  placeholder="Optional barcode"
                  value={adoptForm.barcode}
                  onChange={(e) => setAdoptForm((f) => ({ ...f, barcode: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
              <div>
                <label className="text-[10px] text-[var(--text-secondary)]">Supplier</label>
                <select
                  value={adoptForm.supplierId}
                  onChange={(e) => setAdoptForm((f) => ({ ...f, supplierId: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                >
                  <option value="">No supplier selected</option>
                  {suppliers.map((s) => (
                    <option key={s.id} value={s.id}>{s.name}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="text-[10px] text-[var(--text-secondary)]">Storage Location</label>
                <input
                  value={adoptForm.storageLocation}
                  onChange={(e) => setAdoptForm((f) => ({ ...f, storageLocation: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
              <div>
                <label className="text-[10px] text-[var(--text-secondary)]">Expiry Date (optional)</label>
                <input
                  type="date"
                  value={adoptForm.expiryDate}
                  onChange={(e) => setAdoptForm((f) => ({ ...f, expiryDate: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
            </div>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={adoptForm.isFractional}
                onChange={(e) => setAdoptForm((f) => ({ ...f, isFractional: e.target.checked }))}
              />
              <span>Enable Fractional Pouring / Shot Tracking ({adoptForm.bottleVolumeMl} mL bottle / {adoptForm.servingSizeMl || 35} mL pour)</span>
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setActiveBev(null)} className="px-3 py-1.5 rounded-xl border border-[var(--border-subtle)]">
                Cancel
              </button>
              <button type="submit" disabled={saving} className="px-4 py-1.5 rounded-xl bg-emerald-600 text-white font-semibold disabled:opacity-60">
                {saving ? 'Adding...' : 'Save to Bar Inventory'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
