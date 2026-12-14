import { NextRequest, NextResponse } from 'next/server';
import ExcelJS from 'exceljs';
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import { getDb } from '@/lib/db/client';
import { requireManagementSession, requireSession } from '@/lib/auth/session';
import { computeExecutiveMetrics } from '@/lib/domain/accounting';
import { handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    const { searchParams } = new URL(req.url);

    const format = (searchParams.get('format') || 'excel').toLowerCase();
    const reportType = (searchParams.get('type') || 'daily_closing').toLowerCase();
    const branchId = searchParams.get('branchId') || null;

    const db = await getDb();
    const business = (await db
      .prepare(`SELECT name, currency FROM businesses WHERE id = ?`)
      .get(session.businessId)) as { name: string; currency: string };

    let title = 'Executive Report';
    let headers: string[] = [];
    let rows: Array<Array<string | number>> = [];

    if (reportType === 'inventory') {
      title = 'Inventory Valuation & Stock Report';
      headers = ['SKU', 'Product', 'Department', 'Branch', 'Unit', 'Current Qty', 'Min Level', 'Unit Cost', 'Total Value'];
      const data = (await db
        .prepare(
          `SELECT p.sku, p.name, d.name AS dept, b.name AS branch, p.unit, p.current_qty, p.min_stock_level, p.purchase_price
           FROM products p JOIN departments d ON d.id = p.department_id JOIN branches b ON b.id = p.branch_id
           WHERE p.business_id = ? AND p.is_active = 1 ${branchId ? 'AND p.branch_id = ?' : ''}
           ORDER BY d.name, p.name`
        )
        .all(...(branchId ? [session.businessId, branchId] : [session.businessId]))) as Array<Record<string, unknown>>;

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
      const metrics = await computeExecutiveMetrics(db, session.businessId, branchId);
      headers = ['Metric', 'Value'];
      rows = [
        ['Total Revenue', metrics.totalRevenue],
        ['Accommodation Revenue', metrics.accommodationRevenue],
        ['Food & Beverage Revenue', metrics.foodAndBeverageRevenue],
        ['Cost of Goods Sold (COGS)', metrics.cogs],
        ['Gross Profit', metrics.grossProfit],
        ['Operating Expenses', metrics.operatingExpenses],
        ['Net Profit', metrics.netProfit],
        ['Total Inventory Valuation', metrics.totalInventoryValue],
        ['Outstanding Receivables', metrics.outstandingPayments],
        ...metrics.paymentReconciliation.map((p) => [`Channel: ${p.method.toUpperCase()}`, p.total]),
      ];
    } else if (reportType === 'bookings') {
      title = 'Room Reservations & Accommodation Report';
      headers = ['Ref', 'Guest', 'Room', 'Check-In', 'Check-Out', 'Nights', 'Total', 'Paid', 'Balance', 'Status'];
      const data = (await db
        .prepare(
          `SELECT res.booking_ref, res.guest_name, rm.room_number, res.check_in_date, res.check_out_date, res.nights,
                  res.total_amount, res.amount_paid, res.balance_due, res.status
           FROM reservations res JOIN rooms rm ON rm.id = res.room_id
           WHERE res.business_id = ? ${branchId ? 'AND res.branch_id = ?' : ''}
           ORDER BY res.created_at DESC LIMIT 200`
        )
        .all(...(branchId ? [session.businessId, branchId] : [session.businessId]))) as Array<Record<string, unknown>>;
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
      const data = (await db
        .prepare(
          `SELECT r.report_ref, r.business_date, b.name AS branch_name, d.name AS dept_name, r.close_type, r.closed_by_name,
                  r.items_sold_count, r.net_sales, r.cash_total, r.card_total, r.transfer_total, r.digital_total
           FROM daily_closing_reports r
           JOIN branches b ON b.id = r.branch_id
           JOIN departments d ON d.id = r.department_id
           WHERE r.business_id = ? ${branchId ? 'AND r.branch_id = ?' : ''}
           ORDER BY r.closed_at DESC LIMIT 200`
        )
        .all(...(branchId ? [session.businessId, branchId] : [session.businessId]))) as Array<Record<string, unknown>>;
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
