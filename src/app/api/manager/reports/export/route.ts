import { NextRequest, NextResponse } from 'next/server';
import ExcelJS from 'exceljs';
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import { withTenantTransaction } from '@/lib/db/client';
import {
  buildSqlBranchFilter,
  requireManagementSession,
  requirePermission,
  requireSession,
  resolveScopedBranchFilter,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { computeExecutiveMetrics } from '@/lib/domain/accounting';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    requirePermission(session, PERMISSIONS.REPORTS_EXECUTIVE);
    const { searchParams } = new URL(req.url);

    const format = (searchParams.get('format') || 'excel').toLowerCase();
    const reportType = (searchParams.get('type') || 'daily_closing').toLowerCase();
    const branchId = searchParams.get('branchId') || null;

    const { title, headers, rows, business } = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      const scope = await resolveScopedBranchFilter(session, branchId, 'export manager report', { tx });
      const fP = buildSqlBranchFilter('p.branch_id', scope);
      const fE = buildSqlBranchFilter('e.branch_id', scope);
      const fSm = buildSqlBranchFilter('sm.branch_id', scope);
      const fRes = buildSqlBranchFilter('res.branch_id', scope);
      const fR = buildSqlBranchFilter('r.branch_id', scope);
      const business = (await tx
        .prepare(`SELECT name, currency FROM businesses WHERE id = ?`)
        .get(session.businessId)) as { name: string; currency: string };

      let title = 'Executive Report';
      let headers: string[] = [];
      let rows: Array<Array<string | number>> = [];

      if (reportType === 'inventory') {
        title = 'Inventory Valuation & Stock Report';
        headers = ['SKU', 'Product', 'Department', 'Branch', 'Unit', 'Current Qty', 'Min Level', 'Unit Cost', 'Total Value'];
        const data = (await tx
          .prepare(
            `SELECT p.sku, p.name, d.name AS dept, b.name AS branch, p.unit, p.current_qty, p.min_stock_level, p.purchase_price
             FROM products p JOIN departments d ON d.id = p.department_id JOIN branches b ON b.id = p.branch_id
             WHERE p.business_id = ? AND p.is_active = 1 ${fP.clause}
             ORDER BY d.name, p.name`
          )
          .all(session.businessId, ...fP.args)) as Array<Record<string, unknown>>;

        rows = data.map((r) => [
          String(r.sku),
          String(r.name),
          String(r.dept),
          String(r.branch),
          String(r.unit),
          Number(r.current_qty),
          Number(r.min_stock_level),
          Number(r.purchase_price),
          Number((Number(r.current_qty) * Number(r.purchase_price)).toFixed(2)),
        ]);
      } else if (reportType === 'pnl') {
        title = 'Profit & Loss and Payment Reconciliation';
        const metrics = await computeExecutiveMetrics(tx, session.businessId, scope);
        headers = ['Metric', 'Value'];
        rows = [
          ['Total Net Collected Revenue', metrics.totalRevenue],
          ['Daily Revenue', metrics.dailySales],
          ['Weekly Revenue', metrics.weeklySales],
          ['Monthly Revenue', metrics.monthlySales],
          ['Quarterly Revenue', metrics.quarterlySales],
          ['Annual Revenue', metrics.annualSales],
          ['Accommodation Revenue', metrics.accommodationRevenue],
          ['Food & Beverage Revenue', metrics.foodAndBeverageRevenue],
          ['Delivery Fees Revenue', metrics.deliveryRevenue],
          ['Cash Sales', metrics.cashSales],
          ['POS Card Sales', metrics.cardSales],
          ['Bank Transfer Sales', metrics.transferSales],
          ['Online Gateway Sales', metrics.onlineSales],
          ['Taxes Collected (Orders)', metrics.taxesCollected],
          ['Discounts Granted', metrics.discountsTotal],
          ['Refunds & Reversals', metrics.refundsTotal],
          ['Cost of Goods Sold (COGS)', metrics.cogs],
          ['Gross Profit', metrics.grossProfit],
          ['Approved Operating Expenses', metrics.operatingExpenses],
          ['Net Profit', metrics.netProfit],
          ['Total Inventory Valuation', metrics.totalInventoryValue],
          ['Damaged Stock Loss', metrics.damagedGoodsValue],
          ['Expired Stock Loss', metrics.expiredGoodsValue],
          ['Wastage Stock Loss', metrics.wastageGoodsValue],
          ['Outstanding Receivables', metrics.outstandingPayments],
          ...metrics.paymentReconciliation.map((p) => [`Channel: ${p.method.toUpperCase()}`, p.total]),
        ];
      } else if (reportType === 'expenses') {
        title = 'Operating Expenses & Approvals Report';
        headers = ['Date', 'Branch', 'Category', 'Description', 'Method', 'Amount', 'Status', 'Recurring'];
        const data = (await tx
          .prepare(
            `SELECT e.expense_date, b.name AS branch_name, e.category, e.description, e.payment_method, e.amount, e.status, e.is_recurring
             FROM expenses e JOIN branches b ON b.id = e.branch_id
             WHERE e.business_id = ? ${fE.clause}
             ORDER BY e.expense_date DESC LIMIT 250`
          )
          .all(session.businessId, ...fE.args)) as Array<Record<string, unknown>>;
        rows = data.map((r) => [
          String(r.expense_date),
          String(r.branch_name),
          String(r.category),
          String(r.description),
          String(r.payment_method),
          Number(r.amount),
          String(r.status || 'approved'),
          Number(r.is_recurring) === 1 ? 'YES' : 'NO',
        ]);
      } else if (reportType === 'wastage') {
        title = 'Stock Loss, Wastage, Damage & Expiry Report';
        headers = ['Timestamp', 'Product', 'Movement Type', 'Qty Delta', 'Unit Cost', 'Loss Value', 'Reason'];
        const data = (await tx
          .prepare(
            `SELECT sm.created_at, p.name AS product_name, sm.movement_type, sm.quantity_delta, sm.unit_cost, sm.reason
             FROM stock_movements sm JOIN products p ON p.id = sm.product_id
             WHERE sm.business_id = ? AND sm.movement_type IN ('damaged','expired','wastage','adjusted') ${fSm.clause}
             ORDER BY sm.created_at DESC LIMIT 250`
          )
          .all(session.businessId, ...fSm.args)) as Array<Record<string, unknown>>;
        rows = data.map((r) => [
          String(r.created_at),
          String(r.product_name),
          String(r.movement_type),
          Number(r.quantity_delta),
          Number(r.unit_cost),
          Number((Math.abs(Number(r.quantity_delta)) * Number(r.unit_cost)).toFixed(2)),
          String(r.reason),
        ]);
      } else if (reportType === 'bookings') {
        title = 'Room Reservations & Accommodation Report';
        headers = ['Ref', 'Guest', 'Room', 'Check-In', 'Check-Out', 'Nights', 'Total', 'Paid', 'Balance', 'Status'];
        const data = (await tx
          .prepare(
            `SELECT res.booking_ref, res.guest_name, rm.room_number, res.check_in_date, res.check_out_date, res.nights,
                    res.total_amount, res.amount_paid, res.balance_due, res.status
             FROM reservations res JOIN rooms rm ON rm.id = res.room_id
             WHERE res.business_id = ? ${fRes.clause}
             ORDER BY res.created_at DESC LIMIT 200`
          )
          .all(session.businessId, ...fRes.args)) as Array<Record<string, unknown>>;
        rows = data.map((r) => [
          String(r.booking_ref),
          String(r.guest_name),
          String(r.room_number),
          String(r.check_in_date),
          String(r.check_out_date),
          Number(r.nights),
          Number(r.total_amount),
          Number(r.amount_paid),
          Number(r.balance_due),
          String(r.status),
        ]);
      } else {
        title = 'Daily Shift Closing Reports';
        headers = ['Report Ref', 'Date', 'Branch', 'Department', 'Close Type', 'Closed By', 'Items Sold', 'Net Sales', 'Cash', 'Card', 'Transfer', 'Digital'];
        const data = (await tx
          .prepare(
            `SELECT r.report_ref, r.business_date, b.name AS branch_name, d.name AS dept_name, r.close_type, r.closed_by_name,
                    r.items_sold_count, r.net_sales, r.cash_total, r.card_total, r.transfer_total, r.digital_total
             FROM daily_closing_reports r
             JOIN branches b ON b.id = r.branch_id
             JOIN departments d ON d.id = r.department_id
             WHERE r.business_id = ? ${fR.clause}
             ORDER BY r.closed_at DESC LIMIT 200`
          )
          .all(session.businessId, ...fR.args)) as Array<Record<string, unknown>>;
        rows = data.map((r) => [
          String(r.report_ref),
          String(r.business_date),
          String(r.branch_name),
          String(r.dept_name),
          r.close_type === 'automatically_closed' ? 'AUTOMATICALLY CLOSED' : 'STAFF CLOSED',
          String(r.closed_by_name),
          Number(r.items_sold_count),
          Number(r.net_sales),
          Number(r.cash_total),
          Number(r.card_total),
          Number(r.transfer_total),
          Number(r.digital_total),
        ]);
      }

      return { title, headers, rows, business };
    });

    if (format === 'csv') {
      const esc = (v: string | number) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      const csvLines = [headers.map(esc).join(','), ...rows.map((r) => r.map(esc).join(','))];
      return new NextResponse(csvLines.join('\n'), {
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="hospitality-os-${reportType}.csv"`,
        },
      });
    }

    if (format === 'pdf') {
      const doc = new jsPDF({ orientation: headers.length > 7 ? 'landscape' : 'portrait' });
      doc.setFontSize(15);
      doc.text(`${business?.name || 'HOSPITALITY OS'} — ${title}`, 14, 16);
      doc.setFontSize(9);
      doc.text(`Currency: ${business?.currency || 'NGN'} | Generated: ${new Date().toISOString()}`, 14, 22);

      autoTable(doc, {
        head: [headers],
        body: rows.map((r) => r.map((c) => String(c))),
        startY: 28,
        styles: { fontSize: 8 },
        headStyles: { fillColor: [15, 23, 42] },
      });

      const pdfBuffer = Buffer.from(doc.output('arraybuffer'));
      return new NextResponse(pdfBuffer, {
        headers: {
          'Content-Type': 'application/pdf',
          'Content-Disposition': `attachment; filename="hospitality-os-${reportType}.pdf"`,
        },
      });
    }

    // Excel (.xlsx)
    const wb = new ExcelJS.Workbook();
    wb.creator = 'HOSPITALITY OS';
    const ws = wb.addWorksheet(reportType.slice(0, 30));
    ws.addRow([`${business?.name || 'HOSPITALITY OS'} — ${title}`]);
    ws.addRow([`Currency: ${business?.currency || 'NGN'}`, `Generated: ${new Date().toISOString()}`]);
    ws.addRow([]);
    const headerRow = ws.addRow(headers);
    headerRow.font = { bold: true };
    for (const r of rows) {
      ws.addRow(r);
    }

    const buffer = await wb.xlsx.writeBuffer();
    return new NextResponse(Buffer.from(buffer), {
      headers: {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename="hospitality-os-${reportType}.xlsx"`,
      },
    });
  } catch (err) {
    return handleApiError(err);
  }
}
