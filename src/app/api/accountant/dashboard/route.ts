import { NextRequest, NextResponse } from 'next/server';
import { getDb, withTenantTransaction } from '@/lib/db/client';
import {
  assertSameBusinessOrAlert,
  requireAccountantSession,
  requireSession,
} from '@/lib/auth/session';
import { isCentralAccountingAuthority } from '@/lib/auth/permissions';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError, roundMoney } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireAccountantSession(rawSession);
    const centralAccess = isCentralAccountingAuthority(session);

    const { searchParams } = new URL(req.url);
    const requestedBranchId = searchParams.get('branchId')?.trim() || null;
    const requestedDepartmentId = searchParams.get('departmentId')?.trim() || null;
    const employeeUserId = searchParams.get('employeeUserId')?.trim() || null;
    const paymentStatus = searchParams.get('paymentStatus')?.trim() || null;
    const paymentMethodFilter = searchParams.get('paymentMethod')?.trim() || null;
    const gatewayFilter = searchParams.get('gateway')?.trim() || null;
    const dateFrom = searchParams.get('dateFrom')?.trim() || null;
    const dateTo = searchParams.get('dateTo')?.trim() || null;
    const q = (searchParams.get('q') || '').trim().toLowerCase();
    const listLimit = Math.max(20, Math.min(200, Number(searchParams.get('limit') || 100)));

    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);

    if (!centralAccess) {
      if (!session.branchId) {
        return NextResponse.json(
          { error: 'Assigned branch is required to access branch financial records.' },
          { status: 403 }
        );
      }
      if (requestedBranchId && requestedBranchId !== session.branchId) {
        const foreignBranch = (await db
          .prepare(`SELECT id, business_id FROM branches WHERE id = ?`)
          .get(requestedBranchId)) as { id: string; business_id: string } | undefined;
        if (foreignBranch && foreignBranch.business_id !== session.businessId) {
          await assertSameBusinessOrAlert(
            session,
            String(foreignBranch.business_id),
            'view cross-business accountant dashboard'
          );
        }
        return NextResponse.json(
          { error: 'Cross-branch financial access is prohibited for branch-scoped roles.' },
          { status: 403 }
        );
      }
    } else if (requestedBranchId) {
      const targetBranch = (await db
        .prepare(`SELECT id, business_id FROM branches WHERE id = ?`)
        .get(requestedBranchId)) as { id: string; business_id: string } | undefined;
      if (!targetBranch) {
        return NextResponse.json({ error: 'Branch not found' }, { status: 404 });
      }
      await assertSameBusinessOrAlert(
        session,
        String(targetBranch.business_id),
        'view accountant dashboard branch'
      );
    }

    const effectiveBranchId = centralAccess ? requestedBranchId : session.branchId;
    let effectiveDepartmentId = requestedDepartmentId;

    if (requestedDepartmentId) {
      const dept = (await db
        .prepare(`SELECT id, business_id, branch_id FROM departments WHERE id = ?`)
        .get(requestedDepartmentId)) as { id: string; business_id: string; branch_id: string } | undefined;
      if (!dept) {
        return NextResponse.json({ error: 'Department not found' }, { status: 404 });
      }
      await assertSameBusinessOrAlert(session, String(dept.business_id), 'view accountant dashboard department');
      if (effectiveBranchId && String(dept.branch_id) !== effectiveBranchId) {
        return NextResponse.json(
          { error: 'Cross-branch department financial access is prohibited.' },
          { status: 403 }
        );
      }
    }

    if (
      !centralAccess &&
      session.role !== 'branch_manager' &&
      session.role !== 'accountant' &&
      session.departmentId
    ) {
      if (requestedDepartmentId && requestedDepartmentId !== session.departmentId) {
        return NextResponse.json(
          { error: 'Cross-department financial access is prohibited.' },
          { status: 403 }
        );
      }
      effectiveDepartmentId = session.departmentId;
    }

    const payload = await withTenantTransaction(session.businessId, async (tx) => {
      const baseArgs = effectiveBranchId ? [session.businessId, effectiveBranchId] : [session.businessId];
      const brPayClause = effectiveBranchId ? 'AND p.branch_id = ?' : '';
      const brChgClause = effectiveBranchId ? 'AND fc.branch_id = ?' : '';

      const feedConds = ['fc.business_id = ?'];
      const feedArgs: string[] = [session.businessId];
      if (effectiveBranchId) {
        feedConds.push('fc.branch_id = ?');
        feedArgs.push(effectiveBranchId);
      }
      if (effectiveDepartmentId) {
        feedConds.push('fc.department_id = ?');
        feedArgs.push(effectiveDepartmentId);
      }
      if (employeeUserId) {
        feedConds.push('fc.employee_user_id = ?');
        feedArgs.push(employeeUserId);
      }
      if (paymentStatus) {
        feedConds.push('fc.payment_status = ?');
        feedArgs.push(paymentStatus);
      }
      if (dateFrom) {
        feedConds.push('date(fc.created_at) >= ?');
        feedArgs.push(dateFrom);
      }
      if (dateTo) {
        feedConds.push('date(fc.created_at) <= ?');
        feedArgs.push(dateTo);
      }
      if (q) {
        feedConds.push(
          `(LOWER(f.customer_name) LIKE ? OR LOWER(f.customer_phone) LIKE ? OR LOWER(fc.location_label) LIKE ? OR LOWER(fc.charge_ref) LIKE ? OR LOWER(fc.description) LIKE ? OR LOWER(f.folio_ref) LIKE ?)`
        );
        const lk = `%${q}%`;
        feedArgs.push(lk, lk, lk, lk, lk, lk);
      }

      const folioConds = ['f.business_id = ?'];
      const folioArgs: string[] = [session.businessId];
      if (effectiveBranchId) {
        folioConds.push('f.branch_id = ?');
        folioArgs.push(effectiveBranchId);
      }
      if (q) {
        folioConds.push(
          `(LOWER(f.customer_name) LIKE ? OR LOWER(f.customer_phone) LIKE ? OR LOWER(f.location_label) LIKE ? OR LOWER(f.folio_ref) LIKE ? OR LOWER(COALESCE(r.booking_ref, '')) LIKE ? OR f.id IN (SELECT folio_id FROM orders WHERE business_id = ? AND LOWER(order_ref) LIKE ?) OR f.id IN (SELECT folio_id FROM folio_charges WHERE business_id = ? AND LOWER(charge_ref) LIKE ?))`
        );
        const lk = `%${q}%`;
        folioArgs.push(lk, lk, lk, lk, lk, session.businessId, lk, session.businessId, lk);
      }

      const payConds = ['p.business_id = ?'];
      const payArgs: string[] = [session.businessId];
      if (effectiveBranchId) {
        payConds.push('p.branch_id = ?');
        payArgs.push(effectiveBranchId);
      }
      if (effectiveDepartmentId) {
        payConds.push('p.department_id = ?');
        payArgs.push(effectiveDepartmentId);
      }
      if (paymentMethodFilter) {
        payConds.push('p.payment_method = ?');
        payArgs.push(paymentMethodFilter);
      }
      if (gatewayFilter) {
        payConds.push('p.gateway_used = ?');
        payArgs.push(gatewayFilter);
      }
      if (dateFrom) {
        payConds.push('date(p.created_at) >= ?');
        payArgs.push(dateFrom);
      }
      if (dateTo) {
        payConds.push('date(p.created_at) <= ?');
        payArgs.push(dateTo);
      }

      const filterBranchCond = !centralAccess && effectiveBranchId ? 'AND id = ?' : '';
      const filterBranchArgs = !centralAccess && effectiveBranchId ? [session.businessId, effectiveBranchId] : [session.businessId];
      const filterDeptCond = !centralAccess && effectiveBranchId ? 'AND branch_id = ?' : '';
      const filterEmpCond = !centralAccess && effectiveBranchId ? 'AND e.branch_id = ?' : '';

      const [
        business,
        payKpi,
        chargeKpi,
        outRow,
        transactionsFeed,
        folios,
        payments,
        pendingTransfers,
        bankAccounts,
        closingReports,
        branches,
        departments,
        employees,
      ] = await Promise.all([
        tx
          .prepare(
            `SELECT b.*, bp.logo_url, bp.phone, bp.email, bp.tax_id, bp.receipt_footer, bp.receipt_prefix
             FROM businesses b
             LEFT JOIN business_profiles bp ON bp.business_id = b.id
             WHERE b.id = ?`
          )
          .get(session.businessId),
        tx
          .prepare(
            `SELECT
               COALESCE(SUM(CASE WHEN date(p.created_at) = date('now') AND p.payment_type IN ('payment', 'deposit') THEN p.amount ELSE 0 END), 0) AS received_today,
               COALESCE(SUM(CASE WHEN p.reservation_id IS NOT NULL AND p.payment_type IN ('payment', 'deposit') THEN p.amount ELSE 0 END), 0) AS room_revenue_received,
               COALESCE(SUM(CASE WHEN p.payment_type IN ('refund', 'reversal') THEN ABS(p.amount) ELSE 0 END), 0) AS total_refunds,
               COALESCE(SUM(CASE WHEN p.payment_method = 'cash' AND p.payment_type IN ('payment', 'deposit') THEN p.amount ELSE 0 END), 0) AS cash_received,
               COALESCE(SUM(CASE WHEN p.payment_method = 'bank_transfer' AND p.payment_type IN ('payment', 'deposit') THEN p.amount ELSE 0 END), 0) AS bank_transfers,
               COALESCE(SUM(CASE WHEN p.payment_method = 'pos_card' AND p.payment_type IN ('payment', 'deposit') THEN p.amount ELSE 0 END), 0) AS pos_card_payments,
               COALESCE(SUM(CASE WHEN p.payment_method IN ('paystack', 'online') AND p.payment_type IN ('payment', 'deposit') THEN p.amount ELSE 0 END), 0) AS online_payments
             FROM payments p
             WHERE p.business_id = ? AND p.status = 'completed' ${brPayClause}`
          )
          .get(...baseArgs) as Promise<Record<string, number>>,
        tx
          .prepare(
            `SELECT
               COALESCE(SUM(CASE WHEN d.type = 'kitchen' AND fc.payment_status != 'reversed' THEN fc.total_amount ELSE 0 END), 0) AS kitchen_charges,
               COALESCE(SUM(CASE WHEN d.type = 'bar' AND fc.payment_status != 'reversed' THEN fc.total_amount ELSE 0 END), 0) AS bar_charges,
               COALESCE(SUM(CASE WHEN d.type IN ('kitchen', 'restaurant') AND fc.payment_status != 'reversed' THEN fc.total_amount ELSE 0 END), 0) AS restaurant_charges,
               SUM(CASE WHEN fc.payment_status = 'paid' THEN 1 ELSE 0 END) AS paid_count,
               SUM(CASE WHEN fc.payment_status = 'unpaid' THEN 1 ELSE 0 END) AS unpaid_count,
               SUM(CASE WHEN fc.payment_status = 'partial' THEN 1 ELSE 0 END) AS partial_count
             FROM folio_charges fc
             JOIN departments d ON d.id = fc.department_id
             WHERE fc.business_id = ? ${brChgClause}`
          )
          .get(...baseArgs) as Promise<Record<string, number>>,
        tx
          .prepare(
            `SELECT COALESCE(SUM(balance_due), 0) AS total_outstanding
             FROM customer_folios
             WHERE business_id = ? AND status IN ('open', 'partial') ${effectiveBranchId ? 'AND branch_id = ?' : ''}`
          )
          .get(...baseArgs) as Promise<{ total_outstanding: number }>,
        tx
          .prepare(
            `SELECT fc.*, f.folio_ref, f.customer_id, f.customer_name, f.customer_phone,
                    d.type AS department_type, br.name AS branch_name,
                    o.order_ref, o.status AS order_status,
                    r.booking_ref, r.status AS reservation_status
             FROM folio_charges fc
             JOIN customer_folios f ON f.id = fc.folio_id
             JOIN departments d ON d.id = fc.department_id
             JOIN branches br ON br.id = fc.branch_id
             LEFT JOIN orders o ON fc.source_type = 'order' AND o.id = fc.source_id
             LEFT JOIN reservations r ON fc.source_type = 'reservation' AND r.id = fc.source_id
             WHERE ${feedConds.join(' AND ')}
             ORDER BY fc.created_at DESC LIMIT ?`
          )
          .all(...feedArgs, listLimit),
        tx
          .prepare(
            `SELECT f.*, br.name AS branch_name, r.booking_ref, r.status AS reservation_status
             FROM customer_folios f
             JOIN branches br ON br.id = f.branch_id
             LEFT JOIN reservations r ON r.id = f.reservation_id
             WHERE ${folioConds.join(' AND ')}
             ORDER BY CASE f.status WHEN 'open' THEN 1 WHEN 'partial' THEN 2 WHEN 'paid' THEN 3 ELSE 4 END, f.updated_at DESC
             LIMIT ?`
          )
          .all(...folioArgs, listLimit),
        tx
          .prepare(
            `SELECT p.*, f.folio_ref, f.customer_name, f.location_label, d.name AS department_name, br.name AS branch_name,
                    bba.bank_name AS dest_bank_name, bba.account_number AS dest_account_number,
                    o.order_ref, r.booking_ref,
                    COALESCE(NULLIF(p.recorded_by_name, ''), u.full_name, 'System') AS collector_name
             FROM payments p
             LEFT JOIN customer_folios f ON f.id = p.folio_id
             LEFT JOIN departments d ON d.id = p.department_id
             JOIN branches br ON br.id = p.branch_id
             LEFT JOIN business_bank_accounts bba ON bba.id = p.bank_account_id
             LEFT JOIN orders o ON o.id = p.order_id
             LEFT JOIN reservations r ON r.id = p.reservation_id
             LEFT JOIN users u ON u.id = p.recorded_by_user_id
             WHERE ${payConds.join(' AND ')}
             ORDER BY p.created_at DESC LIMIT ?`
          )
          .all(...payArgs, listLimit),
        tx
          .prepare(
            `SELECT bts.*, bba.bank_name, bba.account_name, bba.account_number, o.order_ref, r.booking_ref
             FROM bank_transfer_submissions bts
             LEFT JOIN business_bank_accounts bba ON bba.id = bts.bank_account_id
             LEFT JOIN orders o ON o.id = bts.order_id
             LEFT JOIN reservations r ON r.id = bts.reservation_id
             WHERE bts.business_id = ? ${effectiveBranchId ? 'AND bts.branch_id = ?' : ''}
             ORDER BY CASE bts.status WHEN 'awaiting_verification' THEN 0 ELSE 1 END, bts.created_at DESC LIMIT 60`
          )
          .all(...baseArgs),
        tx
          .prepare(
            `SELECT id, branch_id, bank_name, account_name, account_number, purpose, is_default
             FROM business_bank_accounts
             WHERE business_id = ? AND is_active = 1 ${effectiveBranchId ? 'AND (branch_id IS NULL OR branch_id = ?)' : ''}`
          )
          .all(...baseArgs),
        tx
          .prepare(
            `SELECT r.*, d.name AS department_name, b.name AS branch_name
             FROM daily_closing_reports r
             JOIN departments d ON d.id = r.department_id
             JOIN branches b ON b.id = r.branch_id
             WHERE r.business_id = ? ${effectiveBranchId ? 'AND r.branch_id = ?' : ''}
             ORDER BY r.closed_at DESC LIMIT 40`
          )
          .all(...baseArgs),
        tx
          .prepare(
            `SELECT id, name, city
             FROM branches
             WHERE business_id = ? AND is_active = 1 ${filterBranchCond}`
          )
          .all(...filterBranchArgs),
        tx
          .prepare(
            `SELECT id, name, type, branch_id
             FROM departments
             WHERE business_id = ? AND is_active = 1 ${filterDeptCond}`
          )
          .all(...filterBranchArgs),
        tx
          .prepare(
            `SELECT u.id, u.full_name, e.role, e.branch_id
             FROM employees e
             JOIN users u ON u.id = e.user_id
             WHERE e.business_id = ? ${filterEmpCond}`
          )
          .all(...filterBranchArgs),
      ]);

      return {
        business,
        session,
        kpis: {
          totalReceivedToday: roundMoney(payKpi.received_today || 0),
          roomRevenueReceived: roundMoney(payKpi.room_revenue_received || 0),
          kitchenCharges: roundMoney(chargeKpi.kitchen_charges || 0),
          barCharges: roundMoney(chargeKpi.bar_charges || 0),
          restaurantCharges: roundMoney(chargeKpi.restaurant_charges || 0),
          totalOutstandingBills: roundMoney(outRow.total_outstanding || 0),
          totalPaidTransactions: Number(chargeKpi.paid_count || 0),
          totalUnpaidTransactions: Number(chargeKpi.unpaid_count || 0),
          totalPartialPayments: Number(chargeKpi.partial_count || 0),
          totalRefunds: roundMoney(payKpi.total_refunds || 0),
          totalCashReceived: roundMoney(payKpi.cash_received || 0),
          totalBankTransfers: roundMoney(payKpi.bank_transfers || 0),
          totalPosCardPayments: roundMoney(payKpi.pos_card_payments || 0),
          totalOnlinePayments: roundMoney(payKpi.online_payments || 0),
        },
        transactionsFeed,
        folios,
        payments,
        pendingTransfers,
        bankAccounts,
        closingReports,
        filters: { branches, departments, employees },
      };
    });

    return NextResponse.json(payload);
  } catch (err) {
    return handleApiError(err);
  }
}
