import type { DbClient } from '@/lib/db/client';
import { newId, nowIso, withTransaction } from '@/lib/db/client';
import { DomainError, generateRef, roundMoney } from '@/lib/utils/format';
import { notifyDepartmentStaff, notifyManagement, recordAuditLog } from './audit';
import { recordPhysicalStockCount } from './inventory';
import { createLossPreventionAlert } from './loss-prevention';
import { emitBusinessEvent } from '@/lib/events/bus';

export function formatLocalDateInTimezone(timezone: string, date: Date = new Date()): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone || 'Africa/Lagos',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

export function computeNextScheduledCloseUtc(closingTimeHHMM: string, timezone: string): string {
  const [hourStr, minStr] = (closingTimeHHMM || '00:00').split(':');
  const closeHour = Math.min(23, Math.max(0, Number(hourStr) || 0));
  const closeMin = Math.min(59, Math.max(0, Number(minStr) || 0));

  const now = new Date();
  let localParts: { year: number; month: number; day: number; hour: number; minute: number };
  try {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone || 'Africa/Lagos',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
    localParts = {
      year: Number(parts.year),
      month: Number(parts.month),
      day: Number(parts.day),
      hour: Number(parts.hour === '24' ? '0' : parts.hour),
      minute: Number(parts.minute),
    };
  } catch {
    localParts = {
      year: now.getUTCFullYear(),
      month: now.getUTCMonth() + 1,
      day: now.getUTCDate(),
      hour: now.getUTCHours(),
      minute: now.getUTCMinutes(),
    };
  }

  const nowLocalMinutes = localParts.hour * 60 + localParts.minute;
  const closeLocalMinutes = closeHour * 60 + closeMin;
  const daysToAdd = nowLocalMinutes >= closeLocalMinutes ? 1 : 0;

  const approxLocalUtcMs = Date.UTC(
    localParts.year,
    localParts.month - 1,
    localParts.day,
    localParts.hour,
    localParts.minute
  );
  const offsetMs = approxLocalUtcMs - now.getTime();
  const targetLocalUtcMs = Date.UTC(
    localParts.year,
    localParts.month - 1,
    localParts.day + daysToAdd,
    closeHour,
    closeMin
  );
  return new Date(targetLocalUtcMs - offsetMs).toISOString();
}

export async function getOrCreateOpenShift(
  db: DbClient,
  params: {
    businessId: string;
    branchId: string;
    departmentId: string;
    openedByUserId?: string | null;
    openingCash?: number;
  }
): Promise<{ id: string; business_date: string; scheduled_close_at: string; status: string }> {
  const existing = (await db
    .prepare(
      `SELECT id, business_date, scheduled_close_at, status FROM shifts
       WHERE business_id = ? AND branch_id = ? AND department_id = ? AND status = 'open'
       ORDER BY opened_at DESC LIMIT 1`
    )
    .get(params.businessId, params.branchId, params.departmentId)) as
    | { id: string; business_date: string; scheduled_close_at: string; status: string }
    | undefined;

  if (existing) return existing;

  const branch = (await db
    .prepare(`SELECT timezone, closing_time, status, is_active FROM branches WHERE id = ? AND business_id = ?`)
    .get(params.branchId, params.businessId)) as
    | { timezone: string; closing_time: string; status?: string; is_active?: number }
    | undefined;
  if (!branch) {
    throw new DomainError('Branch not found', 404);
  }
  if (branch.status === 'archived') {
    throw new DomainError('Cannot open shifts for an archived branch.', 403, 'BRANCH_ARCHIVED');
  }
  if (branch.status === 'temporarily_closed' || Number(branch.is_active) !== 1) {
    throw new DomainError(
      'Cannot open new shifts while this branch is temporarily closed.',
      403,
      'BRANCH_TEMPORARILY_CLOSED'
    );
  }

  const tz = branch?.timezone || 'Africa/Lagos';
  const closingTime = branch?.closing_time || '00:00';
  const scheduledCloseAt = computeNextScheduledCloseUtc(closingTime, tz);
  const businessDate = formatLocalDateInTimezone(tz);
  const id = newId('shf');

  await db
    .prepare(
      `INSERT INTO shifts (id, business_id, branch_id, department_id, business_date, opened_by_user_id, scheduled_close_at, opening_cash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      params.businessId,
      params.branchId,
      params.departmentId,
      businessDate,
      params.openedByUserId ?? null,
      scheduledCloseAt,
      params.openingCash ?? 0
    );

  return { id, business_date: businessDate, scheduled_close_at: scheduledCloseAt, status: 'open' };
}

export interface ShiftStockLine {
  productId: string;
  productName: string;
  sku: string;
  unit: string;
  openingQty: number;
  receivedQty: number;
  issuedInQty: number;
  soldOrConsumedQty: number;
  damagedQty: number;
  wastageQty: number;
  returnedQty: number;
  expectedClosingQty: number;
  actualClosingQty: number;
  varianceQty: number;
}

export interface ShiftClosingSummary {
  shiftId: string;
  businessDate: string;
  departmentId: string;
  departmentName: string;
  branchName: string;
  itemsSoldCount: number;
  grossSales: number;
  discountsTotal: number;
  netSales: number;
  cashTotal: number;
  cardTotal: number;
  transferTotal: number;
  digitalTotal: number;
  outstandingTotal: number;
  refundsTotal: number;
  returnsTotal: number;
  complimentaryTotal: number;
  damagedTotal: number;
  wastageTotal: number;
  stockLines: ShiftStockLine[];
}

export async function buildShiftSummary(db: DbClient, shiftId: string): Promise<ShiftClosingSummary> {
  const shift = (await db
    .prepare(
      `SELECT s.*, d.name AS department_name, b.name AS branch_name
       FROM shifts s
       JOIN departments d ON d.id = s.department_id
       JOIN branches b ON b.id = s.branch_id
       WHERE s.id = ?`
    )
    .get(shiftId)) as Record<string, unknown> | undefined;

  if (!shift) {
    throw new DomainError('Shift not found', 404);
  }

  const businessId = String(shift.business_id);
  const departmentId = String(shift.department_id);

  const salesAgg = (await db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN oi.is_complimentary = 0 AND dq.status != 'cancelled' THEN oi.quantity ELSE 0 END), 0) AS items_sold,
         COALESCE(SUM(CASE WHEN oi.is_complimentary = 0 AND dq.status != 'cancelled' THEN oi.line_total ELSE 0 END), 0) AS gross_sales,
         COALESCE(SUM(CASE WHEN oi.is_complimentary = 1 AND dq.status != 'cancelled' THEN oi.quantity * oi.unit_price ELSE 0 END), 0) AS complimentary_total
       FROM department_orders dq
       JOIN order_items oi ON oi.department_order_id = dq.id
       WHERE dq.shift_id = ?`
    )
    .get(shiftId)) as { items_sold: number; gross_sales: number; complimentary_total: number };

  const discountAgg = (await db
    .prepare(
      `SELECT COALESCE(SUM(o.discount_amount), 0) AS discounts_total
       FROM orders o
       WHERE o.id IN (SELECT DISTINCT order_id FROM department_orders WHERE shift_id = ?)`
    )
    .get(shiftId)) as { discounts_total: number };

  const paymentRows = (await db
    .prepare(
      `SELECT payment_method, payment_type, COALESCE(SUM(amount), 0) AS total
       FROM payments
       WHERE shift_id = ? AND status = 'completed'
       GROUP BY payment_method, payment_type`
    )
    .all(shiftId)) as Array<{ payment_method: string; payment_type: string; total: number }>;

  let cashTotal = 0;
  let cardTotal = 0;
  let transferTotal = 0;
  let digitalTotal = 0;
  let refundsTotal = 0;

  for (const row of paymentRows) {
    if (row.payment_type === 'refund' || row.payment_type === 'reversal') {
      refundsTotal += Math.abs(row.total);
    } else {
      if (row.payment_method === 'cash') cashTotal += row.total;
      else if (row.payment_method === 'pos_card') cardTotal += row.total;
      else if (row.payment_method === 'bank_transfer') transferTotal += row.total;
      else digitalTotal += row.total;
    }
  }

  const totalCollected = cashTotal + cardTotal + transferTotal + digitalTotal;
  const orderGross = roundMoney(salesAgg.gross_sales || 0);
  const effectiveGrossSales = orderGross > 0 ? orderGross : roundMoney(totalCollected);
  const discountsTotal = roundMoney(discountAgg.discounts_total || 0);
  const netSales = roundMoney(Math.max(0, effectiveGrossSales - discountsTotal - refundsTotal));

  const outstandingRow = (await db
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN o.total_amount > o.amount_paid THEN o.total_amount - o.amount_paid ELSE 0 END), 0) AS outstanding
       FROM orders o
       WHERE o.id IN (SELECT DISTINCT order_id FROM department_orders WHERE shift_id = ?)
         AND o.status != 'cancelled'`
    )
    .get(shiftId)) as { outstanding: number };

  const products = (await db
    .prepare(
      `SELECT id, name, sku, unit, current_qty, purchase_price, selling_price
       FROM products
       WHERE business_id = ? AND department_id = ? AND is_active = 1`
    )
    .all(businessId, departmentId)) as Array<{
    id: string;
    name: string;
    sku: string;
    unit: string;
    current_qty: number;
    purchase_price: number;
    selling_price: number;
  }>;

  const allShiftMovs = (await db
    .prepare(
      `SELECT product_id, movement_type, quantity_delta, previous_qty, new_qty
       FROM stock_movements
       WHERE shift_id = ?
       ORDER BY created_at ASC, id ASC`
    )
    .all(shiftId)) as Array<{
    product_id: string;
    movement_type: string;
    quantity_delta: number;
    previous_qty: number;
    new_qty: number;
  }>;

  const movsByProduct = new Map<string, typeof allShiftMovs>();
  for (const m of allShiftMovs) {
    const pid = String(m.product_id);
    const list = movsByProduct.get(pid);
    if (list) list.push(m);
    else movsByProduct.set(pid, [m]);
  }

  let returnsTotal = 0;
  let damagedTotal = 0;
  let wastageTotal = 0;
  const stockLines: ShiftStockLine[] = [];

  for (const p of products) {
    const movs = movsByProduct.get(String(p.id)) || [];

    let receivedQty = 0;
    let issuedInQty = 0;
    let soldOrConsumedQty = 0;
    let damagedQty = 0;
    let wastageQty = 0;
    let returnedQty = 0;

    for (const m of movs) {
      if (m.movement_type === 'received') receivedQty += m.quantity_delta;
      else if (m.movement_type === 'transfer_in') issuedInQty += m.quantity_delta;
      else if (m.movement_type === 'sold' || m.movement_type === 'consumed') {
        soldOrConsumedQty += Math.abs(m.quantity_delta);
      } else if (m.movement_type === 'damaged' || m.movement_type === 'expired') {
        damagedQty += Math.abs(m.quantity_delta);
      } else if (m.movement_type === 'wastage') {
        wastageQty += Math.abs(m.quantity_delta);
      } else if (m.movement_type === 'returned') {
        returnedQty += Math.abs(m.quantity_delta);
      }
    }

    const expectedClosingQty = Number(p.current_qty);
    const netDeltaDuringShift =
      receivedQty + issuedInQty + returnedQty - soldOrConsumedQty - damagedQty - wastageQty;
    const openingQty =
      movs.length > 0
        ? Number(movs[0].previous_qty)
        : Number((expectedClosingQty - netDeltaDuringShift).toFixed(4));

    damagedTotal += damagedQty * p.purchase_price;
    wastageTotal += wastageQty * p.purchase_price;
    returnsTotal += returnedQty * p.selling_price;

    stockLines.push({
      productId: p.id,
      productName: p.name,
      sku: p.sku,
      unit: p.unit,
      openingQty: Number(openingQty.toFixed(4)),
      receivedQty: Number(receivedQty.toFixed(4)),
      issuedInQty: Number(issuedInQty.toFixed(4)),
      soldOrConsumedQty: Number(soldOrConsumedQty.toFixed(4)),
      damagedQty: Number(damagedQty.toFixed(4)),
      wastageQty: Number(wastageQty.toFixed(4)),
      returnedQty: Number(returnedQty.toFixed(4)),
      expectedClosingQty: Number(expectedClosingQty.toFixed(4)),
      actualClosingQty: Number(expectedClosingQty.toFixed(4)),
      varianceQty: 0,
    });
  }

  return {
    shiftId,
    businessDate: String(shift.business_date),
    departmentId,
    departmentName: String(shift.department_name),
    branchName: String(shift.branch_name),
    itemsSoldCount: Number(salesAgg.items_sold || 0),
    grossSales: effectiveGrossSales,
    discountsTotal,
    netSales,
    cashTotal: roundMoney(cashTotal),
    cardTotal: roundMoney(cardTotal),
    transferTotal: roundMoney(transferTotal),
    digitalTotal: roundMoney(digitalTotal),
    outstandingTotal: roundMoney(outstandingRow?.outstanding || 0),
    refundsTotal: roundMoney(refundsTotal),
    returnsTotal: roundMoney(returnsTotal),
    complimentaryTotal: roundMoney(salesAgg.complimentary_total || 0),
    damagedTotal: roundMoney(damagedTotal),
    wastageTotal: roundMoney(wastageTotal),
    stockLines,
  };
}

export async function closeShift(
  db: DbClient,
  params: {
    shiftId: string;
    closeType: 'staff_closed' | 'automatically_closed';
    closedByUserId?: string | null;
    closedByName: string;
    declaredCash?: number;
    physicalCounts?: Record<string, number>;
  }
): Promise<{ reportId: string; reportRef: string; summary: ShiftClosingSummary }> {
  const shift = (await db
    .prepare(`SELECT * FROM shifts WHERE id = ?`)
    .get(params.shiftId)) as Record<string, unknown> | undefined;

  if (!shift) {
    throw new DomainError('Shift not found', 404);
  }
  if (shift.status === 'closed') {
    throw new DomainError('This shift is already closed and locked', 409, 'SHIFT_ALREADY_CLOSED');
  }

  const businessId = String(shift.business_id);
  const branchId = String(shift.branch_id);
  const departmentId = String(shift.department_id);
  const closedAt = nowIso();

  const summary = await buildShiftSummary(db, params.shiftId);

  if (params.physicalCounts) {
    for (const line of summary.stockLines) {
      if (line.productId in params.physicalCounts) {
        const actual = Number(params.physicalCounts[line.productId]);
        if (!Number.isNaN(actual) && actual >= 0) {
          line.actualClosingQty = actual;
          line.varianceQty = Number((actual - line.expectedClosingQty).toFixed(4));
          if (Math.abs(line.varianceQty) > 0.0001) {
            await recordPhysicalStockCount(db, {
              businessId,
              productId: line.productId,
              countedQty: actual,
              shiftId: params.shiftId,
              countedByUserId: params.closedByUserId,
              countedByName: params.closedByName,
              notes: `Shift closing physical count (${summary.departmentName})`,
              applyAdjustment: true,
            });
          }
        }
      }
    }
  }

  const declaredCash =
    params.closeType === 'staff_closed' && params.declaredCash !== undefined
      ? roundMoney(params.declaredCash)
      : summary.cashTotal;
  const cashVariance = roundMoney(declaredCash - summary.cashTotal);

  if (params.closeType === 'staff_closed' && Math.abs(cashVariance) >= 1) {
    await createLossPreventionAlert(db, {
      businessId,
      branchId,
      departmentId,
      employeeUserId: params.closedByUserId,
      alertType: 'cash_reconciliation_mismatch',
      riskLevel: cashVariance < 0 ? 'high' : 'medium',
      transactionRef: params.shiftId,
      expectedValue: summary.cashTotal,
      actualValue: declaredCash,
      difference: cashVariance,
      explanation: `Cash reconciliation discrepancy in ${summary.departmentName} closed by ${params.closedByName}: expected ${summary.cashTotal}, declared ${declaredCash} (difference ${cashVariance}).`,
    });
  }

  if (params.closeType === 'automatically_closed' && summary.grossSales > 0) {
    await createLossPreventionAlert(db, {
      businessId,
      branchId,
      departmentId,
      alertType: 'unclosed_shift_auto_closed',
      riskLevel: 'medium',
      transactionRef: params.shiftId,
      expectedValue: summary.grossSales,
      actualValue: 0,
      difference: summary.grossSales,
      explanation: `${summary.departmentName} recorded sales (${summary.grossSales}) during ${summary.businessDate} but was not manually closed by staff before the scheduled closing cutoff; closed automatically by server.`,
    });
  }

  await db
    .prepare(`UPDATE shifts SET status = 'closed', close_type = ?, closed_by_user_id = ?, closed_at = ? WHERE id = ?`)
    .run(params.closeType, params.closedByUserId ?? null, closedAt, params.shiftId);

  const reportId = newId('rpt');
  const reportRef = generateRef('RPT');
  const financialSummary = {
    branchName: summary.branchName,
    departmentName: summary.departmentName,
    closeLabel: params.closeType === 'automatically_closed' ? 'AUTOMATICALLY CLOSED' : 'STAFF CLOSED',
    cashTotal: summary.cashTotal,
    cardTotal: summary.cardTotal,
    transferTotal: summary.transferTotal,
    digitalTotal: summary.digitalTotal,
    declaredCash,
    cashVariance,
  };

  await db
    .prepare(
      `INSERT INTO daily_closing_reports
       (id, report_ref, business_id, branch_id, department_id, shift_id, business_date, close_type, closed_by_user_id, closed_by_name, closed_at,
        items_sold_count, gross_sales, discounts_total, net_sales, cash_total, card_total, transfer_total, digital_total, outstanding_total,
        refunds_total, returns_total, complimentary_total, damaged_total, wastage_total, declared_cash, cash_variance, stock_summary_json, financial_summary_json, is_locked)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`
    )
    .run(
      reportId,
      reportRef,
      businessId,
      branchId,
      departmentId,
      params.shiftId,
      summary.businessDate,
      params.closeType,
      params.closedByUserId ?? null,
      params.closedByName,
      closedAt,
      summary.itemsSoldCount,
      summary.grossSales,
      summary.discountsTotal,
      summary.netSales,
      summary.cashTotal,
      summary.cardTotal,
      summary.transferTotal,
      summary.digitalTotal,
      summary.outstandingTotal,
      summary.refundsTotal,
      summary.returnsTotal,
      summary.complimentaryTotal,
      summary.damagedTotal,
      summary.wastageTotal,
      declaredCash,
      cashVariance,
      JSON.stringify(summary.stockLines),
      JSON.stringify(financialSummary)
    );

  await recordAuditLog(db, {
    businessId,
    branchId,
    departmentId,
    actorUserId: params.closedByUserId,
    actorName: params.closedByName,
    action: params.closeType === 'automatically_closed' ? 'shift_auto_closed' : 'shift_staff_closed',
    entityType: 'daily_closing_report',
    entityId: reportId,
    newValue: { reportRef, netSales: summary.netSales, closeType: params.closeType },
  });

  const label = params.closeType === 'automatically_closed' ? 'AUTOMATICALLY CLOSED' : 'STAFF CLOSED';
  await notifyManagement(db, businessId, {
    category: params.closeType === 'automatically_closed' ? 'auto_shift_close' : 'daily_report',
    title: `${summary.departmentName} Daily Report (${label})`,
    message: `Report ${reportRef} for ${summary.businessDate} (${summary.branchName}) submitted by ${params.closedByName}. Net sales: ${summary.netSales}.`,
    linkUrl: '/manager?tab=reports',
  });

  await notifyDepartmentStaff(db, businessId, departmentId, {
    category: 'shift_closed',
    title: `Shift Closed (${label})`,
    message: `Department shift report ${reportRef} has been locked.`,
    linkUrl: '/staff?tab=reports',
  });

  emitBusinessEvent({
    type: 'shift_closed',
    businessId,
    branchId,
    departmentName: summary.departmentName,
    reference: reportRef,
    amount: summary.netSales,
    summary: `${summary.departmentName} shift closed (${label}) by ${params.closedByName} — Net Sales: ${summary.netSales}`,
    timestamp: new Date().toISOString(),
  });

  return { reportId, reportRef, summary };
}

export async function runAutoShiftClosingSweep(db: DbClient): Promise<number> {
  const now = nowIso();
  const { withTenantTransaction } = await import('@/lib/db/client');
  const { withPlatformReadOrWrite } = await import('@/lib/auth/pg-auth-rpc');
  const overdueShifts = (await withPlatformReadOrWrite(db, 'gnv_shift_closing_cron', (exec) =>
    exec
      .prepare(
        `SELECT s.id, s.business_id
         FROM shifts s
         JOIN businesses b ON b.id = s.business_id
         WHERE s.status = 'open' AND s.scheduled_close_at <= ? AND b.status = 'active'`
      )
      .all(now)
  )) as Array<{ id: string; business_id: string }>;

  let closedCount = 0;
  for (const s of overdueShifts) {
    try {
      await withTenantTransaction(s.business_id, async (tx) => {
        await closeShift(tx, {
          shiftId: s.id,
          closeType: 'automatically_closed',
          closedByUserId: null,
          closedByName: 'Automated Midnight Scheduler',
        });
      });
      closedCount += 1;
    } catch (err) {
      console.error(`[AutoShiftSweep] Failed closing shift ${s.id}:`, err);
    }
  }
  return closedCount;
}
