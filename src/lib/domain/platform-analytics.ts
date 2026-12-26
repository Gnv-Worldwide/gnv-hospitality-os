import ExcelJS from 'exceljs';
import { buildSqlBusinessScopeFilter } from '@/lib/auth/platform-rbac';
import type { DbClient } from '@/lib/db/client';

export async function getPlatformBusinessAnalytics(
  db: DbClient,
  options?: {
    scopedBusinessId?: string | null;
    scopedBusinessIds?: string[] | null;
    category?: string;
    fromDate?: string;
    toDate?: string;
  }
) {
  const effectiveIds =
    options?.scopedBusinessId
      ? [options.scopedBusinessId]
      : options?.scopedBusinessIds && options.scopedBusinessIds.length > 0
      ? Array.from(new Set(options.scopedBusinessIds.filter(Boolean)))
      : null;
  const fBiz = buildSqlBusinessScopeFilter('b.id', effectiveIds);
  const bizFilterSql = fBiz.clause ? `WHERE ${fBiz.clause.replace(/^\s*AND\s+/, '')}` : '';
  const bizFilterAndSql = fBiz.clause;
  const scopedArgs = fBiz.args;
  const thirtyDaysAgoIso = new Date(Date.now() - 30 * 86_400_000).toISOString();

  const [
    businessSummaryRow,
    categoryRows,
    branchSummaryRow,
    subscriptionCohortRow,
    adoptionRow,
    branchPerformanceRows,
    salesByCurrencyRows,
  ] = await Promise.all([
    db
      .prepare(
        `SELECT
           COUNT(*) AS total_businesses,
           SUM(CASE WHEN COALESCE(status, 'active') = 'active' THEN 1 ELSE 0 END) AS active_businesses,
           SUM(CASE WHEN COALESCE(verification_status, 'unverified') IN ('unverified', 'pending', 'submitted', 'under_review', 'additional_info_required') AND COALESCE(status, 'active') != 'archived' THEN 1 ELSE 0 END) AS pending_verification,
           SUM(CASE WHEN COALESCE(status, 'active') = 'suspended' THEN 1 ELSE 0 END) AS suspended_businesses,
           SUM(CASE WHEN COALESCE(status, 'active') = 'restricted' THEN 1 ELSE 0 END) AS restricted_businesses,
           SUM(CASE WHEN COALESCE(status, 'active') = 'archived' THEN 1 ELSE 0 END) AS archived_businesses,
           SUM(CASE WHEN COALESCE(status, 'active') = 'active' AND verification_status = 'verified' THEN 1 ELSE 0 END) AS activated_businesses,
           SUM(CASE WHEN created_at >= ? AND COALESCE(status, 'active') != 'archived' THEN 1 ELSE 0 END) AS new_registrations_30d
         FROM businesses b
         ${bizFilterSql}`
      )
      .get(thirtyDaysAgoIso, ...scopedArgs) as Promise<Record<string, unknown> | undefined>,

    db
      .prepare(
        `SELECT b.category,
                COUNT(*) AS total_count,
                SUM(CASE WHEN COALESCE(b.status, 'active') = 'active' THEN 1 ELSE 0 END) AS active_count,
                SUM(CASE WHEN b.verification_status = 'verified' THEN 1 ELSE 0 END) AS verified_count
         FROM businesses b
         WHERE COALESCE(b.status, 'active') != 'archived' ${bizFilterAndSql}
         GROUP BY b.category
         ORDER BY total_count DESC`
      )
      .all(...scopedArgs) as Promise<Array<Record<string, unknown>>>,

    db
      .prepare(
        `SELECT
           COUNT(*) AS total_branches,
           SUM(CASE WHEN COALESCE(br.status, 'active') = 'active' THEN 1 ELSE 0 END) AS active_branches,
           SUM(CASE WHEN COALESCE(br.status, 'active') = 'temporarily_closed' THEN 1 ELSE 0 END) AS closed_branches
         FROM branches br
         JOIN businesses b ON b.id = br.business_id
         WHERE COALESCE(b.status, 'active') != 'archived' ${bizFilterAndSql}`
      )
      .get(...scopedArgs) as Promise<Record<string, unknown> | undefined>,

    db
      .prepare(
        `SELECT
           COUNT(DISTINCT s.business_id) AS total_subscriptions,
           COUNT(DISTINCT CASE WHEN COALESCE(s.is_trial, 0) = 0 AND s.status IN ('active', 'expiring_soon', 'grace_period') THEN s.business_id END) AS paid_active,
           COUNT(DISTINCT CASE WHEN COALESCE(s.is_trial, 0) = 1 THEN s.business_id END) AS total_trials,
           COUNT(DISTINCT CASE WHEN s.trial_converted_at IS NOT NULL THEN s.business_id END) AS trial_converted,
           COUNT(DISTINCT CASE WHEN s.status = 'cancelled' THEN s.business_id END) AS churned,
           COUNT(DISTINCT CASE WHEN EXISTS (SELECT 1 FROM subscription_invoices si WHERE si.business_id = s.business_id AND si.billing_action = 'renewal' AND si.status = 'paid') THEN s.business_id END) AS renewed_businesses
         FROM subscriptions s
         JOIN businesses b ON b.id = s.business_id
         WHERE COALESCE(b.status, 'active') != 'archived' ${bizFilterAndSql}`
      )
      .get(...scopedArgs) as Promise<Record<string, unknown> | undefined>,

    db
      .prepare(
        `SELECT
           COUNT(DISTINCT CASE WHEN EXISTS (SELECT 1 FROM orders o WHERE o.business_id = b.id) THEN b.id END) AS pos_orders_adopters,
           COUNT(DISTINCT CASE WHEN EXISTS (SELECT 1 FROM rooms r WHERE r.business_id = b.id) THEN b.id END) AS hotel_rooms_adopters,
           COUNT(DISTINCT CASE WHEN EXISTS (SELECT 1 FROM reservations res WHERE res.business_id = b.id) THEN b.id END) AS bookings_adopters,
           COUNT(DISTINCT CASE WHEN EXISTS (SELECT 1 FROM products p WHERE p.business_id = b.id) THEN b.id END) AS inventory_adopters,
           COUNT(DISTINCT CASE WHEN EXISTS (SELECT 1 FROM employees e WHERE e.business_id = b.id AND e.status = 'active') THEN b.id END) AS workforce_adopters,
           COUNT(DISTINCT CASE WHEN EXISTS (SELECT 1 FROM deliveries d WHERE d.business_id = b.id) THEN b.id END) AS delivery_adopters
         FROM businesses b
         WHERE COALESCE(b.status, 'active') != 'archived' ${bizFilterAndSql}`
      )
      .get(...scopedArgs) as Promise<Record<string, unknown> | undefined>,

    db
      .prepare(
        `SELECT br.id AS branch_id, br.name AS branch_name, br.code AS branch_code, br.city, br.state,
                COALESCE(br.status, 'active') AS branch_status,
                b.id AS business_id, b.name AS business_name, b.category AS business_category, b.currency,
                (SELECT COUNT(*) FROM orders o WHERE o.branch_id = br.id) AS order_volume,
                (SELECT COUNT(*) FROM reservations res WHERE res.branch_id = br.id) AS booking_volume,
                (SELECT COUNT(*) FROM rooms rm WHERE rm.branch_id = br.id) AS rooms_count,
                (SELECT COUNT(*) FROM rooms rm WHERE rm.branch_id = br.id AND rm.status = 'occupied') AS occupied_rooms_count,
                (SELECT COUNT(*) FROM products pr WHERE pr.business_id = b.id AND (pr.branch_id IS NULL OR pr.branch_id = br.id) AND pr.is_active = 1) AS active_inventory_items,
                (SELECT COUNT(*) FROM stock_movements sm WHERE sm.branch_id = br.id) AS inventory_movements_count,
                (SELECT COUNT(*) FROM employees e WHERE e.branch_id = br.id AND e.status = 'active') AS active_staff_count,
                (SELECT COUNT(*) FROM shifts sh WHERE sh.branch_id = br.id AND sh.status = 'open') AS open_shifts_count
         FROM branches br
         JOIN businesses b ON b.id = br.business_id
         WHERE COALESCE(b.status, 'active') != 'archived' ${bizFilterAndSql}
         ORDER BY order_volume DESC, booking_volume DESC, b.created_at DESC
         LIMIT 120`
      )
      .all(...scopedArgs) as Promise<Array<Record<string, unknown>>>,

    db
      .prepare(
        `SELECT UPPER(b.currency) AS currency,
                COALESCE(SUM(CASE WHEN py.status = 'completed' AND py.payment_type != 'refund' THEN py.amount ELSE 0 END), 0) AS completed_sales_volume,
                COUNT(DISTINCT py.business_id) AS transacting_businesses
         FROM payments py
         JOIN businesses b ON b.id = py.business_id
         WHERE COALESCE(b.status, 'active') != 'archived' ${bizFilterAndSql}
         GROUP BY UPPER(b.currency)`
      )
      .all(...scopedArgs) as Promise<Array<Record<string, unknown>>>,
  ]);

  const nonArchivedTotal = Math.max(
    0,
    Number(businessSummaryRow?.total_businesses || 0) - Number(businessSummaryRow?.archived_businesses || 0)
  );
  const activatedCount = Number(businessSummaryRow?.activated_businesses || 0);
  const totalSubs = Number(subscriptionCohortRow?.total_subscriptions || 0);
  const paidActive = Number(subscriptionCohortRow?.paid_active || 0);
  const totalTrials = Number(subscriptionCohortRow?.total_trials || 0);
  const trialConverted = Number(subscriptionCohortRow?.trial_converted || 0);
  const renewedCount = Number(subscriptionCohortRow?.renewed_businesses || 0);
  const churnedCount = Number(subscriptionCohortRow?.churned || 0);

  const pctOrNull = (num: number, den: number) =>
    den > 0 ? Math.round((num / den) * 10000) / 100 : null;

  const branchMetrics = branchPerformanceRows.map((row) => {
    const roomsCount = Number(row.rooms_count || 0);
    const occupiedRooms = Number(row.occupied_rooms_count || 0);
    return {
      branchId: String(row.branch_id),
      branchName: String(row.branch_name),
      branchCode: String(row.branch_code),
      city: String(row.city || ''),
      state: String(row.state || ''),
      branchStatus: String(row.branch_status),
      businessId: String(row.business_id),
      businessName: String(row.business_name),
      businessCategory: String(row.business_category),
      orderVolume: Number(row.order_volume || 0),
      bookingVolume: Number(row.booking_volume || 0),
      roomsCount,
      occupiedRoomsCount: occupiedRooms,
      occupancyRatePct: roomsCount > 0 ? Math.round((occupiedRooms / roomsCount) * 1000) / 10 : null,
      occupancyStatus: roomsCount > 0 ? 'available' : 'no_rooms_configured',
      activeInventoryItems: Number(row.active_inventory_items || 0),
      inventoryMovementsCount: Number(row.inventory_movements_count || 0),
      activeStaffCount: Number(row.active_staff_count || 0),
      openShiftsCount: Number(row.open_shifts_count || 0),
    };
  });

  return {
    scope: effectiveIds ? 'business_self' : 'platform_aggregated',
    availabilityNote:
      'Rates with zero eligible denominators and branches without configured hotel rooms report null instead of synthetic zero percentages. Currency aggregates remain separated by currency.',
    overview: {
      totalBusinesses: Number(businessSummaryRow?.total_businesses || 0),
      activeBusinesses: Number(businessSummaryRow?.active_businesses || 0),
      pendingVerification: Number(businessSummaryRow?.pending_verification || 0),
      suspendedBusinesses: Number(businessSummaryRow?.suspended_businesses || 0),
      restrictedBusinesses: Number(businessSummaryRow?.restricted_businesses || 0),
      archivedBusinesses: Number(businessSummaryRow?.archived_businesses || 0),
      newRegistrations30d: Number(businessSummaryRow?.new_registrations_30d || 0),
      totalBranches: Number(branchSummaryRow?.total_branches || 0),
      activeBranches: Number(branchSummaryRow?.active_branches || 0),
      closedBranches: Number(branchSummaryRow?.closed_branches || 0),
      businessActivationRatePct: pctOrNull(activatedCount, nonArchivedTotal),
      subscriptionConversionRatePct: pctOrNull(paidActive, totalSubs),
      trialToPaidConversionPct: pctOrNull(trialConverted, totalTrials),
      renewalRatePct: pctOrNull(renewedCount, paidActive + renewedCount),
      subscriptionChurnRatePct: pctOrNull(churnedCount, totalSubs),
    },
    businessesByCategory: categoryRows,
    featureAdoption: {
      baseActiveBusinesses: nonArchivedTotal,
      posOrders: Number(adoptionRow?.pos_orders_adopters || 0),
      hotelRooms: Number(adoptionRow?.hotel_rooms_adopters || 0),
      bookings: Number(adoptionRow?.bookings_adopters || 0),
      inventory: Number(adoptionRow?.inventory_adopters || 0),
      workforce: Number(adoptionRow?.workforce_adopters || 0),
      delivery: Number(adoptionRow?.delivery_adopters || 0),
    },
    aggregatedCustomerVolumeByCurrency: salesByCurrencyRows,
    branchPerformance: branchMetrics,
  };
}

export async function exportPlatformAnalytics(
  db: DbClient,
  format: 'csv' | 'xlsx',
  scopedBusinessIdOrIds?: string | string[] | null
): Promise<{ body: Uint8Array | string; mimeType: string; filename: string }> {
  const scopedBusinessIds = Array.isArray(scopedBusinessIdOrIds)
    ? scopedBusinessIdOrIds
    : scopedBusinessIdOrIds
    ? [scopedBusinessIdOrIds]
    : null;
  const data = await getPlatformBusinessAnalytics(db, { scopedBusinessIds });
  const stamp = new Date().toISOString().slice(0, 10);

  if (format === 'xlsx') {
    const wb = new ExcelJS.Workbook();
    wb.creator = 'GNV Worldwide • HOSPITALITY OS';

    const sum = wb.addWorksheet('Platform Summary');
    sum.columns = [
      { header: 'Metric', key: 'metric', width: 32 },
      { header: 'Value', key: 'value', width: 24 },
    ];
    for (const [k, v] of Object.entries(data.overview)) {
      sum.addRow({ metric: k, value: v === null ? 'Unavailable' : v });
    }

    const brSheet = wb.addWorksheet('Branch Performance');
    brSheet.columns = [
      { header: 'Business', key: 'businessName', width: 26 },
      { header: 'Category', key: 'businessCategory', width: 16 },
      { header: 'Branch', key: 'branchName', width: 24 },
      { header: 'Status', key: 'branchStatus', width: 16 },
      { header: 'Orders', key: 'orderVolume', width: 12 },
      { header: 'Bookings', key: 'bookingVolume', width: 12 },
      { header: 'Rooms', key: 'roomsCount', width: 10 },
      { header: 'Occupancy %', key: 'occupancyRatePct', width: 14 },
      { header: 'Inventory Items', key: 'activeInventoryItems', width: 16 },
      { header: 'Staff', key: 'activeStaffCount', width: 10 },
    ];
    for (const br of data.branchPerformance) {
      brSheet.addRow({
        ...br,
        occupancyRatePct: br.occupancyRatePct === null ? 'N/A (No Rooms)' : br.occupancyRatePct,
      });
    }

    const buf = await wb.xlsx.writeBuffer();
    return {
      body: new Uint8Array(buf as ArrayBuffer),
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      filename: `hospitality-os-analytics-${stamp}.xlsx`,
    };
  }

  const header = 'business,category,branch,status,orders,bookings,rooms,occupancy_pct,inventory_items,active_staff';
  const rows = data.branchPerformance.map((br) =>
    [
      br.businessName,
      br.businessCategory,
      br.branchName,
      br.branchStatus,
      br.orderVolume,
      br.bookingVolume,
      br.roomsCount,
      br.occupancyRatePct === null ? 'N/A' : br.occupancyRatePct,
      br.activeInventoryItems,
      br.activeStaffCount,
    ]
      .map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`)
      .join(',')
  );
  return {
    body: [header, ...rows].join('\n'),
    mimeType: 'text/csv; charset=utf-8',
    filename: `hospitality-os-branch-analytics-${stamp}.csv`,
  };
}
