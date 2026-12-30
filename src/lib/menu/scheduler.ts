import type { DbClient } from '@/lib/db/client';
import { newId, nowIso, withTenantTransaction } from '@/lib/db/client';
import { withPlatformReadOrWrite } from '@/lib/auth/pg-auth-rpc';
import { recordAuditLog } from '@/lib/domain/audit';
import { convertUnit } from '@/lib/domain/inventory';
import { DomainError, safeJsonParse } from '@/lib/utils/format';

export type AvailabilityStatus = 'AVAILABLE_TODAY' | 'NOT_AVAILABLE_TODAY' | 'SOLD_OUT' | 'COMING_SOON';

export const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

export const DEFAULT_MEAL_PERIODS = [
  { period_key: 'breakfast', name: 'Breakfast', start_time: '07:00', end_time: '11:00', is_24_hours: 0, sort_order: 1 },
  { period_key: 'brunch', name: 'Brunch', start_time: '10:00', end_time: '14:00', is_24_hours: 0, sort_order: 2 },
  { period_key: 'lunch', name: 'Lunch', start_time: '12:00', end_time: '16:00', is_24_hours: 0, sort_order: 3 },
  { period_key: 'dinner', name: 'Dinner', start_time: '17:00', end_time: '22:00', is_24_hours: 0, sort_order: 4 },
  { period_key: 'late_night', name: 'Late Night Menu', start_time: '22:00', end_time: '03:00', is_24_hours: 0, sort_order: 5 },
  { period_key: 'special', name: 'Special Menus', start_time: '00:00', end_time: '23:59', is_24_hours: 1, sort_order: 6 },
];

export function getLocalDateTimeInTimezone(
  timezone = 'Africa/Lagos',
  referenceDate: Date = new Date()
): {
  localDate: string;
  dayOfWeek: number;
  weekdayName: string;
  currentHHmm: string;
  timezone: string;
} {
  let tz = timezone || 'Africa/Lagos';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(referenceDate);
  } catch {
    tz = 'Africa/Lagos';
  }

  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = fmt.formatToParts(referenceDate);
  const get = (type: string) => parts.find((p) => p.type === type)?.value || '';
  const year = get('year');
  const month = get('month');
  const day = get('day');
  const hour = get('hour') === '24' ? '00' : get('hour');
  const minute = get('minute');
  const wd = get('weekday').toLowerCase();

  const weekdayMap: Record<string, number> = {
    sun: 0,
    mon: 1,
    tue: 2,
    wed: 3,
    thu: 4,
    fri: 5,
    sat: 6,
  };
  const dayOfWeek = weekdayMap[wd.slice(0, 3)] ?? referenceDate.getUTCDay();

  return {
    localDate: `${year}-${month}-${day}`,
    dayOfWeek,
    weekdayName: DAY_NAMES[dayOfWeek] || 'Monday',
    currentHHmm: `${hour}:${minute}`,
    timezone: tz,
  };
}

function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map((n) => Number.parseInt(n, 10));
  if (!Number.isFinite(h) || !Number.isFinite(m)) return 0;
  return h * 60 + m;
}

export function checkTimeWithinPeriod(
  currentHHmm: string,
  startHHmm: string,
  endHHmm: string,
  is24Hours: boolean
): 'active' | 'before' | 'after' {
  if (is24Hours) return 'active';
  const cur = toMinutes(currentHHmm);
  const start = toMinutes(startHHmm);
  const end = toMinutes(endHHmm);

  if (start <= end) {
    if (cur >= start && cur <= end) return 'active';
    return cur < start ? 'before' : 'after';
  }
  // Overnight window (e.g. 22:00 - 03:00)
  if (cur >= start || cur <= end) return 'active';
  return 'before';
}

export async function ensureDefaultMealPeriods(db: DbClient, businessId: string): Promise<void> {
  const existing = (await db
    .prepare(`SELECT period_key FROM meal_periods WHERE business_id = ?`)
    .all(businessId)) as Array<{ period_key: string }>;
  const existingSet = new Set(existing.map((r) => r.period_key));

  for (const mp of DEFAULT_MEAL_PERIODS) {
    if (!existingSet.has(mp.period_key)) {
      await db
        .prepare(
          `INSERT INTO meal_periods (id, business_id, branch_id, period_key, name, start_time, end_time, is_24_hours, is_active, sort_order)
           VALUES (?, ?, NULL, ?, ?, ?, ?, ?, 1, ?)`
        )
        .run(newId('mpd'), businessId, mp.period_key, mp.name, mp.start_time, mp.end_time, mp.is_24_hours, mp.sort_order);
    }
  }
}

export async function listMealPeriods(db: DbClient, businessId: string) {
  await ensureDefaultMealPeriods(db, businessId);
  return (await db
    .prepare(`SELECT * FROM meal_periods WHERE business_id = ? ORDER BY sort_order ASC`)
    .all(businessId)) as Array<Record<string, unknown>>;
}

export async function evaluateMenuForBusiness(
  db: DbClient,
  params: {
    businessId: string;
    branchId?: string | null;
    branchIds?: string[] | null;
    preferredBranchId?: string | null;
    includeAllActiveBranches?: boolean;
    referenceDate?: Date;
    includeUnavailable?: boolean;
  }
) {
  const biz = (await db
    .prepare(`SELECT id, timezone, menu_publish_time, allow_alcohol, menu_mode FROM businesses WHERE id = ?`)
    .get(params.businessId)) as
    | { id: string; timezone: string; menu_publish_time: string; allow_alcohol: number; menu_mode: string }
    | undefined;
  if (!biz) throw new DomainError('Business not found', 404);

  const normalizedBranchIds = Array.isArray(params.branchIds)
    ? Array.from(new Set(params.branchIds.map((b) => String(b || '').trim()).filter(Boolean)))
    : null;
  const preferredBranchId = params.preferredBranchId ? String(params.preferredBranchId).trim() : null;
  const singleBranchId =
    typeof params.branchId === 'string'
      ? params.branchId.trim()
      : normalizedBranchIds && normalizedBranchIds.length === 1 && !params.includeAllActiveBranches
      ? normalizedBranchIds[0]
      : null;

  const tzBranchId = singleBranchId || preferredBranchId;
  const branch = tzBranchId
    ? ((await db
        .prepare(`SELECT id, timezone FROM branches WHERE id = ? AND business_id = ?`)
        .get(tzBranchId, params.businessId)) as { id: string; timezone: string } | undefined)
    : undefined;

  const tz = branch?.timezone || biz.timezone || 'Africa/Lagos';
  const localClock = getLocalDateTimeInTimezone(tz, params.referenceDate || new Date());

  const mealPeriods = await listMealPeriods(db, params.businessId);
  const periodMap = new Map(mealPeriods.map((m) => [String(m.period_key), m]));

  // Never fall back to all-branch evaluation when an explicit empty branchId/branchIds was supplied
  if (
    (typeof params.branchId === 'string' && params.branchId.trim() === '') ||
    (Array.isArray(params.branchIds) && (normalizedBranchIds?.length ?? 0) === 0)
  ) {
    return {
      localClock,
      mealPeriods,
      activeOverride: null as Record<string, unknown> | null,
      items: [] as Array<
        Record<string, unknown> & {
          id?: string;
          selling_price: number;
          availabilityStatus: AvailabilityStatus;
          availabilityLabel: string;
          canOrder: boolean;
          mealPeriods: string[];
          depletedIngredients: string[];
          ingredientsTags: string[];
        }
      >,
      allEvaluatedItems: [] as Array<
        Record<string, unknown> & {
          id?: string;
          selling_price: number;
          availabilityStatus: AvailabilityStatus;
          availabilityLabel: string;
          canOrder: boolean;
          mealPeriods: string[];
          depletedIngredients: string[];
          ingredientsTags: string[];
        }
      >,
    };
  }

  const scopedBranches = singleBranchId ? [singleBranchId] : normalizedBranchIds;
  const scopedPlaceholders = scopedBranches ? scopedBranches.map(() => '?').join(', ') : '';

  // Active special override for today's localDate (branch-specific or business-wide)
  const overrides = (await db
    .prepare(
      `SELECT * FROM special_menu_overrides
       WHERE business_id = ? AND override_date = ? AND is_active = 1
         AND (branch_id IS NULL ${scopedBranches ? `OR branch_id IN (${scopedPlaceholders})` : ''})
       ORDER BY branch_id DESC, created_at DESC LIMIT 1`
    )
    .all(
      ...(scopedBranches
        ? [params.businessId, localClock.localDate, ...scopedBranches]
        : [params.businessId, localClock.localDate])
    )) as Array<Record<string, unknown>>;
  const activeOverride = overrides[0] || null;

  let overrideItemsMap = new Map<
    string,
    Array<{ mealPeriodKey: string; specialPrice: number | null; dailyQtyCap: number }>
  >();
  if (activeOverride) {
    const ovItems = (await db
      .prepare(`SELECT * FROM special_menu_override_items WHERE override_id = ? AND business_id = ?`)
      .all(String(activeOverride.id), params.businessId)) as Array<Record<string, unknown>>;
    for (const oi of ovItems) {
      const pid = String(oi.product_id);
      const list = overrideItemsMap.get(pid) ?? [];
      list.push({
        mealPeriodKey: String(oi.meal_period_key || 'all_day'),
        specialPrice: oi.special_price !== null && oi.special_price !== undefined ? Number(oi.special_price) : null,
        dailyQtyCap: Number(oi.daily_qty_cap || 0),
      });
      overrideItemsMap.set(pid, list);
    }
  }

  // Weekly recurring schedules for current day_of_week
  const schedArgs: unknown[] = [params.businessId, localClock.dayOfWeek];
  let schedBranchSql = 'branch_id IS NULL';
  if (scopedBranches) {
    schedBranchSql = `(branch_id IS NULL OR branch_id IN (${scopedPlaceholders}))`;
    schedArgs.push(...scopedBranches);
  }
  const todaySchedRows = (await db
    .prepare(
      `SELECT * FROM menu_schedules
       WHERE business_id = ? AND day_of_week = ? AND is_active = 1 AND ${schedBranchSql}`
    )
    .all(...schedArgs)) as Array<Record<string, unknown>>;

  const todaySchedMap = new Map<string, Array<{ mealPeriodKey: string; dailyQtyCap: number }>>();
  for (const s of todaySchedRows) {
    const pid = String(s.product_id);
    const list = todaySchedMap.get(pid) ?? [];
    list.push({
      mealPeriodKey: String(s.meal_period_key || 'all_day'),
      dailyQtyCap: Number(s.daily_qty_cap || 0),
    });
    todaySchedMap.set(pid, list);
  }

  const prodArgs: unknown[] = [params.businessId];
  const branchClause = scopedBranches ? `AND p.branch_id IN (${scopedPlaceholders})` : '';
  if (scopedBranches) prodArgs.push(...scopedBranches);

  const productsRaw = (await db
    .prepare(
      `SELECT p.*, d.name AS department_name, d.type AS department_type,
              COALESCE(pc.name, CASE WHEN p.product_type = 'beverage' THEN 'Drinks' WHEN p.product_type = 'service' THEN 'Services' ELSE 'Dishes' END) AS category_name
       FROM products p
       JOIN departments d ON d.id = p.department_id
       JOIN branches br ON br.id = p.branch_id
       LEFT JOIN product_categories pc ON pc.id = p.category_id
       WHERE p.business_id = ? ${branchClause} AND p.is_active = 1
         AND COALESCE(d.is_active, 1) = 1
         AND br.is_active = 1 AND COALESCE(br.status, 'active') = 'active'
         AND p.product_type != 'ingredient' AND p.selling_price > 0
       ORDER BY p.is_popular DESC, d.type ASC, p.name ASC`
    )
    .all(...prodArgs)) as Array<Record<string, unknown>>;

  // When evaluating a shared catalogue across multiple active branches for a storefront,
  // deduplicate identical items by (normalizedName, product_type) while preferring:
  // 1) the selected branch's own row (unless only another branch copy carries a richer category_id,
  //    in which case preserve the selected branch SKU while inheriting its display category label).
  let products = productsRaw;
  if (params.includeAllActiveBranches && productsRaw.length > 1) {
    const byKey = new Map<string, Record<string, unknown>>();
    const sorted = [...productsRaw].sort((a, b) => {
      const aPref = preferredBranchId && String(a.branch_id) === preferredBranchId ? 0 : 1;
      const bPref = preferredBranchId && String(b.branch_id) === preferredBranchId ? 0 : 1;
      if (aPref !== bPref) return aPref - bPref;
      const aCat = a.category_id ? 0 : 1;
      const bCat = b.category_id ? 0 : 1;
      return aCat - bCat;
    });
    for (const row of sorted) {
      const key = `${String(row.name || '').trim().toLowerCase()}::${String(row.product_type || '')}`;
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, { ...row });
      } else if (!existing.category_id && row.category_id) {
        existing.category_id = row.category_id;
        existing.category_name = row.category_name;
      }
    }
    products = Array.from(byKey.values());
  }

  // Check recipe ingredient sufficiency for recipe-based items
  const recipeRows = (await db
    .prepare(
      `SELECT r.product_id, r.quantity_required, r.unit AS recipe_unit,
              ing.current_qty AS ingredient_qty, ing.name AS ingredient_name, ing.unit AS ingredient_unit
       FROM recipes r
       JOIN products ing ON ing.id = r.ingredient_product_id
       WHERE r.business_id = ?`
    )
    .all(params.businessId)) as Array<{
    product_id: string;
    quantity_required: number;
    recipe_unit: string;
    ingredient_qty: number;
    ingredient_name: string;
    ingredient_unit: string;
  }>;
  const depletedIngredientsByProduct = new Map<string, string[]>();
  for (const r of recipeRows) {
    const requiredQty = convertUnit(
      Number(r.quantity_required),
      String(r.recipe_unit || r.ingredient_unit || ''),
      String(r.ingredient_unit || '')
    );
    if (Number(r.ingredient_qty) < requiredQty) {
      const list = depletedIngredientsByProduct.get(r.product_id) ?? [];
      list.push(r.ingredient_name);
      depletedIngredientsByProduct.set(r.product_id, list);
    }
  }

  const items: Array<
    Record<string, unknown> & {
      id?: string;
      selling_price: number;
      availabilityStatus: AvailabilityStatus;
      availabilityLabel: string;
      canOrder: boolean;
      mealPeriods: string[];
      depletedIngredients: string[];
      ingredientsTags: string[];
    }
  > = [];
  for (const p of products) {
    // Respect alcohol policy
    if (Number(p.is_alcoholic || 0) === 1 && Number(biz.allow_alcohol ?? 1) === 0) {
      continue;
    }

    const productId = String(p.id);
    const isScheduledItem = Number(p.is_menu_scheduled || 0) === 1;
    const manualSoldOut = Number(p.sold_out_manual || 0) === 1 || Number(p.is_available ?? 1) === 0;
    const nonRecipeOut =
      p.product_type !== 'service' &&
      Number(p.is_recipe_item || 0) === 0 &&
      Number(p.is_fractional || 0) === 0 &&
      Number(p.current_qty || 0) <= 0;
    const depletedIngredients = depletedIngredientsByProduct.get(productId) || [];

    const ovList = overrideItemsMap.get(productId) || [];
    const schedList = todaySchedMap.get(productId) || [];
    const replaceRegular = activeOverride && Number(activeOverride.replace_regular_menu ?? 1) === 1;

    let effectiveSlots: Array<{ mealPeriodKey: string; specialPrice?: number | null }> = [];
    if (replaceRegular) {
      effectiveSlots = ovList;
    } else {
      effectiveSlots = [...ovList, ...schedList];
    }

    let availabilityStatus: AvailabilityStatus = 'AVAILABLE_TODAY';
    let availabilityLabel = 'AVAILABLE TODAY';
    let effectivePrice = Number(p.selling_price);
    const activePeriods: string[] = [];

    // 1. Is item scheduled for today?
    if (replaceRegular) {
      if (effectiveSlots.length === 0) {
        availabilityStatus = 'NOT_AVAILABLE_TODAY';
        availabilityLabel = 'NOT AVAILABLE TODAY';
      }
    } else if (isScheduledItem && effectiveSlots.length === 0) {
      availabilityStatus = 'NOT_AVAILABLE_TODAY';
      availabilityLabel = 'NOT AVAILABLE TODAY';
    }

    // Apply special holiday override price if present
    const ovWithPrice = ovList.find((o) => o.specialPrice !== null && o.specialPrice !== undefined);
    if (ovWithPrice?.specialPrice) {
      effectivePrice = ovWithPrice.specialPrice;
    }

    // 2. Check Meal Period windows (Breakfast, Lunch, Dinner, etc.) when slots specify periods
    if (availabilityStatus === 'AVAILABLE_TODAY' && effectiveSlots.length > 0) {
      let hasActive = false;
      let hasUpcoming = false;
      for (const slot of effectiveSlots) {
        activePeriods.push(slot.mealPeriodKey);
        if (slot.mealPeriodKey === 'all_day') {
          hasActive = true;
          break;
        }
        const mp = periodMap.get(slot.mealPeriodKey);
        if (!mp || Number(mp.is_active ?? 1) === 0) {
          hasActive = true;
          continue;
        }
        const check = checkTimeWithinPeriod(
          localClock.currentHHmm,
          String(mp.start_time),
          String(mp.end_time),
          Number(mp.is_24_hours || 0) === 1
        );
        if (check === 'active') hasActive = true;
        else if (check === 'before') hasUpcoming = true;
      }

      if (!hasActive) {
        if (hasUpcoming) {
          availabilityStatus = 'COMING_SOON';
          availabilityLabel = 'COMING SOON';
        } else {
          availabilityStatus = 'NOT_AVAILABLE_TODAY';
          availabilityLabel = 'NOT AVAILABLE TODAY';
        }
      }
    }

    // 3. Check Stock / Live Sold-Out Override (distinguished cleanly from NOT AVAILABLE TODAY!)
    if (availabilityStatus === 'AVAILABLE_TODAY') {
      if (manualSoldOut || nonRecipeOut || depletedIngredients.length > 0) {
        availabilityStatus = 'SOLD_OUT';
        availabilityLabel = 'SOLD OUT';
      }
    }

    if (!params.includeUnavailable && availabilityStatus !== 'AVAILABLE_TODAY') {
      // Still keep sold_out and not_available_today when storefront wants transparent badges, or filter if requested
    }

    items.push({
      ...p,
      selling_price: effectivePrice,
      availabilityStatus,
      availabilityLabel,
      canOrder: availabilityStatus === 'AVAILABLE_TODAY',
      mealPeriods: activePeriods.length > 0 ? activePeriods : ['all_day'],
      depletedIngredients,
      ingredientsTags: safeJsonParse<string[]>(p.ingredients_tags_json, []),
    });
  }

  return {
    localClock,
    mealPeriods,
    activeOverride,
    items: params.includeUnavailable ? items : items.filter((i) => i.availabilityStatus === 'AVAILABLE_TODAY'),
    allEvaluatedItems: items,
  };
}

export async function setProductLiveAvailability(
  db: DbClient,
  params: {
    businessId: string;
    productId: string;
    available: boolean;
    reason?: string;
    actorUserId: string;
    actorName: string;
  }
) {
  const existing = (await db
    .prepare(`SELECT id, branch_id, department_id, name, sold_out_manual, is_available FROM products WHERE id = ? AND business_id = ?`)
    .get(params.productId, params.businessId)) as Record<string, unknown> | undefined;
  if (!existing) throw new DomainError('Menu item not found', 404);

  const now = nowIso();
  const soldOutManual = params.available ? 0 : 1;
  const isAvailable = params.available ? 1 : 0;

  await db
    .prepare(
      `UPDATE products
       SET sold_out_manual = ?, is_available = ?, sold_out_reason = ?, availability_updated_by = ?, availability_updated_at = ?, updated_at = ?
       WHERE id = ? AND business_id = ?`
    )
    .run(
      soldOutManual,
      isAvailable,
      params.available ? '' : params.reason || 'Marked sold out by kitchen/management',
      params.actorName,
      now,
      now,
      params.productId,
      params.businessId
    );

  await recordAuditLog(db, {
    businessId: params.businessId,
    branchId: String(existing.branch_id),
    departmentId: String(existing.department_id),
    actorUserId: params.actorUserId,
    actorName: params.actorName,
    action: params.available ? 'menu_item_marked_available' : 'menu_item_marked_sold_out',
    entityType: 'product',
    entityId: params.productId,
    previousValue: { soldOutManual: existing.sold_out_manual, isAvailable: existing.is_available },
    newValue: { soldOutManual, isAvailable, reason: params.reason || '' },
  });

  return { ok: true, available: params.available, updatedBy: params.actorName, updatedAt: now };
}

export async function runMenuPublishingSweep(db: DbClient, referenceDate: Date = new Date()) {
  const branches = (await withPlatformReadOrWrite(db, 'gnv_menu_cron', (exec) =>
    exec
      .prepare(
        `SELECT br.id AS branch_id, br.business_id, br.timezone AS branch_tz,
                b.timezone AS biz_tz, b.menu_publish_time
         FROM branches br
         JOIN businesses b ON b.id = br.business_id
         WHERE br.is_active = 1 AND COALESCE(br.status, 'active') = 'active' AND b.status = 'active'`
      )
      .all()
  )) as Array<{
    branch_id: string;
    business_id: string;
    branch_tz: string;
    biz_tz: string;
    menu_publish_time: string;
  }>;

  let checked = 0;
  let published = 0;
  let failed = 0;

  for (const row of branches) {
    checked += 1;
    try {
      const tz = row.branch_tz || row.biz_tz || 'Africa/Lagos';
      const clock = getLocalDateTimeInTimezone(tz, referenceDate);
      const publishHHmm = row.menu_publish_time || '06:00';
      if (toMinutes(clock.currentHHmm) < toMinutes(publishHHmm)) {
        continue;
      }

      const didPublish = await withTenantTransaction(row.business_id, async (tx) => {
        const existingLog = await tx
          .prepare(`SELECT id FROM menu_publish_logs WHERE business_id = ? AND branch_id = ? AND local_date = ?`)
          .get(row.business_id, row.branch_id, clock.localDate);
        if (existingLog) return false;

        const evaluated = await evaluateMenuForBusiness(tx, {
          businessId: row.business_id,
          branchId: row.branch_id,
          referenceDate,
          includeUnavailable: false,
        });

        const insertRes = await tx
          .prepare(
            tx.dialect === 'postgres'
              ? `INSERT INTO menu_publish_logs
                 (id, business_id, branch_id, local_date, timezone, published_items_count, override_id, status, published_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, 'published', ?)
                 ON CONFLICT (business_id, branch_id, local_date) DO NOTHING`
              : `INSERT OR IGNORE INTO menu_publish_logs
                 (id, business_id, branch_id, local_date, timezone, published_items_count, override_id, status, published_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, 'published', ?)`
          )
          .run(
            newId('mpl'),
            row.business_id,
            row.branch_id,
            clock.localDate,
            tz,
            evaluated.items.length,
            evaluated.activeOverride ? String(evaluated.activeOverride.id) : null,
            nowIso()
          );

        if (insertRes.changes === 0) return false;

        await recordAuditLog(tx, {
          businessId: row.business_id,
          branchId: row.branch_id,
          actorName: 'GNV Menu Scheduler',
          action: 'daily_menu_auto_published',
          entityType: 'menu_schedule',
          entityId: `${row.branch_id}:${clock.localDate}`,
          newValue: {
            localDate: clock.localDate,
            weekday: clock.weekdayName,
            timezone: tz,
            availableItemsCount: evaluated.items.length,
            specialOverride: evaluated.activeOverride ? String(evaluated.activeOverride.title) : null,
          },
        });
        return true;
      });

      if (didPublish) {
        published += 1;
      }
    } catch {
      failed += 1;
    }
  }

  return { checked, published, failed };
}
