'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Calendar,
  CalendarDays,
  CheckCircle2,
  ChefHat,
  Clock,
  Copy,
  Flame,
  List,
  Plus,
  Search,
  Sparkles,
  Trash2,
  UtensilsCrossed,
  XCircle,
} from 'lucide-react';
import { formatMoney } from '@/lib/utils/format';

type SuperCategoryEntry = {
  value: string;
  label: string;
};

type CatalogueItem = {
  id: string;
  name: string;
  superCategory: string;
  subCategory: string;
  countryOfOrigin: string;
  departmentType: string;
  productType: string;
  defaultUnit: string;
  preparationOptions: string[];
  ingredients: string[];
  meatFishType: string;
  isAlcoholic: boolean;
  imageUrl: string;
  description: string;
};

type EvaluatedItem = {
  id: string;
  name: string;
  product_type: string;
  department_name: string;
  department_type: string;
  selling_price: number;
  original_price?: number;
  availabilityStatus: 'AVAILABLE_TODAY' | 'NOT_AVAILABLE_TODAY' | 'SOLD_OUT' | 'COMING_SOON';
  availabilityLabel: string;
  canOrder: boolean;
  is_menu_scheduled: number;
  sold_out_manual: number;
  sold_out_reason?: string;
  availability_updated_by?: string;
  availability_updated_at?: string | null;
  mealPeriods?: string[];
  prep_time_minutes?: number;
  country_of_origin?: string;
  preparation_method?: string;
  meat_fish_type?: string;
  is_alcoholic?: number;
  depletedIngredients?: string[];
};

type MealPeriod = {
  id: string;
  period_key: string;
  name: string;
  start_time: string;
  end_time: string;
  is_24_hours: number;
  is_active: number;
};

export function SmartMenuManagerPanel({
  currency,
  branchId,
  branches,
  departments,
  onChanged,
}: {
  currency: string;
  branchId: string;
  branches: Array<{ id: string; name: string }>;
  departments: Array<{ id: string; name: string; type: string; branch_id: string }>;
  onChanged: () => void;
}) {
  const [subTab, setSubTab] = useState<'live' | 'catalogue' | 'scheduler' | 'periods' | 'custom'>('live');
  const [msg, setMsg] = useState('');
  const [loading, setLoading] = useState(false);

  const [menuData, setMenuData] = useState<{
    dayNames: string[];
    localClock: { localDate: string; localTime: string; dayOfWeek: number; dayName: string; timezone: string };
    policy: { timezone: string; menu_publish_time: string; allow_alcohol: number; menu_mode: string; inventory_deduction_stage: string };
    summary: {
      totalMenuItems: number;
      availableToday: number;
      notAvailableToday: number;
      soldOutCount: number;
      comingSoonCount: number;
      scheduledCount: number;
      upcomingOverridesCount: number;
      mostOrdered: Array<{ product_id: string; product_name: string; qty_sold: number; revenue: number }>;
      leastOrdered: Array<{ product_id: string; product_name: string; qty_sold: number; revenue: number }>;
    };
    evaluatedMenu: EvaluatedItem[];
    mealPeriods: MealPeriod[];
    schedules: Array<Record<string, unknown>>;
    specialOverrides: Array<Record<string, unknown>>;
    lowIngredients: Array<Record<string, unknown>>;
    publishLogs: Array<Record<string, unknown>>;
  } | null>(null);

  // Global Catalogue state
  const [catFilters, setCatFilters] = useState({
    q: '',
    superCategory: '',
    country: '',
    ingredient: '',
    meatFish: '',
    preparation: '',
  });
  const [catalogue, setCatalogue] = useState<CatalogueItem[]>([]);
  const [superCategories, setSuperCategories] = useState<Record<string, string>>({});
  const [selectedDeptId, setSelectedDeptId] = useState(departments[0]?.id || '');
  const [draftPrices, setDraftPrices] = useState<Record<string, string>>({});
  const [draftPrep, setDraftPrep] = useState<Record<string, string>>({});
  const [selectedCatIds, setSelectedCatIds] = useState<Record<string, boolean>>({});
  const [adoptScheduled, setAdoptScheduled] = useState(false);
  const [manageMenuItem, setManageMenuItem] = useState<EvaluatedItem | null>(null);
  const [menuRemoveAction, setMenuRemoveAction] = useState<
    'remove_from_department' | 'archive_item' | 'reassign_department' | 'delete_item'
  >('remove_from_department');
  const [menuTargetDeptId, setMenuTargetDeptId] = useState('');
  const [menuRemoveReason, setMenuRemoveReason] = useState('');
  const menuAbortRef = useRef<AbortController | null>(null);
  const catAbortRef = useRef<AbortController | null>(null);

  // Weekly Scheduler state
  const [selectedDay, setSelectedDay] = useState<number>(1); // Monday
  const [viewMode, setViewMode] = useState<'calendar' | 'list'>('calendar');
  const [assignForm, setAssignForm] = useState({
    productId: '',
    mealPeriodKey: 'all_day',
    dailyQtyCap: '0',
  });
  const [copyTargets, setCopyTargets] = useState<number[]>([]);
  const [copyBranchTarget, setCopyBranchTarget] = useState(branches[1]?.id || branches[0]?.id || '');

  // Special Holiday Override state
  const [overrideForm, setOverrideForm] = useState({
    overrideDate: '',
    title: '',
    occasionType: 'holiday',
    replaceRegularMenu: true,
    notes: '',
    productId: '',
    specialPrice: '',
    mealPeriodKey: 'all_day',
  });

  // Custom item creation state
  const [customForm, setCustomForm] = useState({
    departmentId: departments[0]?.id || '',
    name: '',
    description: '',
    productType: 'prepared_food',
    unit: 'plate',
    sellingPrice: '4500',
    purchasePrice: '1800',
    openingQty: '25',
    countryOfOrigin: 'Nigeria',
    meatFishType: '',
    preparationMethod: '',
    isMenuScheduled: true,
    isAlcoholic: false,
  });

  const loadMenuOverview = useCallback(async () => {
    menuAbortRef.current?.abort();
    const ctrl = new AbortController();
    menuAbortRef.current = ctrl;
    try {
      const qs = branchId ? `?branchId=${encodeURIComponent(branchId)}` : '';
      const res = await fetch(`/api/manager/menu${qs}`, { signal: ctrl.signal });
      if (res.ok) {
        const json = await res.json();
        setMenuData(json);
        if (json.evaluatedMenu?.length > 0) {
          setAssignForm((f) => (f.productId ? f : { ...f, productId: json.evaluatedMenu[0].id }));
          setOverrideForm((f) => (f.productId ? f : { ...f, productId: json.evaluatedMenu[0].id }));
        }
      }
    } catch {
      // transient or aborted skip
    }
  }, [branchId]);

  const loadCatalogue = useCallback(async () => {
    catAbortRef.current?.abort();
    const ctrl = new AbortController();
    catAbortRef.current = ctrl;
    try {
      const params = new URLSearchParams({ mode: 'catalogue', limit: '150' });
      if (catFilters.q) params.set('q', catFilters.q);
      if (catFilters.superCategory) params.set('superCategory', catFilters.superCategory);
      if (catFilters.country) params.set('country', catFilters.country);
      if (catFilters.ingredient) params.set('ingredient', catFilters.ingredient);
      if (catFilters.meatFish) params.set('meatFish', catFilters.meatFish);
      if (catFilters.preparation) params.set('preparation', catFilters.preparation);
      const res = await fetch(`/api/manager/menu?${params.toString()}`, { signal: ctrl.signal });
      if (res.ok) {
        const json = await res.json();
        setCatalogue(json.catalogue || []);
        setSuperCategories(json.superCategories || {});
      }
    } catch {
      // transient or aborted skip
    }
  }, [catFilters]);

  useEffect(() => {
    void loadMenuOverview();
    return () => menuAbortRef.current?.abort();
  }, [loadMenuOverview]);

  useEffect(() => {
    if (subTab !== 'catalogue') return;
    const timer = setTimeout(() => {
      void loadCatalogue();
    }, 220);
    return () => {
      clearTimeout(timer);
      catAbortRef.current?.abort();
    };
  }, [subTab, loadCatalogue]);

  useEffect(() => {
    if (!selectedDeptId && departments.length > 0) {
      setSelectedDeptId(departments[0].id);
    }
    if (!customForm.departmentId && departments.length > 0) {
      setCustomForm((f) => ({ ...f, departmentId: departments[0].id }));
    }
  }, [departments, selectedDeptId, customForm.departmentId]);

  const runMenuAction = async (payload: Record<string, unknown>, successText: string) => {
    setLoading(true);
    try {
      const res = await fetch('/api/manager/menu', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (!res.ok) {
        setMsg(json.error || 'Action failed');
        return false;
      }
      setMsg(successText);
      await loadMenuOverview();
      onChanged();
      return true;
    } finally {
      setLoading(false);
    }
  };

  const handleAdoptSingleOrBatch = async (itemsToAdopt: CatalogueItem[]) => {
    if (itemsToAdopt.length === 0) return;
    const deptId = selectedDeptId || departments[0]?.id;
    const targetBranch = branchId || departments.find((d) => d.id === deptId)?.branch_id || branches[0]?.id;
    const selections = itemsToAdopt.map((it) => ({
      catalogueId: it.id,
      sellingPrice: Number(draftPrices[it.id] || 4500),
      preparationMethod: draftPrep[it.id] || '',
      isMenuScheduled: adoptScheduled,
      openingQty: 25,
    }));
    const ok = await runMenuAction(
      {
        action: 'adopt_catalogue',
        branchId: targetBranch,
        departmentId: deptId,
        selections,
      },
      `Published ${selections.length} catalogue item(s) to your private business menu.`
    );
    if (ok) setSelectedCatIds({});
  };

  const superCategoryEntries: SuperCategoryEntry[] = Object.entries(superCategories).map(([value, label]) => ({
    value,
    label,
  }));

  const statusBadge = (st: EvaluatedItem['availabilityStatus']) => {
    if (st === 'AVAILABLE_TODAY') return 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30';
    if (st === 'SOLD_OUT') return 'bg-rose-500/15 text-rose-400 border-rose-500/30';
    if (st === 'COMING_SOON') return 'bg-amber-500/15 text-amber-400 border-amber-500/30';
    return 'bg-slate-500/15 text-slate-300 border-slate-500/30';
  };

  const dayNames = menuData?.dayNames || ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const schedules = menuData?.schedules || [];
  const daySchedules = schedules.filter((s) => Number(s.day_of_week) === selectedDay);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-bold flex items-center gap-2">
            <UtensilsCrossed className="w-5 h-5 text-sky-400" />
            Smart Menu Catalogue & 7-Day Automated Scheduler
          </h2>
          <p className="text-xs text-[var(--text-secondary)]">
            {menuData?.localClock
              ? `Venue Local Clock (${menuData.localClock.timezone}): ${menuData.localClock.dayName}, ${menuData.localClock.localDate} ${menuData.localClock.localTime} • Auto-Publish: ${menuData.policy?.menu_publish_time || '06:00'}`
              : 'Loading menu automation state...'}
          </p>
        </div>
        <div className="flex flex-wrap gap-1.5 text-xs">
          {[
            { id: 'live', label: 'Live Menu & KPIs' },
            { id: 'catalogue', label: 'Global Food Catalogue' },
            { id: 'scheduler', label: '7-Day Scheduler' },
            { id: 'periods', label: 'Meal Periods & Holidays' },
            { id: 'custom', label: 'Add Custom Meal / Meat' },
          ].map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setSubTab(t.id as typeof subTab)}
              className={`px-3 py-1.5 rounded-xl border font-semibold transition ${
                subTab === t.id
                  ? 'bg-sky-600 text-white border-sky-500'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      {msg && (
        <div className="rounded-xl border border-sky-500/30 bg-sky-500/10 px-4 py-2.5 text-xs flex items-center justify-between">
          <span>{msg}</span>
          <button type="button" onClick={() => setMsg('')} className="text-sky-300 font-bold">
            Dismiss
          </button>
        </div>
      )}

      {/* 1. LIVE MENU DASHBOARD & OVERRIDE CONTROL */}
      {subTab === 'live' && menuData && (
        <div className="space-y-5">
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
              <div className="text-[11px] text-[var(--text-secondary)]">Total Menu Items</div>
              <div className="text-xl font-bold tabular-nums mt-1">{menuData.summary.totalMenuItems}</div>
            </div>
            <div className="rounded-2xl border border-emerald-500/30 bg-emerald-500/5 p-4">
              <div className="text-[11px] text-emerald-300">Available Today</div>
              <div className="text-xl font-bold tabular-nums text-emerald-400 mt-1">{menuData.summary.availableToday}</div>
            </div>
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
              <div className="text-[11px] text-[var(--text-secondary)]">Not Today</div>
              <div className="text-xl font-bold tabular-nums mt-1">{menuData.summary.notAvailableToday}</div>
            </div>
            <div className="rounded-2xl border border-rose-500/30 bg-rose-500/5 p-4">
              <div className="text-[11px] text-rose-300">Sold Out</div>
              <div className="text-xl font-bold tabular-nums text-rose-400 mt-1">{menuData.summary.soldOutCount}</div>
            </div>
            <div className="rounded-2xl border border-amber-500/30 bg-amber-500/5 p-4">
              <div className="text-[11px] text-amber-300">Coming Soon</div>
              <div className="text-xl font-bold tabular-nums text-amber-400 mt-1">{menuData.summary.comingSoonCount}</div>
            </div>
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
              <div className="text-[11px] text-[var(--text-secondary)]">Special Overrides</div>
              <div className="text-xl font-bold tabular-nums mt-1">{menuData.summary.upcomingOverridesCount}</div>
            </div>
          </div>

          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 overflow-x-auto">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
              <h3 className="text-sm font-semibold">Today&apos;s Evaluated Customer Menu & Live Override Controls</h3>
              <span className="text-[11px] text-[var(--text-secondary)]">
                Inventory Deduct Stage: <strong className="uppercase text-sky-400">{menuData.policy?.inventory_deduction_stage || 'preparing'}</strong>
              </span>
            </div>
            <table className="w-full text-left text-xs">
              <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                <tr>
                  <th className="py-2 pr-3">Item / Origin</th>
                  <th className="py-2 pr-3">Department</th>
                  <th className="py-2 pr-3">Price</th>
                  <th className="py-2 pr-3">Mode</th>
                  <th className="py-2 pr-3">Customer Status</th>
                  <th className="py-2 pr-3">Audit Trail</th>
                  <th className="py-2">Live Control</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {menuData.evaluatedMenu.map((item) => (
                  <tr key={item.id}>
                    <td className="py-2.5 pr-3">
                      <div className="font-semibold">{item.name}</div>
                      <div className="text-[10px] text-[var(--text-secondary)]">
                        {[item.country_of_origin, item.meat_fish_type, item.preparation_method].filter(Boolean).join(' • ') || item.product_type}
                      </div>
                    </td>
                    <td className="py-2.5 pr-3">{item.department_name}</td>
                    <td className="py-2.5 pr-3 font-bold tabular-nums">{formatMoney(Number(item.selling_price || 0), currency)}</td>
                    <td className="py-2.5 pr-3">
                      {Number(item.is_menu_scheduled) === 1 ? (
                        <span className="text-sky-400 font-medium">Weekly Scheduled</span>
                      ) : (
                        <span className="text-[var(--text-secondary)]">Always On</span>
                      )}
                    </td>
                    <td className="py-2.5 pr-3">
                      <span className={`inline-flex px-2 py-0.5 rounded-full border text-[10px] font-bold uppercase ${statusBadge(item.availabilityStatus)}`}>
                        {item.availabilityLabel}
                      </span>
                      {(item.depletedIngredients?.length || 0) > 0 && (
                        <div className="text-[10px] text-rose-400 mt-0.5">Low: {item.depletedIngredients?.join(', ')}</div>
                      )}
                    </td>
                    <td className="py-2.5 pr-3 text-[10px] text-[var(--text-secondary)]">
                      {item.availability_updated_by ? (
                        <span>
                          {item.availability_updated_by}
                          {item.sold_out_reason ? ` (${item.sold_out_reason})` : ''}
                        </span>
                      ) : (
                        'Auto Scheduler'
                      )}
                    </td>
                    <td className="py-2.5">
                      <div className="flex flex-wrap gap-1.5">
                        {Number(item.sold_out_manual) === 1 ? (
                          <button
                            type="button"
                            disabled={loading}
                            onClick={() =>
                              runMenuAction(
                                { action: 'toggle_availability', productId: item.id, available: true },
                                `${item.name} marked AVAILABLE on customer menu.`
                              )
                            }
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-600 text-white font-semibold"
                          >
                            <CheckCircle2 className="w-3 h-3" /> Mark Available
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={loading}
                            onClick={() =>
                              runMenuAction(
                                { action: 'toggle_availability', productId: item.id, available: false, reason: 'Kitchen/Manager marked sold out' },
                                `${item.name} marked SOLD OUT.`
                              )
                            }
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-rose-500/40 text-rose-400 hover:bg-rose-500/10 font-semibold"
                          >
                            <XCircle className="w-3 h-3" /> Mark Sold Out
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={loading}
                          onClick={() => {
                            setManageMenuItem(item);
                            setMenuRemoveAction('remove_from_department');
                            setMenuTargetDeptId(
                              departments.find((d) => d.name !== item.department_name)?.id || ''
                            );
                            setMenuRemoveReason('');
                          }}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-[var(--border-subtle)] text-amber-300 hover:bg-amber-500/10 font-semibold"
                        >
                          <Trash2 className="w-3 h-3" /> Remove / Move
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 text-xs">
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2">
              <h4 className="font-semibold flex items-center gap-1.5">
                <Flame className="w-4 h-4 text-amber-400" /> Most Ordered Meals
              </h4>
              {menuData.summary.mostOrdered.length === 0 ? (
                <p className="text-[var(--text-secondary)]">No meal orders recorded yet.</p>
              ) : (
                menuData.summary.mostOrdered.map((m) => (
                  <div key={m.product_id} className="flex justify-between py-1 border-b border-[var(--border-subtle)] last:border-0">
                    <span className="font-medium truncate pr-2">{m.product_name}</span>
                    <span className="tabular-nums text-emerald-400 font-semibold">{m.qty_sold} sold</span>
                  </div>
                ))
              )}
            </div>

            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2">
              <h4 className="font-semibold flex items-center gap-1.5">
                <AlertTriangle className="w-4 h-4 text-rose-400" /> Low Ingredient Alerts
              </h4>
              {menuData.lowIngredients.length === 0 ? (
                <p className="text-[var(--text-secondary)]">All recipe ingredients are above minimum thresholds.</p>
              ) : (
                menuData.lowIngredients.map((ing) => (
                  <div key={String(ing.id)} className="flex justify-between py-1 border-b border-[var(--border-subtle)] last:border-0">
                    <span>{String(ing.name)}</span>
                    <span className="text-rose-400 font-bold tabular-nums">
                      {String(ing.current_qty)} / {String(ing.min_stock_level)} {String(ing.unit)}
                    </span>
                  </div>
                ))
              )}
            </div>

            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2">
              <h4 className="font-semibold flex items-center gap-1.5">
                <Clock className="w-4 h-4 text-sky-400" /> Recent Daily Menu Auto-Publishes
              </h4>
              {menuData.publishLogs.length === 0 ? (
                <p className="text-[var(--text-secondary)]">Automatic daily publisher runs continuously in background.</p>
              ) : (
                menuData.publishLogs.slice(0, 5).map((log) => (
                  <div key={String(log.id)} className="flex justify-between py-1 border-b border-[var(--border-subtle)] last:border-0">
                    <span>{String(log.local_date)} • {String(log.timezone || 'Africa/Lagos')}</span>
                    <span className="text-sky-400 font-semibold">{String(log.published_items_count ?? 0)} items</span>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* 2. GLOBAL FOOD & DRINKS CATALOGUE BROWSER */}
      {subTab === 'catalogue' && (
        <div className="space-y-4">
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3 text-xs">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2.5">
              <div className="relative lg:col-span-2">
                <Search className="w-3.5 h-3.5 absolute left-3 top-2.5 text-[var(--text-secondary)]" />
                <input
                  placeholder="Search meal, soup, swallow, drink..."
                  value={catFilters.q}
                  onChange={(e) => setCatFilters((f) => ({ ...f, q: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] pl-8 pr-3 py-2"
                />
              </div>
              <select
                value={catFilters.superCategory}
                onChange={(e) => setCatFilters((f) => ({ ...f, superCategory: e.target.value }))}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
              >
                <option value="">All Categories</option>
                {superCategoryEntries.map((sc) => (
                  <option key={sc.value} value={sc.value}>{sc.label}</option>
                ))}
              </select>
              <input
                placeholder="Country (e.g. Nigeria, Ghana)"
                value={catFilters.country}
                onChange={(e) => setCatFilters((f) => ({ ...f, country: e.target.value }))}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
              />
              <input
                placeholder="Meat/Fish or Ingredient"
                value={catFilters.meatFish}
                onChange={(e) => setCatFilters((f) => ({ ...f, meatFish: e.target.value }))}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
              />
              <input
                placeholder="Prep (Grilled, Pepper, Fried)"
                value={catFilters.preparation}
                onChange={(e) => setCatFilters((f) => ({ ...f, preparation: e.target.value }))}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2"
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-[var(--border-subtle)]">
              <div className="flex flex-wrap items-center gap-3">
                <label className="text-[var(--text-secondary)]">Target Department:</label>
                <select
                  value={selectedDeptId}
                  onChange={(e) => setSelectedDeptId(e.target.value)}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-1.5"
                >
                  {departments.map((d) => (
                    <option key={d.id} value={d.id}>{d.name} ({d.type})</option>
                  ))}
                </select>
                <label className="flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={adoptScheduled}
                    onChange={(e) => setAdoptScheduled(e.target.checked)}
                  />
                  <span>Require Weekly Schedule Before Showing Live</span>
                </label>
              </div>
              <button
                type="button"
                disabled={loading || Object.values(selectedCatIds).filter(Boolean).length === 0}
                onClick={() => handleAdoptSingleOrBatch(catalogue.filter((c) => selectedCatIds[c.id]))}
                className="px-4 py-1.5 rounded-xl bg-sky-600 text-white font-semibold disabled:opacity-40"
              >
                Add Selected ({Object.values(selectedCatIds).filter(Boolean).length}) to My Menu
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3 text-xs">
            {catalogue.map((item) => {
              const prepMethods = item.preparationOptions || [];
              return (
                <div key={item.id} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 flex flex-col justify-between gap-3">
                  <div className="space-y-1.5">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <span className="text-[10px] uppercase tracking-wider text-sky-400 font-bold">
                          {item.subCategory} • {item.countryOfOrigin}
                        </span>
                        <h4 className="text-sm font-bold">{item.name}</h4>
                      </div>
                      <input
                        type="checkbox"
                        checked={Boolean(selectedCatIds[item.id])}
                        onChange={(e) => setSelectedCatIds((s) => ({ ...s, [item.id]: e.target.checked }))}
                        aria-label={`Select ${item.name}`}
                      />
                    </div>
                    <p className="text-[11px] text-[var(--text-secondary)] line-clamp-2">{item.description}</p>
                    <div className="flex flex-wrap gap-1">
                      {item.meatFishType && (
                        <span className="px-2 py-0.5 rounded-full bg-amber-500/10 text-amber-300 text-[10px]">
                          {item.meatFishType}
                        </span>
                      )}
                      {item.isAlcoholic && (
                        <span className="px-2 py-0.5 rounded-full bg-rose-500/10 text-rose-300 text-[10px]">Alcoholic</span>
                      )}
                    </div>
                  </div>

                  <div className="space-y-2 pt-2 border-t border-[var(--border-subtle)]">
                    <div className="grid grid-cols-2 gap-2">
                      <input
                        type="number"
                        placeholder="Price (4500)"
                        value={draftPrices[item.id] ?? '4500'}
                        onChange={(e) => setDraftPrices((p) => ({ ...p, [item.id]: e.target.value }))}
                        className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5 tabular-nums"
                      />
                      {prepMethods.length > 0 ? (
                        <select
                          value={draftPrep[item.id] || ''}
                          onChange={(e) => setDraftPrep((p) => ({ ...p, [item.id]: e.target.value }))}
                          className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-1.5"
                        >
                          <option value="">Default Prep</option>
                          {prepMethods.map((pm) => (
                            <option key={pm} value={pm}>{pm}</option>
                          ))}
                        </select>
                      ) : (
                        <input
                          placeholder="Prep option"
                          value={draftPrep[item.id] || ''}
                          onChange={(e) => setDraftPrep((p) => ({ ...p, [item.id]: e.target.value }))}
                          className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-1.5"
                        />
                      )}
                    </div>
                    <button
                      type="button"
                      disabled={loading}
                      onClick={() => handleAdoptSingleOrBatch([item])}
                      className="w-full rounded-xl bg-sky-600/20 hover:bg-sky-600 hover:text-white text-sky-300 py-1.5 font-semibold transition"
                    >
                      + Publish to My Business Menu
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* 3. SEVEN-DAY WEEKLY MENU SCHEDULER */}
      {subTab === 'scheduler' && menuData && (
        <div className="space-y-4 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap gap-1.5">
              {[1, 2, 3, 4, 5, 6, 0].map((d) => {
                const count = schedules.filter((s) => Number(s.day_of_week) === d).length;
                return (
                  <button
                    key={d}
                    type="button"
                    onClick={() => setSelectedDay(d)}
                    className={`px-3 py-1.5 rounded-xl border font-semibold ${
                      selectedDay === d
                        ? 'bg-sky-600 text-white border-sky-500'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]'
                    }`}
                  >
                    {dayNames[d]} ({count})
                  </button>
                );
              })}
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setViewMode('calendar')}
                className={`px-2.5 py-1 rounded-lg border flex items-center gap-1 ${
                  viewMode === 'calendar' ? 'bg-sky-600 text-white border-sky-500' : 'border-[var(--border-subtle)]'
                }`}
              >
                <CalendarDays className="w-3.5 h-3.5" /> Calendar
              </button>
              <button
                type="button"
                onClick={() => setViewMode('list')}
                className={`px-2.5 py-1 rounded-lg border flex items-center gap-1 ${
                  viewMode === 'list' ? 'bg-sky-600 text-white border-sky-500' : 'border-[var(--border-subtle)]'
                }`}
              >
                <List className="w-3.5 h-3.5" /> List
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
            <div className="lg:col-span-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
              <h3 className="text-sm font-semibold">
                {viewMode === 'calendar' ? `${dayNames[selectedDay]} Menu Schedule (${daySchedules.length})` : `Full 7-Day Weekly Schedule (${schedules.length})`}
              </h3>
              <div className="space-y-2">
                {(viewMode === 'calendar' ? daySchedules : schedules).map((sc) => (
                  <div
                    key={String(sc.id)}
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2"
                  >
                    <div>
                      <div className="font-semibold">
                        {String(sc.product_name)}{' '}
                        <span className="text-sky-400 font-bold">{formatMoney(Number(sc.selling_price || 0), currency)}</span>
                      </div>
                      <div className="text-[11px] text-[var(--text-secondary)]">
                        {dayNames[Number(sc.day_of_week)]} • {String(sc.meal_period_key)} • {String(sc.department_name)}
                        {Number(sc.daily_qty_cap || 0) > 0 ? ` • Daily Cap: ${String(sc.daily_qty_cap)}` : ''}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        runMenuAction({ action: 'remove_schedule', scheduleId: sc.id }, 'Removed item from scheduled day.')
                      }
                      className="px-2.5 py-1 rounded-lg border border-rose-500/30 text-rose-400 hover:bg-rose-500/10"
                    >
                      Remove
                    </button>
                  </div>
                ))}
                {(viewMode === 'calendar' ? daySchedules : schedules).length === 0 && (
                  <p className="text-[var(--text-secondary)] py-4">No meals assigned to {dayNames[selectedDay]} yet.</p>
                )}
              </div>
            </div>

            <div className="space-y-4">
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  await runMenuAction(
                    {
                      action: 'assign_schedule',
                      branchId: branchId || null,
                      productId: assignForm.productId,
                      dayOfWeek: selectedDay,
                      mealPeriodKey: assignForm.mealPeriodKey,
                      dailyQtyCap: Number(assignForm.dailyQtyCap || 0),
                    },
                    `Scheduled item on ${dayNames[selectedDay]}.`
                  );
                }}
                className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3"
              >
                <h4 className="text-sm font-semibold">Assign Meal to {dayNames[selectedDay]}</h4>
                <select
                  value={assignForm.productId}
                  onChange={(e) => setAssignForm((f) => ({ ...f, productId: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                >
                  {menuData.evaluatedMenu.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name} ({formatMoney(Number(item.selling_price || 0), currency)})
                    </option>
                  ))}
                </select>
                <select
                  value={assignForm.mealPeriodKey}
                  onChange={(e) => setAssignForm((f) => ({ ...f, mealPeriodKey: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                >
                  <option value="all_day">All Day</option>
                  {menuData.mealPeriods.map((mp) => (
                    <option key={mp.period_key} value={mp.period_key}>
                      {mp.name} ({mp.start_time} - {mp.end_time})
                    </option>
                  ))}
                </select>
                <input
                  type="number"
                  min="0"
                  placeholder="Optional Daily Quantity Cap (0 = Unlimited)"
                  value={assignForm.dailyQtyCap}
                  onChange={(e) => setAssignForm((f) => ({ ...f, dailyQtyCap: e.target.value }))}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
                <button type="submit" disabled={loading} className="w-full rounded-xl bg-sky-600 text-white py-2 font-semibold">
                  Assign to {dayNames[selectedDay]}
                </button>
              </form>

              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2.5">
                <h4 className="text-sm font-semibold flex items-center gap-1.5">
                  <Copy className="w-4 h-4 text-sky-400" /> Copy {dayNames[selectedDay]} Menu
                </h4>
                <div className="flex flex-wrap gap-1.5">
                  {[1, 2, 3, 4, 5, 6, 0].filter((d) => d !== selectedDay).map((d) => (
                    <button
                      key={d}
                      type="button"
                      onClick={() =>
                        setCopyTargets((prev) => (prev.includes(d) ? prev.filter((x) => x !== d) : [...prev, d]))
                      }
                      className={`px-2 py-1 rounded-lg border ${
                        copyTargets.includes(d) ? 'bg-sky-600 text-white border-sky-500' : 'border-[var(--border-subtle)]'
                      }`}
                    >
                      {dayNames[d].slice(0, 3)}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  disabled={copyTargets.length === 0 || loading}
                  onClick={async () => {
                    const ok = await runMenuAction(
                      {
                        action: 'copy_day_schedule',
                        sourceDay: selectedDay,
                        targetDays: copyTargets,
                        branchId: branchId || null,
                      },
                      `Copied ${dayNames[selectedDay]} schedule to selected day(s).`
                    );
                    if (ok) setCopyTargets([]);
                  }}
                  className="w-full rounded-xl bg-emerald-600 text-white py-1.5 font-semibold disabled:opacity-40"
                >
                  Copy Day Schedule
                </button>

                {branches.length > 1 && (
                  <div className="pt-2 border-t border-[var(--border-subtle)] space-y-2">
                    <div className="font-semibold">Copy Entire Week to Another Branch</div>
                    <select
                      value={copyBranchTarget}
                      onChange={(e) => setCopyBranchTarget(e.target.value)}
                      className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5"
                    >
                      {branches.map((b) => (
                        <option key={b.id} value={b.id}>{b.name}</option>
                      ))}
                    </select>
                    <button
                      type="button"
                      disabled={!copyBranchTarget || loading}
                      onClick={() =>
                        runMenuAction(
                          { action: 'copy_week_to_branch', sourceBranchId: branchId || null, targetBranchId: copyBranchTarget },
                          'Copied weekly menu schedule to target branch.'
                        )
                      }
                      className="w-full rounded-xl border border-sky-500/40 text-sky-400 py-1.5 font-semibold"
                    >
                      Duplicate Week to Branch
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 4. MEAL PERIODS & HOLIDAY OVERRIDES */}
      {subTab === 'periods' && menuData && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5 text-xs">
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
            <h3 className="text-sm font-semibold flex items-center gap-1.5">
              <Clock className="w-4 h-4 text-sky-400" /> Configurable Meal Periods
            </h3>
            {menuData.mealPeriods.map((mp) => (
              <form
                key={mp.id}
                onSubmit={async (e) => {
                  e.preventDefault();
                  const fd = new FormData(e.currentTarget);
                  await runMenuAction(
                    {
                      action: 'save_meal_period',
                      periodKey: mp.period_key,
                      startTime: String(fd.get('startTime') || mp.start_time),
                      endTime: String(fd.get('endTime') || mp.end_time),
                      is24Hours: fd.get('is24Hours') === 'on',
                      isActive: fd.get('isActive') === 'on',
                    },
                    `Updated ${mp.name} operating window.`
                  );
                }}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-3 flex flex-wrap items-center justify-between gap-2"
              >
                <div className="font-semibold w-28">{mp.name}</div>
                <input name="startTime" type="time" defaultValue={mp.start_time} className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-1" />
                <input name="endTime" type="time" defaultValue={mp.end_time} className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-1" />
                <label className="flex items-center gap-1">
                  <input name="is24Hours" type="checkbox" defaultChecked={Boolean(mp.is_24_hours)} />
                  <span>24h</span>
                </label>
                <label className="flex items-center gap-1">
                  <input name="isActive" type="checkbox" defaultChecked={Boolean(mp.is_active)} />
                  <span>On</span>
                </label>
                <button type="submit" className="px-2.5 py-1 rounded-lg bg-sky-600 text-white font-semibold">
                  Save
                </button>
              </form>
            ))}
          </div>

          <div className="space-y-4">
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                const ok = await runMenuAction(
                  {
                    action: 'create_special_override',
                    branchId: branchId || null,
                    overrideDate: overrideForm.overrideDate,
                    title: overrideForm.title,
                    occasionType: overrideForm.occasionType,
                    replaceRegularMenu: overrideForm.replaceRegularMenu,
                    notes: overrideForm.notes,
                    items: overrideForm.productId
                      ? [
                          {
                            productId: overrideForm.productId,
                            specialPrice: overrideForm.specialPrice ? Number(overrideForm.specialPrice) : undefined,
                            mealPeriodKey: overrideForm.mealPeriodKey,
                          },
                        ]
                      : [],
                  },
                  `Created special menu override "${overrideForm.title}" for ${overrideForm.overrideDate}.`
                );
                if (ok) {
                  setOverrideForm((f) => ({ ...f, title: '', notes: '', specialPrice: '' }));
                }
              }}
              className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3"
            >
              <h3 className="text-sm font-semibold flex items-center gap-1.5">
                <Sparkles className="w-4 h-4 text-amber-400" /> Schedule Special Holiday / One-Time Menu
              </h3>
              <p className="text-[11px] text-[var(--text-secondary)]">
                Overrides the selected date (e.g. Christmas, Valentine, New Year) without erasing your regular 7-day weekly schedule.
              </p>
              <div className="grid grid-cols-2 gap-2">
                <input
                  type="date"
                  required
                  value={overrideForm.overrideDate}
                  onChange={(e) => setOverrideForm((f) => ({ ...f, overrideDate: e.target.value }))}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
                <input
                  required
                  placeholder="Occasion Title (e.g. Christmas Feast)"
                  value={overrideForm.title}
                  onChange={(e) => setOverrideForm((f) => ({ ...f, title: e.target.value }))}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <select
                  value={overrideForm.productId}
                  onChange={(e) => setOverrideForm((f) => ({ ...f, productId: e.target.value }))}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                >
                  {menuData.evaluatedMenu.map((item) => (
                    <option key={item.id} value={item.id}>{item.name}</option>
                  ))}
                </select>
                <input
                  type="number"
                  placeholder="Special Event Price (optional)"
                  value={overrideForm.specialPrice}
                  onChange={(e) => setOverrideForm((f) => ({ ...f, specialPrice: e.target.value }))}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
                />
              </div>
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={overrideForm.replaceRegularMenu}
                  onChange={(e) => setOverrideForm((f) => ({ ...f, replaceRegularMenu: e.target.checked }))}
                />
                <span>Replace regular day schedule for this special date</span>
              </label>
              <button type="submit" disabled={loading} className="w-full rounded-xl bg-amber-600 text-white py-2 font-semibold">
                Save Special Date Override
              </button>
            </form>

            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2">
              <h4 className="font-semibold flex items-center gap-1.5">
                <Calendar className="w-4 h-4 text-sky-400" /> Scheduled Holiday Overrides
              </h4>
              {menuData.specialOverrides.length === 0 ? (
                <p className="text-[var(--text-secondary)]">No special date overrides scheduled.</p>
              ) : (
                menuData.specialOverrides.map((ov) => (
                  <div key={String(ov.id)} className="flex items-center justify-between py-1.5 border-b border-[var(--border-subtle)] last:border-0">
                    <div>
                      <div className="font-semibold">{String(ov.title)} ({String(ov.override_date)})</div>
                      <div className="text-[10px] text-[var(--text-secondary)]">
                        {Number(ov.replace_regular_menu) === 1 ? 'Replaces regular schedule' : 'Adds to regular schedule'}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        runMenuAction(
                          { action: 'toggle_special_override', overrideId: ov.id, isActive: !Boolean(ov.is_active) },
                          'Updated special date override status.'
                        )
                      }
                      className="px-2.5 py-1 rounded-lg border border-[var(--border-subtle)]"
                    >
                      {Boolean(ov.is_active) ? 'Disable' : 'Enable'}
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* 5. ADD PRIVATE CUSTOM MEAL / MEAT / FISH / INGREDIENT */}
      {subTab === 'custom' && (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            setLoading(true);
            try {
              const res = await fetch('/api/manager/products', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  kind: 'product',
                  departmentId: customForm.departmentId,
                  name: customForm.name,
                  description: customForm.description,
                  productType: customForm.productType,
                  unit: customForm.unit,
                  sellingPrice: Number(customForm.sellingPrice || 0),
                  purchasePrice: Number(customForm.purchasePrice || 0),
                  openingQty: Number(customForm.openingQty || 0),
                  countryOfOrigin: customForm.countryOfOrigin,
                  meatFishType: customForm.meatFishType,
                  preparationMethod: customForm.preparationMethod,
                  isMenuScheduled: customForm.isMenuScheduled,
                  isAlcoholic: customForm.isAlcoholic,
                }),
              });
              const json = await res.json();
              if (!res.ok) {
                setMsg(json.error || 'Could not create custom menu item');
                return;
              }
              setMsg(`Created private business item "${customForm.name}" (Code: ${json.code}).`);
              setCustomForm((f) => ({ ...f, name: '', description: '', meatFishType: '', preparationMethod: '' }));
              await loadMenuOverview();
              onChanged();
            } finally {
              setLoading(false);
            }
          }}
          className="max-w-2xl rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 text-xs"
        >
          <h3 className="text-sm font-semibold flex items-center gap-2">
            <ChefHat className="w-4 h-4 text-sky-400" /> Add Private Business Meal, Meat, Fish, Drink or Ingredient
          </h3>
          <p className="text-[11px] text-[var(--text-secondary)]">
            Custom items remain 100% private to your business and never modify the GNV Global Catalogue.
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <select
              value={customForm.departmentId}
              onChange={(e) => setCustomForm((f) => ({ ...f, departmentId: e.target.value }))}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            >
              {departments.map((d) => (
                <option key={d.id} value={d.id}>{d.name}</option>
              ))}
            </select>
            <select
              value={customForm.productType}
              onChange={(e) => setCustomForm((f) => ({ ...f, productType: e.target.value }))}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            >
              <option value="prepared_food">Prepared Meal / Food</option>
              <option value="beverage">Drink / Beverage</option>
              <option value="ingredient">Ingredient / Meat / Fish Stock</option>
            </select>
          </div>
          <input
            required
            placeholder="Custom Meal / Product Name *"
            value={customForm.name}
            onChange={(e) => setCustomForm((f) => ({ ...f, name: e.target.value }))}
            className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
          />
          <input
            placeholder="Customer-facing Description"
            value={customForm.description}
            onChange={(e) => setCustomForm((f) => ({ ...f, description: e.target.value }))}
            className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
          />
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            <input
              type="number"
              required
              placeholder="Selling Price"
              value={customForm.sellingPrice}
              onChange={(e) => setCustomForm((f) => ({ ...f, sellingPrice: e.target.value }))}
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
              placeholder="Unit (plate, kg, bottle)"
              value={customForm.unit}
              onChange={(e) => setCustomForm((f) => ({ ...f, unit: e.target.value }))}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
            <input
              type="number"
              placeholder="Opening Stock"
              value={customForm.openingQty}
              onChange={(e) => setCustomForm((f) => ({ ...f, openingQty: e.target.value }))}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <input
              placeholder="Cuisine / Country (e.g. Nigeria)"
              value={customForm.countryOfOrigin}
              onChange={(e) => setCustomForm((f) => ({ ...f, countryOfOrigin: e.target.value }))}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
            <input
              placeholder="Meat / Fish Type (e.g. Catfish)"
              value={customForm.meatFishType}
              onChange={(e) => setCustomForm((f) => ({ ...f, meatFishType: e.target.value }))}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
            <input
              placeholder="Preparation (e.g. Grilled, Peppered)"
              value={customForm.preparationMethod}
              onChange={(e) => setCustomForm((f) => ({ ...f, preparationMethod: e.target.value }))}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
          </div>
          <div className="flex flex-wrap gap-4 pt-1">
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={customForm.isMenuScheduled}
                onChange={(e) => setCustomForm((f) => ({ ...f, isMenuScheduled: e.target.checked }))}
              />
              <span>Manage via 7-Day Weekly Schedule</span>
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={customForm.isAlcoholic}
                onChange={(e) => setCustomForm((f) => ({ ...f, isAlcoholic: e.target.checked }))}
              />
              <span>Contains Alcohol</span>
            </label>
          </div>
          <button type="submit" disabled={loading} className="inline-flex items-center gap-1.5 rounded-xl bg-sky-600 text-white px-5 py-2.5 font-semibold">
            <Plus className="w-4 h-4" /> Create Private Business Item
          </button>
        </form>
      )}

      {manageMenuItem && (
        <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3 text-xs">
            <h4 className="text-sm font-semibold">Remove / Move Department Menu Item</h4>
            <p className="text-[var(--text-secondary)]">
              Item: <strong className="text-white">{manageMenuItem.name}</strong> (Currently in <strong>{manageMenuItem.department_name}</strong>)
            </p>
            <select
              value={menuRemoveAction}
              onChange={(e) => setMenuRemoveAction(e.target.value as typeof menuRemoveAction)}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            >
              <option value="remove_from_department">Remove from {manageMenuItem.department_name} Menu (Archive)</option>
              <option value="reassign_department">Move to Correct Department (e.g. Kitchen / Restaurant)</option>
              <option value="archive_item">Archive Item</option>
              <option value="delete_item">Permanently Delete Custom Record (If No Order/Stock History)</option>
            </select>
            {menuRemoveAction === 'reassign_department' && (
              <select
                value={menuTargetDeptId}
                onChange={(e) => setMenuTargetDeptId(e.target.value)}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              >
                <option value="">Select Target Department...</option>
                {departments.map((d) => (
                  <option key={d.id} value={d.id}>{d.name} ({d.type})</option>
                ))}
              </select>
            )}
            <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-2.5 text-[11px] text-amber-200">
              {menuRemoveAction === 'delete_item'
                ? 'Deletes this custom entry ONLY if it has zero historical orders or stock movements. The Global Food & Beverage Catalogue is never altered.'
                : menuRemoveAction === 'reassign_department'
                  ? 'Moves this item cleanly from its current department (such as Bar) to the selected department while keeping history intact.'
                  : 'Safely unassigns & archives this item from the department menu while preserving historical transactions, inventory ledger records, and the Global Catalogue.'}
            </div>
            <input
              placeholder="Reason (e.g. Added to Bar by mistake)"
              value={menuRemoveReason}
              onChange={(e) => setMenuRemoveReason(e.target.value)}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
            />
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setManageMenuItem(null)} className="px-3 py-1.5 rounded-xl border border-[var(--border-subtle)]">
                Cancel
              </button>
              <button
                type="button"
                disabled={loading}
                onClick={async () => {
                  const target = manageMenuItem;
                  setManageMenuItem(null);
                  await runMenuAction(
                    {
                      action: menuRemoveAction,
                      productId: target.id,
                      targetDepartmentId: menuTargetDeptId || undefined,
                      reason: menuRemoveReason,
                    },
                    menuRemoveAction === 'reassign_department'
                      ? `"${target.name}" moved to the selected department cleanly.`
                      : menuRemoveAction === 'delete_item'
                        ? `"${target.name}" deleted cleanly (Global Catalogue preserved).`
                        : `"${target.name}" removed from ${target.department_name} cleanly (history & Global Catalogue preserved).`
                  );
                }}
                className="px-4 py-1.5 rounded-xl bg-rose-600 text-white font-semibold"
              >
                Confirm
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
