import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId, nowIso, withTenantTransaction } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  assertNotCeoOperationalWrite,
  buildSqlBranchFilter,
  getAuthorizedBranchIds,
  requireManagementSession,
  requirePermission,
  requireSession,
  resolveScopedBranchFilter,
} from '@/lib/auth/session';
import { isCompanyWideManagementRole, PERMISSIONS } from '@/lib/auth/permissions';
import { recordAuditLog } from '@/lib/domain/audit';
import { assertBranchOperational } from '@/lib/domain/branches';
import { removeArchiveOrReassignProduct } from '@/lib/domain/product-management';
import {
  adoptCatalogueItemsForBusiness,
  BEVERAGE_SUPER_CATEGORIES,
  searchGlobalCatalogue,
  SUPER_CATEGORY_LABELS,
} from '@/lib/menu/catalogue';
import {
  DAY_NAMES,
  ensureDefaultMealPeriods,
  evaluateMenuForBusiness,
  listMealPeriods,
  setProductLiveAvailability,
} from '@/lib/menu/scheduler';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    const { searchParams } = new URL(req.url);
    const branchId = searchParams.get('branchId') || null;
    const mode = searchParams.get('mode');

    if (mode === 'catalogue') {
      const db = await getDb();
      const deptType = searchParams.get('departmentType');
      const prodType = searchParams.get('productType');
      const alcParam = searchParams.get('isAlcoholic');
      const items = await searchGlobalCatalogue(db, {
        q: searchParams.get('q') || undefined,
        superCategory: searchParams.get('superCategory') || undefined,
        subCategory: searchParams.get('subCategory') || undefined,
        departmentType: deptType === 'kitchen' || deptType === 'bar' ? deptType : undefined,
        productType:
          prodType === 'prepared_food' || prodType === 'beverage' || prodType === 'ingredient'
            ? prodType
            : undefined,
        brand: searchParams.get('brand') || undefined,
        barcode: searchParams.get('barcode') || undefined,
        isAlcoholic: alcParam === 'true' ? true : alcParam === 'false' ? false : undefined,
        country: searchParams.get('country') || undefined,
        ingredient: searchParams.get('ingredient') || undefined,
        meatFish: searchParams.get('meatFish') || undefined,
        preparation: searchParams.get('preparation') || undefined,
        limit: searchParams.get('limit') ? Number(searchParams.get('limit')) : undefined,
        offset: searchParams.get('offset') ? Number(searchParams.get('offset')) : undefined,
      });
      return NextResponse.json({
        catalogue: items,
        superCategories: SUPER_CATEGORY_LABELS,
        beverageCategories: BEVERAGE_SUPER_CATEGORIES,
      });
    }

    const payload = await withTenantTransaction(session.businessId, async (tx) => {
      const scope = await resolveScopedBranchFilter(session, branchId, 'view branch menu schedules', { tx });

      const evaluated = await evaluateMenuForBusiness(tx, {
        businessId: session.businessId,
        branchId: branchId || null,
        branchIds: branchId ? null : scope.allBranches ? null : scope.branchIds,
        includeUnavailable: true,
      });
      const fMs = buildSqlBranchFilter('ms.branch_id', scope);
      const fOvd = buildSqlBranchFilter('branch_id', scope);
      const fP = buildSqlBranchFilter('p.branch_id', scope);
      const fProd = buildSqlBranchFilter('branch_id', scope);

      const schedules = await tx
        .prepare(
          `SELECT ms.*, p.name AS product_name, p.selling_price, p.image_url, p.product_type, p.is_available,
                  p.sold_out_manual, d.name AS department_name, d.type AS department_type
           FROM menu_schedules ms
           JOIN products p ON p.id = ms.product_id
           JOIN departments d ON d.id = p.department_id
           WHERE ms.business_id = ? AND ms.is_active = 1 ${fP.clause}
             ${branchId ? 'AND (ms.branch_id IS NULL OR ms.branch_id = ?)' : ''}
           ORDER BY ms.day_of_week ASC, ms.sort_order ASC, p.name ASC`
        )
        .all(session.businessId, ...fP.args, ...(branchId ? [branchId] : []));
      void fMs;

      const specialOverridesRaw = (await tx
        .prepare(
          `SELECT * FROM special_menu_overrides
           WHERE business_id = ? ${
             branchId
               ? 'AND (branch_id IS NULL OR branch_id = ?)'
               : !scope.allBranches
               ? `AND (branch_id IS NULL OR ${fOvd.clause.replace(/^\s*AND\s+/, '')})`
               : ''
           }
           ORDER BY override_date DESC LIMIT 50`
        )
        .all(
          session.businessId,
          ...(branchId ? [branchId] : !scope.allBranches ? fOvd.args : [])
        )) as Array<Record<string, unknown>>;

      // Batched query eliminates N+1 lookups across special_menu_override_items
      const ovIds = specialOverridesRaw.map((ov) => String(ov.id));
      const itemsByOverride = new Map<string, Array<Record<string, unknown>>>();
      if (ovIds.length > 0) {
        const placeholders = ovIds.map(() => '?').join(',');
        const allOvItems = (await tx
          .prepare(
            `SELECT smi.*, p.name AS product_name, p.selling_price AS regular_price
             FROM special_menu_override_items smi
             JOIN products p ON p.id = smi.product_id
             WHERE smi.business_id = ? AND smi.override_id IN (${placeholders})`
          )
          .all(session.businessId, ...ovIds)) as Array<Record<string, unknown>>;
        for (const item of allOvItems) {
          const oid = String(item.override_id);
          const list = itemsByOverride.get(oid) || [];
          list.push(item);
          itemsByOverride.set(oid, list);
        }
      }
      const specialOverrides = specialOverridesRaw.map((ov) => ({
        ...ov,
        items: itemsByOverride.get(String(ov.id)) || [],
      })) as Array<Record<string, unknown>>;

      const fO = buildSqlBranchFilter('o.branch_id', scope);
      const mealPerformance = (await tx
        .prepare(
          `SELECT oi.product_id, oi.product_name, COALESCE(SUM(oi.quantity), 0) AS qty_sold,
                  COALESCE(SUM(oi.line_total), 0) AS revenue
           FROM order_items oi
           JOIN orders o ON o.id = oi.order_id
           WHERE o.business_id = ? AND o.status != 'cancelled' ${fO.clause}
           GROUP BY oi.product_id, oi.product_name
           ORDER BY qty_sold DESC`
        )
        .all(session.businessId, ...fO.args)) as Array<{ product_id: string; product_name: string; qty_sold: number; revenue: number }>;

      const lowIngredients = await tx
        .prepare(
          `SELECT id, name, unit, current_qty, min_stock_level
           FROM products
           WHERE business_id = ? AND is_active = 1 AND product_type = 'ingredient' AND current_qty <= min_stock_level ${fProd.clause}
           ORDER BY current_qty ASC LIMIT 20`
        )
        .all(session.businessId, ...fProd.args);

      const fMpl = buildSqlBranchFilter('branch_id', scope);
      const publishLogs = await tx
        .prepare(
          `SELECT * FROM menu_publish_logs
           WHERE business_id = ? ${fMpl.clause}
           ORDER BY published_at DESC LIMIT 14`
        )
        .all(session.businessId, ...fMpl.args);

      const bizPolicy = await tx
        .prepare(`SELECT timezone, menu_publish_time, allow_alcohol, menu_mode, inventory_deduction_stage FROM businesses WHERE id = ?`)
        .get(session.businessId);

      const allEvaluated = evaluated.allEvaluatedItems;
      const summary = {
        totalMenuItems: allEvaluated.length,
        availableToday: allEvaluated.filter((i) => i.availabilityStatus === 'AVAILABLE_TODAY').length,
        notAvailableToday: allEvaluated.filter((i) => i.availabilityStatus === 'NOT_AVAILABLE_TODAY').length,
        soldOutCount: allEvaluated.filter((i) => i.availabilityStatus === 'SOLD_OUT').length,
        comingSoonCount: allEvaluated.filter((i) => i.availabilityStatus === 'COMING_SOON').length,
        scheduledCount: schedules.length,
        upcomingOverridesCount: specialOverrides.filter((o) => String(o.override_date) >= evaluated.localClock.localDate).length,
        mostOrdered: mealPerformance.slice(0, 5),
        leastOrdered: mealPerformance.length > 1 ? [...mealPerformance].reverse().slice(0, 5) : [],
      };

      return {
        dayNames: DAY_NAMES,
        localClock: evaluated.localClock,
        policy: bizPolicy,
        summary,
        evaluatedMenu: allEvaluated,
        mealPeriods: evaluated.mealPeriods,
        schedules,
        specialOverrides,
        lowIngredients,
        publishLogs,
      };
    });

    return NextResponse.json(payload);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    const body = await parseBoundedJson<Record<string, any>>(req, 64 * 1024);
    const action = String(body.action || '');

    const outcome = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      assertNotCeoOperationalWrite(session, 'create, adopt, schedule, or remove department menu items');

      if (action === 'remove_from_department' || action === 'archive_item' || action === 'restore_item' || action === 'delete_item' || action === 'reassign_department') {
        requirePermission(session, PERMISSIONS.PRODUCTS_CREATE);
        const productId = String(body.productId || '').trim();
        const prodRow = (await tx
          .prepare(`SELECT id, branch_id FROM products WHERE id = ? AND business_id = ? LIMIT 1`)
          .get(productId, session.businessId)) as { id: string; branch_id: string } | undefined;
        if (!prodRow) {
          return { status: 404 as const, body: { error: 'Menu or inventory item not found for this business.' } };
        }
        await assertBranchAccessOrAlert(session, prodRow.branch_id, 'manage department menu item', { tx });
        const modeMap: Record<string, 'remove_from_department' | 'archive' | 'restore' | 'delete' | 'reassign_department'> = {
          remove_from_department: 'remove_from_department',
          archive_item: 'archive',
          restore_item: 'restore',
          delete_item: 'delete',
          reassign_department: 'reassign_department',
        };
        const res = await removeArchiveOrReassignProduct(tx, {
          businessId: session.businessId,
          productId,
          mode: modeMap[action] || 'remove_from_department',
          targetDepartmentId: body.targetDepartmentId ? String(body.targetDepartmentId) : null,
          targetCategoryId: body.targetCategoryId ? String(body.targetCategoryId) : null,
          reason: body.reason ? String(body.reason) : undefined,
          actorUserId: session.userId,
          actorName: session.fullName,
        });
        return { status: 200 as const, body: res };
      }

      if (action === 'adopt_catalogue') {
        requirePermission(session, PERMISSIONS.PRODUCTS_CREATE);
        const departmentId = String(body.departmentId || '').trim();
        const dept = (await tx
          .prepare(`SELECT id, branch_id FROM departments WHERE id = ? AND business_id = ? LIMIT 1`)
          .get(departmentId, session.businessId)) as { id: string; branch_id: string } | undefined;
        if (!dept) {
          return { status: 404 as const, body: { error: 'Target department not found for this business.' } };
        }
        await assertBranchAccessOrAlert(session, dept.branch_id, 'adopt menu catalogue items', { tx });

        const targetBranchId = body.branchId ? String(body.branchId).trim() : dept.branch_id;
        if (targetBranchId !== dept.branch_id) {
          await assertBranchAccessOrAlert(session, targetBranchId, 'adopt menu catalogue items across branch', { tx });
          return { status: 400 as const, body: { error: 'Selected department does not belong to the requested branch.' } };
        }

        await assertBranchOperational(tx, session.businessId, dept.branch_id, 'menu catalogue adoption', {
          allowTemporarilyClosed: true,
        });
        const result = await adoptCatalogueItemsForBusiness(tx, {
          businessId: session.businessId,
          branchId: dept.branch_id,
          departmentId: dept.id,
          allowDepartmentMismatch: Boolean(body.allowDepartmentMismatch),
          actorUserId: session.userId,
          selections: Array.isArray(body.selections) ? body.selections : [],
        });
        await recordAuditLog(tx, {
          businessId: session.businessId,
          actorUserId: session.userId,
          actorName: session.fullName,
          action: 'menu_catalogue_adopted',
          entityType: 'product',
          entityId: result.productIds.join(',').slice(0, 80) || 'batch',
          newValue: { addedCount: result.addedCount },
        });
        return { status: 201 as const, body: result };
      }

      if (action === 'toggle_availability') {
        requirePermission(session, PERMISSIONS.POS_ORDERS_MANAGE);
        const prodRow = (await tx
          .prepare(`SELECT id, branch_id FROM products WHERE id = ? AND business_id = ?`)
          .get(String(body.productId || ''), session.businessId)) as { id: string; branch_id: string } | undefined;
        if (prodRow?.branch_id) {
          await assertBranchAccessOrAlert(session, prodRow.branch_id, 'toggle product availability', { tx });
        }
        const res = await setProductLiveAvailability(tx, {
          businessId: session.businessId,
          productId: String(body.productId || ''),
          available: Boolean(body.available),
          reason: String(body.reason || ''),
          actorUserId: session.userId,
          actorName: session.fullName,
        });
        return { status: 200 as const, body: res };
      }

      if (action === 'assign_schedule') {
        requirePermission(session, PERMISSIONS.PRODUCTS_CREATE);
        const productId = String(body.productId || '');
        const branchId = body.branchId ? String(body.branchId) : null;
        const days = Array.isArray(body.daysOfWeek) ? body.daysOfWeek.map(Number) : [Number(body.dayOfWeek)];
        const mealPeriodKey = String(body.mealPeriodKey || 'all_day');
        const dailyQtyCap = Number(body.dailyQtyCap || 0);

        const prod = (await tx
          .prepare(`SELECT id, branch_id FROM products WHERE id = ? AND business_id = ?`)
          .get(productId, session.businessId)) as { id: string; branch_id: string } | undefined;
        if (!prod) {
          return { status: 404 as const, body: { error: 'Menu item not found' } };
        }
        await assertBranchAccessOrAlert(session, prod.branch_id, 'assign menu schedule', { tx });
        if (branchId && branchId !== prod.branch_id) {
          await assertBranchAccessOrAlert(session, branchId, 'assign menu schedule across branch', { tx });
          return { status: 400 as const, body: { error: 'Menu item does not belong to the specified branch.' } };
        }
        const effectiveBranchId = branchId || prod.branch_id;
        await assertBranchOperational(tx, session.businessId, effectiveBranchId, 'menu schedule assignment', {
          allowTemporarilyClosed: true,
        });

        await tx
          .prepare(`UPDATE products SET is_menu_scheduled = 1, updated_at = ? WHERE id = ? AND business_id = ?`)
          .run(nowIso(), productId, session.businessId);

        for (const day of days) {
          if (day < 0 || day > 6) continue;
          const existing = (await tx
            .prepare(
              `SELECT id FROM menu_schedules
               WHERE business_id = ? AND ${branchId ? 'branch_id = ?' : 'branch_id IS NULL'}
                 AND product_id = ? AND day_of_week = ? AND meal_period_key = ?`
            )
            .get(...(branchId ? [session.businessId, branchId, productId, day, mealPeriodKey] : [session.businessId, productId, day, mealPeriodKey]))) as
            | { id: string }
            | undefined;

          if (!existing) {
            await tx
              .prepare(
                `INSERT INTO menu_schedules
                 (id, business_id, branch_id, product_id, day_of_week, meal_period_key, daily_qty_cap, is_active, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
              )
              .run(newId('msch'), session.businessId, branchId, productId, day, mealPeriodKey, dailyQtyCap, nowIso(), nowIso());
          } else {
            await tx
              .prepare(`UPDATE menu_schedules SET daily_qty_cap = ?, is_active = 1, updated_at = ? WHERE id = ? AND business_id = ?`)
              .run(dailyQtyCap, nowIso(), existing.id, session.businessId);
          }
        }

        return { status: 201 as const, body: { ok: true } };
      }

      if (action === 'remove_schedule') {
        requirePermission(session, PERMISSIONS.PRODUCTS_CREATE);
        const scheduleId = String(body.scheduleId || '').trim();
        const existingSched = (await tx
          .prepare(
            `SELECT ms.id, COALESCE(ms.branch_id, p.branch_id) AS resolved_branch_id
             FROM menu_schedules ms
             LEFT JOIN products p ON p.id = ms.product_id AND p.business_id = ms.business_id
             WHERE ms.id = ? AND ms.business_id = ?
             LIMIT 1`
          )
          .get(scheduleId, session.businessId)) as { id: string; resolved_branch_id: string | null } | undefined;
        if (!existingSched) {
          return { status: 404 as const, body: { error: 'Menu schedule not found' } };
        }
        if (existingSched.resolved_branch_id) {
          await assertBranchAccessOrAlert(session, existingSched.resolved_branch_id, 'remove menu schedule', { tx });
          await assertBranchOperational(tx, session.businessId, existingSched.resolved_branch_id, 'menu schedule removal', {
            allowTemporarilyClosed: true,
          });
        } else if (getAuthorizedBranchIds(session) !== 'ALL') {
          return {
            status: 403 as const,
            body: { error: 'Company-wide menu schedules require executive management authority.' },
          };
        }
        await tx
          .prepare(`DELETE FROM menu_schedules WHERE id = ? AND business_id = ?`)
          .run(scheduleId, session.businessId);
        return { status: 200 as const, body: { ok: true } };
      }

      if (action === 'copy_day_schedule') {
        requirePermission(session, PERMISSIONS.PRODUCTS_CREATE);
        const sourceDay = Number(body.sourceDay);
        const targetDays = Array.isArray(body.targetDays) ? body.targetDays.map(Number) : [];
        const branchId = body.branchId ? String(body.branchId).trim() : null;
        if (branchId) {
          await assertBranchAccessOrAlert(session, branchId, 'copy menu day schedule', { tx });
          await assertBranchOperational(tx, session.businessId, branchId, 'menu schedule updates', {
            allowTemporarilyClosed: true,
          });
        } else if (getAuthorizedBranchIds(session) !== 'ALL') {
          return {
            status: 403 as const,
            body: { error: 'Branch managers must target an authorized branch when copying schedules.' },
          };
        }

        const sourceRows = (await tx
          .prepare(
            `SELECT product_id, meal_period_key, daily_qty_cap, sort_order
             FROM menu_schedules
             WHERE business_id = ? AND day_of_week = ? AND is_active = 1 AND ${branchId ? 'branch_id = ?' : 'branch_id IS NULL'}`
          )
          .all(...(branchId ? [session.businessId, sourceDay, branchId] : [session.businessId, sourceDay]))) as Array<{
          product_id: string;
          meal_period_key: string;
          daily_qty_cap: number;
          sort_order: number;
        }>;

        let copied = 0;
        for (const targetDay of targetDays) {
          if (targetDay < 0 || targetDay > 6 || targetDay === sourceDay) continue;
          for (const row of sourceRows) {
            const exists = await tx
              .prepare(
                `SELECT id FROM menu_schedules
                 WHERE business_id = ? AND ${branchId ? 'branch_id = ?' : 'branch_id IS NULL'}
                   AND product_id = ? AND day_of_week = ? AND meal_period_key = ?`
              )
              .get(...(branchId ? [session.businessId, branchId, row.product_id, targetDay, row.meal_period_key] : [session.businessId, row.product_id, targetDay, row.meal_period_key]));
            if (!exists) {
              await tx
                .prepare(
                  `INSERT INTO menu_schedules
                   (id, business_id, branch_id, product_id, day_of_week, meal_period_key, daily_qty_cap, sort_order, is_active, created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
                )
                .run(newId('msch'), session.businessId, branchId, row.product_id, targetDay, row.meal_period_key, row.daily_qty_cap, row.sort_order, nowIso(), nowIso());
              copied += 1;
            }
          }
        }

        return { status: 200 as const, body: { ok: true, copied } };
      }

      if (action === 'copy_week_to_branch') {
        requirePermission(session, PERMISSIONS.PRODUCTS_CREATE);
        const sourceBranchId = body.sourceBranchId ? String(body.sourceBranchId) : null;
        const targetBranchId = String(body.targetBranchId || '');
        if (sourceBranchId) {
          await assertBranchAccessOrAlert(session, sourceBranchId, 'copy menu schedule from branch', { tx });
        } else if (getAuthorizedBranchIds(session) !== 'ALL') {
          return {
            status: 403 as const,
            body: { error: 'Only executive management can copy from the company-wide template.' },
          };
        }
        await assertBranchAccessOrAlert(session, targetBranchId, 'copy menu schedule to branch', { tx });
        await assertBranchOperational(tx, session.businessId, targetBranchId, 'menu schedule copy', {
          allowTemporarilyClosed: true,
        });
        const sourceRows = (await tx
          .prepare(
            `SELECT product_id, day_of_week, meal_period_key, daily_qty_cap, sort_order
             FROM menu_schedules
             WHERE business_id = ? AND is_active = 1 AND ${sourceBranchId ? 'branch_id = ?' : 'branch_id IS NULL'}`
          )
          .all(...(sourceBranchId ? [session.businessId, sourceBranchId] : [session.businessId]))) as Array<Record<string, unknown>>;

        let copied = 0;
        for (const r of sourceRows) {
          await tx
            .prepare(
              `INSERT INTO menu_schedules
               (id, business_id, branch_id, product_id, day_of_week, meal_period_key, daily_qty_cap, sort_order, is_active, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
            )
            .run(newId('msch'), session.businessId, targetBranchId, r.product_id, r.day_of_week, r.meal_period_key, r.daily_qty_cap, r.sort_order, nowIso(), nowIso());
          copied += 1;
        }
        return { status: 200 as const, body: { ok: true, copied } };
      }

      if (action === 'save_meal_period') {
        requirePermission(session, PERMISSIONS.BUSINESS_SETTINGS_MANAGE);
        if (!isCompanyWideManagementRole(session)) {
          return {
            status: 403 as const,
            body: { error: 'Only executive management can modify company-wide meal periods.' },
          };
        }
        await ensureDefaultMealPeriods(tx, session.businessId);
        const periodKey = String(body.periodKey || '');
        await tx
          .prepare(
            `UPDATE meal_periods
             SET name = COALESCE(?, name),
                 start_time = COALESCE(?, start_time),
                 end_time = COALESCE(?, end_time),
                 is_24_hours = COALESCE(?, is_24_hours),
                 is_active = COALESCE(?, is_active)
             WHERE business_id = ? AND period_key = ?`
          )
          .run(
            body.name ?? null,
            body.startTime ?? null,
            body.endTime ?? null,
            body.is24Hours !== undefined ? (body.is24Hours ? 1 : 0) : null,
            body.isActive !== undefined ? (body.isActive ? 1 : 0) : null,
            session.businessId,
            periodKey
          );
        return { status: 200 as const, body: { ok: true, mealPeriods: await listMealPeriods(tx, session.businessId) } };
      }

      if (action === 'create_special_override') {
        requirePermission(session, PERMISSIONS.PRODUCTS_CREATE);
        const overrideDate = String(body.overrideDate || '').trim();
        const title = String(body.title || '').trim();
        if (!overrideDate || !title) {
          return { status: 400 as const, body: { error: 'Special menu date and title are required' } };
        }
        const targetBranchId = body.branchId ? String(body.branchId).trim() : null;
        if (targetBranchId) {
          await assertBranchAccessOrAlert(session, targetBranchId, 'create special menu override', { tx });
          await assertBranchOperational(tx, session.businessId, targetBranchId, 'special menu override creation', {
            allowTemporarilyClosed: true,
          });
        } else if (getAuthorizedBranchIds(session) !== 'ALL') {
          return {
            status: 403 as const,
            body: { error: 'Branch managers must target their assigned branch for special menu overrides.' },
          };
        }
        const overrideId = newId('ovd');
        const items = (body.items || []) as Array<{
          productId: string;
          specialPrice?: number;
          mealPeriodKey?: string;
          dailyQtyCap?: number;
        }>;
        for (const it of items) {
          const pid = String(it.productId || '').trim();
          const prod = (await tx
            .prepare(`SELECT id, branch_id FROM products WHERE id = ? AND business_id = ? LIMIT 1`)
            .get(pid, session.businessId)) as { id: string; branch_id: string } | undefined;
          if (!prod) {
            return { status: 404 as const, body: { error: `Override item product not found (${pid})` } };
          }
          if (targetBranchId && String(prod.branch_id) !== targetBranchId) {
            return {
              status: 400 as const,
              body: { error: 'Special menu override products must belong to the target branch.' },
            };
          }
        }

        await tx
          .prepare(
            `INSERT INTO special_menu_overrides
             (id, business_id, branch_id, override_date, title, occasion_type, replace_regular_menu, notes, is_active, created_by_user_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
          )
          .run(
            overrideId,
            session.businessId,
            body.branchId ? String(body.branchId) : null,
            overrideDate,
            title,
            String(body.occasionType || 'special'),
            body.replaceRegularMenu === false ? 0 : 1,
            String(body.notes || ''),
            session.userId,
            nowIso()
          );

        for (const it of items) {
          await tx
            .prepare(
              `INSERT INTO special_menu_override_items
               (id, override_id, business_id, product_id, special_price, meal_period_key, daily_qty_cap)
               VALUES (?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
              newId('ovi'),
              overrideId,
              session.businessId,
              it.productId,
              it.specialPrice !== undefined ? Number(it.specialPrice) : null,
              String(it.mealPeriodKey || 'all_day'),
              Number(it.dailyQtyCap || 0)
            );
        }

        await recordAuditLog(tx, {
          businessId: session.businessId,
          actorUserId: session.userId,
          actorName: session.fullName,
          action: 'special_menu_override_created',
          entityType: 'special_menu_override',
          entityId: overrideId,
          newValue: { overrideDate, title, itemsCount: items.length },
        });

        return { status: 201 as const, body: { id: overrideId, overrideDate, title } };
      }

      if (action === 'toggle_special_override') {
        requirePermission(session, PERMISSIONS.PRODUCTS_CREATE);
        const overrideId = String(body.overrideId || '').trim();
        const existingOvd = (await tx
          .prepare(`SELECT id, branch_id FROM special_menu_overrides WHERE id = ? AND business_id = ? LIMIT 1`)
          .get(overrideId, session.businessId)) as { id: string; branch_id: string | null } | undefined;
        if (!existingOvd) {
          return { status: 404 as const, body: { error: 'Special menu override not found' } };
        }
        if (existingOvd.branch_id) {
          await assertBranchAccessOrAlert(session, existingOvd.branch_id, 'toggle special menu override', { tx });
          await assertBranchOperational(tx, session.businessId, existingOvd.branch_id, 'special menu override toggle', {
            allowTemporarilyClosed: true,
          });
        } else if (getAuthorizedBranchIds(session) !== 'ALL') {
          return {
            status: 403 as const,
            body: { error: 'Company-wide special menu overrides require executive management authority.' },
          };
        }
        await tx
          .prepare(`UPDATE special_menu_overrides SET is_active = ? WHERE id = ? AND business_id = ?`)
          .run(body.isActive ? 1 : 0, overrideId, session.businessId);
        return { status: 200 as const, body: { ok: true } };
      }

      return { status: 400 as const, body: { error: 'Unsupported menu management action' } };
    });

    return NextResponse.json(outcome.body, { status: outcome.status });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    const { searchParams } = new URL(req.url);
    const productId = String(searchParams.get('productId') || searchParams.get('id') || '').trim();
    const mode = String(searchParams.get('mode') || 'remove_from_department') as
      | 'remove_from_department'
      | 'archive'
      | 'delete';
    const reason = String(searchParams.get('reason') || '').trim();

    if (!productId) {
      return NextResponse.json({ error: 'productId is required' }, { status: 400 });
    }

    const result = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      assertNotCeoOperationalWrite(session, 'remove or archive menu items');
      requirePermission(session, PERMISSIONS.PRODUCTS_CREATE);

      const prodRow = (await tx
        .prepare(`SELECT id, branch_id FROM products WHERE id = ? AND business_id = ? LIMIT 1`)
        .get(productId, session.businessId)) as { id: string; branch_id: string } | undefined;
      if (!prodRow) {
        return { status: 404 as const, body: { error: 'Menu item not found for this business.' } };
      }
      await assertBranchAccessOrAlert(session, prodRow.branch_id, 'remove menu item', { tx });

      const outcome = await removeArchiveOrReassignProduct(tx, {
        businessId: session.businessId,
        productId,
        mode: mode === 'delete' || mode === 'archive' ? mode : 'remove_from_department',
        reason,
        actorUserId: session.userId,
        actorName: session.fullName,
      });
      return { status: 200 as const, body: outcome };
    });

    return NextResponse.json(result.body, { status: result.status });
  } catch (err) {
    return handleApiError(err);
  }
}
