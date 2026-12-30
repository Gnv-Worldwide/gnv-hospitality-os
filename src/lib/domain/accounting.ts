import type { DbClient } from '@/lib/db/client';
import { roundMoney } from '@/lib/utils/format';

export interface FinancialDashboardMetrics {
  totalRevenue: number;
  dailySales: number;
  weeklySales: number;
  monthlySales: number;
  quarterlySales: number;
  annualSales: number;
  accommodationRevenue: number;
  foodAndBeverageRevenue: number;
  deliveryRevenue: number;
  refundsTotal: number;
  discountsTotal: number;
  taxesCollected: number;
  cashSales: number;
  cardSales: number;
  transferSales: number;
  onlineSales: number;
  cogs: number;
  operatingExpenses: number;
  grossProfit: number;
  netProfit: number;
  hasRecordedExpenses: boolean;
  totalInventoryValue: number;
  outstandingPayments: number;
  damagedGoodsValue: number;
  expiredGoodsValue: number;
  wastageGoodsValue: number;
  returnedGoodsValue: number;
  roomOccupancy: {
    totalRooms: number;
    occupiedRooms: number;
    reservedRooms: number;
    availableRooms: number;
    maintenanceRooms: number;
    occupancyRatePct: number;
  };
  salesByDepartment: Array<{ departmentId: string; departmentName: string; departmentType: string; total: number }>;
  salesByBranch: Array<{ branchId: string; branchName: string; total: number }>;
  branchBreakdown: Array<{
    branchId: string;
    branchName: string;
    city: string;
    revenue: number;
    expenses: number;
    inventoryValue: number;
    roomsCount: number;
    openAlertsCount: number;
  }>;
  salesByEmployee: Array<{
    userId: string;
    fullName: string;
    role: string;
    departmentName: string;
    branchName: string;
    total: number;
    txCount: number;
    ordersProcessed: number;
    refundsCount: number;
    refundsTotal: number;
    discrepanciesCount: number;
    discrepanciesValue: number;
  }>;
  monthlyComparison: { currentMonth: number; previousMonth: number };
  paymentReconciliation: Array<{ method: string; total: number }>;
}

export type AccountingBranchScope =
  | string
  | { allBranches: boolean; branchIds: string[] }
  | null
  | undefined;

function buildBranchClause(
  columnExpr: string,
  scope: AccountingBranchScope
): { clause: string; args: string[] } {
  if (!scope) {
    return { clause: '', args: [] };
  }
  const branchIds = typeof scope === 'string' ? [scope] : scope.allBranches ? null : scope.branchIds;
  if (branchIds === null) {
    return { clause: '', args: [] };
  }
  if (branchIds.length === 0) {
    return { clause: ' AND 1 = 0', args: [] };
  }
  if (branchIds.length === 1) {
    return { clause: ` AND ${columnExpr} = ?`, args: [branchIds[0]] };
  }
  return {
    clause: ` AND ${columnExpr} IN (${branchIds.map(() => '?').join(', ')})`,
    args: branchIds,
  };
}

async function fetchBranchBreakdown(
  db: DbClient,
  businessId: string,
  plainFilter: { clause: string; args: unknown[] },
  bFilter: { clause: string; args: unknown[] }
) {
  const baseArgs = [businessId, ...plainFilter.args];
  const [branchRows, revRows, expRows, invRows, roomRows, alertRows] = await Promise.all([
    db
      .prepare(
        `SELECT b.id AS "branchId", b.name AS "branchName", b.city AS city
         FROM branches b
         WHERE b.business_id = ? AND COALESCE(b.status, 'active') != 'archived' ${bFilter.clause}
         ORDER BY b.is_primary DESC, b.name ASC`
      )
      .all(businessId, ...bFilter.args) as Promise<Array<{ branchId: string; branchName: string; city: string }>>,
    db
      .prepare(
        `SELECT branch_id, COALESCE(SUM(CASE WHEN payment_type IN ('payment', 'deposit') THEN amount ELSE -ABS(amount) END), 0) AS val
         FROM payments WHERE business_id = ? AND status = 'completed' ${plainFilter.clause} GROUP BY branch_id`
      )
      .all(...baseArgs) as Promise<Array<{ branch_id: string; val: number }>>,
    db
      .prepare(
        `SELECT branch_id, COALESCE(SUM(amount), 0) AS val
         FROM expenses WHERE business_id = ? ${plainFilter.clause} GROUP BY branch_id`
      )
      .all(...baseArgs) as Promise<Array<{ branch_id: string; val: number }>>,
    db
      .prepare(
        `SELECT branch_id, COALESCE(SUM(current_qty * purchase_price), 0) AS val
         FROM products WHERE business_id = ? AND is_active = 1 ${plainFilter.clause} GROUP BY branch_id`
      )
      .all(...baseArgs) as Promise<Array<{ branch_id: string; val: number }>>,
    db
      .prepare(
        `SELECT branch_id, COUNT(*) AS val
         FROM rooms WHERE business_id = ? AND is_active = 1 ${plainFilter.clause} GROUP BY branch_id`
      )
      .all(...baseArgs) as Promise<Array<{ branch_id: string; val: number }>>,
    db
      .prepare(
        `SELECT branch_id, COUNT(*) AS val
         FROM loss_prevention_alerts WHERE business_id = ? AND investigation_status IN ('open', 'investigating') ${plainFilter.clause} GROUP BY branch_id`
      )
      .all(...baseArgs) as Promise<Array<{ branch_id: string; val: number }>>,
  ]);

  const toMap = (rows: Array<{ branch_id: string; val: number }>) =>
    new Map(rows.map((r) => [String(r.branch_id), Number(r.val || 0)]));
  const revMap = toMap(revRows);
  const expMap = toMap(expRows);
  const invMap = toMap(invRows);
  const roomMap = toMap(roomRows);
  const alertMap = toMap(alertRows);

  return branchRows.map((b) => ({
    branchId: b.branchId,
    branchName: b.branchName,
    city: b.city,
    revenue: revMap.get(b.branchId) || 0,
    expenses: expMap.get(b.branchId) || 0,
    inventoryValue: invMap.get(b.branchId) || 0,
    roomsCount: roomMap.get(b.branchId) || 0,
    openAlertsCount: alertMap.get(b.branchId) || 0,
  }));
}

async function fetchEmployeeSalesBreakdown(
  db: DbClient,
  businessId: string,
  plainFilter: { clause: string; args: unknown[] },
  eFilter: { clause: string; args: unknown[] }
) {
  const baseArgs = [businessId, ...plainFilter.args];
  const [empRows, payRows, orderRows, deptOrderRows, lpaRows] = await Promise.all([
    db
      .prepare(
        `SELECT u.id AS "userId", u.full_name AS "fullName", e.role AS role,
                COALESCE(d.name, 'Management') AS "departmentName",
                br.name AS "branchName"
         FROM employees e
         JOIN users u ON u.id = e.user_id
         JOIN branches br ON br.id = e.branch_id
         LEFT JOIN departments d ON d.id = e.department_id
         WHERE e.business_id = ? ${eFilter.clause}`
      )
      .all(businessId, ...eFilter.args) as Promise<
      Array<{ userId: string; fullName: string; role: string; departmentName: string; branchName: string }>
    >,
    db
      .prepare(
        `SELECT recorded_by_user_id AS uid,
                COALESCE(SUM(CASE WHEN payment_type IN ('payment', 'deposit') AND status = 'completed' THEN amount ELSE 0 END), 0) AS total,
                SUM(CASE WHEN payment_type IN ('payment', 'deposit') AND status = 'completed' THEN 1 ELSE 0 END) AS tx_count,
                SUM(CASE WHEN payment_type IN ('refund', 'reversal') THEN 1 ELSE 0 END) AS refunds_count,
                COALESCE(SUM(CASE WHEN payment_type IN ('refund', 'reversal') THEN ABS(amount) ELSE 0 END), 0) AS refunds_total
         FROM payments
         WHERE business_id = ? AND recorded_by_user_id IS NOT NULL ${plainFilter.clause}
         GROUP BY recorded_by_user_id`
      )
      .all(...baseArgs) as Promise<
      Array<{ uid: string; total: number; tx_count: number; refunds_count: number; refunds_total: number }>
    >,
    db
      .prepare(
        `SELECT created_by_user_id AS uid, COUNT(*) AS cnt
         FROM orders WHERE business_id = ? AND created_by_user_id IS NOT NULL ${plainFilter.clause}
         GROUP BY created_by_user_id`
      )
      .all(...baseArgs) as Promise<Array<{ uid: string; cnt: number }>>,
    db
      .prepare(
        `SELECT handled_by_user_id AS uid, COUNT(*) AS cnt
         FROM department_orders WHERE business_id = ? AND handled_by_user_id IS NOT NULL ${plainFilter.clause}
         GROUP BY handled_by_user_id`
      )
      .all(...baseArgs) as Promise<Array<{ uid: string; cnt: number }>>,
    db
      .prepare(
        `SELECT employee_user_id AS uid, COUNT(*) AS cnt, COALESCE(SUM(ABS(difference)), 0) AS val
         FROM loss_prevention_alerts WHERE business_id = ? AND employee_user_id IS NOT NULL ${plainFilter.clause}
         GROUP BY employee_user_id`
      )
      .all(...baseArgs) as Promise<Array<{ uid: string; cnt: number; val: number }>>,
  ]);

  const payMap = new Map(payRows.map((r) => [String(r.uid), r]));
  const ordMap = new Map(orderRows.map((r) => [String(r.uid), Number(r.cnt || 0)]));
  const dqMap = new Map(deptOrderRows.map((r) => [String(r.uid), Number(r.cnt || 0)]));
  const lpaMap = new Map(lpaRows.map((r) => [String(r.uid), r]));

  return empRows
    .map((emp) => {
      const p = payMap.get(emp.userId);
      const l = lpaMap.get(emp.userId);
      return {
        userId: emp.userId,
        fullName: emp.fullName,
        role: emp.role,
        departmentName: emp.departmentName,
        branchName: emp.branchName,
        total: Number(p?.total || 0),
        txCount: Number(p?.tx_count || 0),
        ordersProcessed: (ordMap.get(emp.userId) || 0) + (dqMap.get(emp.userId) || 0),
        refundsCount: Number(p?.refunds_count || 0),
        refundsTotal: Number(p?.refunds_total || 0),
        discrepanciesCount: Number(l?.cnt || 0),
        discrepanciesValue: Number(l?.val || 0),
      };
    })
    .sort((a, b) => b.total - a.total || b.ordersProcessed - a.ordersProcessed);
}

export async function computeExecutiveMetrics(
  db: DbClient,
  businessId: string,
  branchScope?: AccountingBranchScope
): Promise<FinancialDashboardMetrics> {
  const plainFilter = buildBranchClause('branch_id', branchScope);
  const oFilter = buildBranchClause('o.branch_id', branchScope);
  const dFilter = buildBranchClause('d.branch_id', branchScope);
  const bFilter = buildBranchClause('b.id', branchScope);
  const eFilter = buildBranchClause('e.branch_id', branchScope);
  const baseArgs = [businessId, ...plainFilter.args];
  const now = new Date();
  const quarterMonth = Math.floor(now.getUTCMonth() / 3) * 3;
  const quarterStartIso = new Date(Date.UTC(now.getUTCFullYear(), quarterMonth, 1)).toISOString();
  const todayStartIso = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
  const weekStartIso = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const monthStartIso = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  const prevMonthStartIso = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString();
  const yearStartIso = new Date(Date.UTC(now.getUTCFullYear(), 0, 1)).toISOString();

  // Run all independent executive aggregations concurrently across the connection pool
  const [
    revRow,
    quarterRow,
    taxDiscRow,
    delivRevRow,
    cogsRow,
    expRow,
    invRow,
    outOrders,
    outRes,
    stockLossRow,
    roomStats,
    salesByDepartment,
    salesByBranch,
    branchBreakdownRaw,
    salesByEmployee,
    paymentReconciliation,
  ] = await Promise.all([
    db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN payment_type IN ('payment', 'deposit') THEN amount ELSE -ABS(amount) END), 0) AS total_rev,
           COALESCE(SUM(CASE WHEN payment_type IN ('refund', 'reversal') THEN ABS(amount) ELSE 0 END), 0) AS refunds_total,
           COALESCE(SUM(CASE WHEN payment_type IN ('payment', 'deposit') AND payment_method = 'cash' THEN amount ELSE 0 END), 0) AS cash_sales,
           COALESCE(SUM(CASE WHEN payment_type IN ('payment', 'deposit') AND payment_method = 'pos_card' THEN amount ELSE 0 END), 0) AS card_sales,
           COALESCE(SUM(CASE WHEN payment_type IN ('payment', 'deposit') AND payment_method IN ('bank_transfer', 'virtual_account') THEN amount ELSE 0 END), 0) AS transfer_sales,
           COALESCE(SUM(CASE WHEN payment_type IN ('payment', 'deposit') AND payment_method IN ('paystack', 'online') THEN amount ELSE 0 END), 0) AS online_sales,
            COALESCE(SUM(CASE WHEN created_at >= ? THEN (CASE WHEN payment_type IN ('payment', 'deposit') THEN amount ELSE -ABS(amount) END) ELSE 0 END), 0) AS daily_rev,
            COALESCE(SUM(CASE WHEN created_at >= ? THEN (CASE WHEN payment_type IN ('payment', 'deposit') THEN amount ELSE -ABS(amount) END) ELSE 0 END), 0) AS weekly_rev,
            COALESCE(SUM(CASE WHEN created_at >= ? THEN (CASE WHEN payment_type IN ('payment', 'deposit') THEN amount ELSE -ABS(amount) END) ELSE 0 END), 0) AS monthly_rev,
            COALESCE(SUM(CASE WHEN created_at >= ? AND created_at < ? THEN (CASE WHEN payment_type IN ('payment', 'deposit') THEN amount ELSE -ABS(amount) END) ELSE 0 END), 0) AS prev_month_rev,
            COALESCE(SUM(CASE WHEN created_at >= ? THEN (CASE WHEN payment_type IN ('payment', 'deposit') THEN amount ELSE -ABS(amount) END) ELSE 0 END), 0) AS annual_rev,
            COALESCE(SUM(CASE WHEN reservation_id IS NOT NULL AND payment_type IN ('payment', 'deposit') THEN amount ELSE 0 END), 0) AS accom_rev,
            COALESCE(SUM(CASE WHEN order_id IS NOT NULL AND payment_type IN ('payment', 'deposit') THEN amount ELSE 0 END), 0) AS order_rev
          FROM payments
          WHERE business_id = ? AND status = 'completed' ${plainFilter.clause}`
      )
      .get(
        todayStartIso,
        weekStartIso,
        monthStartIso,
        prevMonthStartIso,
        monthStartIso,
        yearStartIso,
        ...baseArgs
      ) as Promise<Record<string, number>>,
    db
      .prepare(
        `SELECT COALESCE(SUM(CASE WHEN payment_type IN ('payment', 'deposit') THEN amount ELSE -ABS(amount) END), 0) AS quarter_rev
         FROM payments
         WHERE business_id = ? AND status = 'completed' AND created_at >= ? ${plainFilter.clause}`
      )
      .get(businessId, quarterStartIso, ...plainFilter.args) as Promise<{ quarter_rev: number }>,
    db
      .prepare(
        `SELECT COALESCE(SUM(tax_amount), 0) AS tax_total, COALESCE(SUM(discount_amount), 0) AS disc_total
         FROM orders WHERE business_id = ? AND status NOT IN ('cancelled', 'rejected') ${plainFilter.clause}`
      )
      .get(...baseArgs) as Promise<{ tax_total: number; disc_total: number }>,
    db
      .prepare(
        `SELECT COALESCE(SUM(delivery_fee), 0) AS deliv_rev
         FROM deliveries WHERE business_id = ? AND status NOT IN ('cancelled', 'failed') ${plainFilter.clause}`
      )
      .get(...baseArgs) as Promise<{ deliv_rev: number }>,
    db
      .prepare(
        `SELECT COALESCE(SUM(oi.line_cost), 0) AS total_cogs
         FROM order_items oi
         JOIN orders o ON o.id = oi.order_id
         WHERE o.business_id = ? AND o.status != 'cancelled' ${oFilter.clause}`
      )
      .get(businessId, ...oFilter.args) as Promise<{ total_cogs: number }>,
    db
      .prepare(
        `SELECT COALESCE(SUM(amount), 0) AS total_exp, COUNT(*) AS exp_count
         FROM expenses WHERE business_id = ? AND COALESCE(status, 'approved') = 'approved' ${plainFilter.clause}`
      )
      .get(...baseArgs) as Promise<{ total_exp: number; exp_count: number }>,
    db
      .prepare(
        `SELECT COALESCE(SUM(current_qty * purchase_price), 0) AS inv_val
         FROM products WHERE business_id = ? AND is_active = 1 ${plainFilter.clause}`
      )
      .get(...baseArgs) as Promise<{ inv_val: number }>,
    db
      .prepare(
        `SELECT COALESCE(SUM(CASE WHEN total_amount > amount_paid THEN total_amount - amount_paid ELSE 0 END), 0) AS out_orders
         FROM orders WHERE business_id = ? AND status != 'cancelled' ${plainFilter.clause}`
      )
      .get(...baseArgs) as Promise<{ out_orders: number }>,
    db
      .prepare(
        `SELECT COALESCE(SUM(balance_due), 0) AS out_res
         FROM reservations WHERE business_id = ? AND status != 'cancelled' ${plainFilter.clause}`
      )
      .get(...baseArgs) as Promise<{ out_res: number }>,
    db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN movement_type = 'damaged' THEN ABS(quantity_delta) * unit_cost ELSE 0 END), 0) AS damaged_val,
           COALESCE(SUM(CASE WHEN movement_type = 'expired' THEN ABS(quantity_delta) * unit_cost ELSE 0 END), 0) AS expired_val,
           COALESCE(SUM(CASE WHEN movement_type = 'wastage' THEN ABS(quantity_delta) * unit_cost ELSE 0 END), 0) AS wastage_val,
           COALESCE(SUM(CASE WHEN movement_type = 'returned' THEN ABS(quantity_delta) * unit_cost ELSE 0 END), 0) AS returned_val
         FROM stock_movements WHERE business_id = ? ${plainFilter.clause}`
      )
      .get(...baseArgs) as Promise<{ damaged_val: number; expired_val: number; wastage_val: number; returned_val: number }>,
    db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN status = 'occupied' THEN 1 ELSE 0 END) AS occupied,
           SUM(CASE WHEN status = 'reserved' THEN 1 ELSE 0 END) AS reserved,
           SUM(CASE WHEN status = 'available' THEN 1 ELSE 0 END) AS available,
           SUM(CASE WHEN status = 'maintenance' THEN 1 ELSE 0 END) AS maintenance
         FROM rooms WHERE business_id = ? AND is_active = 1 ${plainFilter.clause}`
      )
      .get(...baseArgs) as Promise<Record<string, number>>,
    db
      .prepare(
        `SELECT d.id AS "departmentId", d.name AS "departmentName", d.type AS "departmentType",
                COALESCE(SUM(CASE WHEN p.payment_type IN ('payment', 'deposit') THEN p.amount ELSE -ABS(p.amount) END), 0) AS total
         FROM departments d
         LEFT JOIN payments p ON p.department_id = d.id AND p.status = 'completed'
         WHERE d.business_id = ? AND d.is_active = 1 ${dFilter.clause}
         GROUP BY d.id, d.name, d.type
         ORDER BY total DESC`
      )
      .all(businessId, ...dFilter.args) as Promise<Array<{ departmentId: string; departmentName: string; departmentType: string; total: number }>>,
    db
      .prepare(
        `SELECT b.id AS "branchId", b.name AS "branchName",
                COALESCE(SUM(CASE WHEN p.payment_type IN ('payment', 'deposit') THEN p.amount ELSE -ABS(p.amount) END), 0) AS total
         FROM branches b
         LEFT JOIN payments p ON p.branch_id = b.id AND p.status = 'completed'
         WHERE b.business_id = ? AND COALESCE(b.status, 'active') != 'archived' ${bFilter.clause}
         GROUP BY b.id, b.name
         ORDER BY total DESC`
      )
      .all(businessId, ...bFilter.args) as Promise<Array<{ branchId: string; branchName: string; total: number }>>,
    fetchBranchBreakdown(db, businessId, plainFilter, bFilter),
    fetchEmployeeSalesBreakdown(db, businessId, plainFilter, eFilter),
    db
      .prepare(
        `SELECT payment_method AS method,
                COALESCE(SUM(CASE WHEN payment_type IN ('payment', 'deposit') THEN amount ELSE -ABS(amount) END), 0) AS total
         FROM payments WHERE business_id = ? AND status = 'completed' ${plainFilter.clause}
         GROUP BY payment_method`
      )
      .all(...baseArgs) as Promise<Array<{ method: string; total: number }>>,
  ]);

  const totalRooms = Number(roomStats?.total || 0);
  const occupiedRooms = Number(roomStats?.occupied || 0);
  const occupancyRatePct = totalRooms > 0 ? roundMoney((occupiedRooms / totalRooms) * 100) : 0;

  const totalRevenue = roundMoney(revRow.total_rev || 0);
  const cogs = roundMoney(cogsRow.total_cogs || 0);
  const operatingExpenses = roundMoney(expRow.total_exp || 0);
  const grossProfit = roundMoney(totalRevenue - cogs);
  const netProfit = roundMoney(grossProfit - operatingExpenses);

  return {
    totalRevenue,
    dailySales: roundMoney(revRow.daily_rev || 0),
    weeklySales: roundMoney(revRow.weekly_rev || 0),
    monthlySales: roundMoney(revRow.monthly_rev || 0),
    quarterlySales: roundMoney(quarterRow.quarter_rev || 0),
    annualSales: roundMoney(revRow.annual_rev || 0),
    accommodationRevenue: roundMoney(revRow.accom_rev || 0),
    foodAndBeverageRevenue: roundMoney(revRow.order_rev || 0),
    deliveryRevenue: roundMoney(delivRevRow.deliv_rev || 0),
    refundsTotal: roundMoney(revRow.refunds_total || 0),
    discountsTotal: roundMoney(taxDiscRow.disc_total || 0),
    taxesCollected: roundMoney(taxDiscRow.tax_total || 0),
    cashSales: roundMoney(revRow.cash_sales || 0),
    cardSales: roundMoney(revRow.card_sales || 0),
    transferSales: roundMoney(revRow.transfer_sales || 0),
    onlineSales: roundMoney(revRow.online_sales || 0),
    cogs,
    operatingExpenses,
    grossProfit,
    netProfit,
    hasRecordedExpenses: (expRow.exp_count || 0) > 0,
    totalInventoryValue: roundMoney(invRow.inv_val || 0),
    outstandingPayments: roundMoney((outOrders.out_orders || 0) + (outRes.out_res || 0)),
    damagedGoodsValue: roundMoney(stockLossRow.damaged_val || 0),
    expiredGoodsValue: roundMoney(stockLossRow.expired_val || 0),
    wastageGoodsValue: roundMoney(stockLossRow.wastage_val || 0),
    returnedGoodsValue: roundMoney(stockLossRow.returned_val || 0),
    roomOccupancy: {
      totalRooms,
      occupiedRooms,
      reservedRooms: Number(roomStats?.reserved || 0),
      availableRooms: Number(roomStats?.available || 0),
      maintenanceRooms: Number(roomStats?.maintenance || 0),
      occupancyRatePct,
    },
    salesByDepartment: salesByDepartment.map((d) => ({ ...d, total: roundMoney(d.total) })),
    salesByBranch: salesByBranch.map((b) => ({ ...b, total: roundMoney(b.total) })),
    branchBreakdown: branchBreakdownRaw.map((b) => ({
      ...b,
      revenue: roundMoney(b.revenue),
      expenses: roundMoney(b.expenses),
      inventoryValue: roundMoney(b.inventoryValue),
    })),
    salesByEmployee: salesByEmployee.map((e) => ({
      ...e,
      total: roundMoney(e.total),
      refundsTotal: roundMoney(e.refundsTotal),
      discrepanciesValue: roundMoney(e.discrepanciesValue),
    })),
    monthlyComparison: {
      currentMonth: roundMoney(revRow.monthly_rev || 0),
      previousMonth: roundMoney(revRow.prev_month_rev || 0),
    },
    paymentReconciliation: paymentReconciliation.map((p) => ({ ...p, total: roundMoney(p.total) })),
  };
}
