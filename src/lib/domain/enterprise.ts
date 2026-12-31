import type { DbClient } from '@/lib/db/client';
import { newId, nowIso, withTenantTransaction } from '@/lib/db/client';
import { DomainError, generateRef, roundMoney } from '@/lib/utils/format';
import { recordAuditLog } from './audit';
import { enrichAndSortEmployeeShifts } from './hr-shifts';

// ============================================================
// PHASE 3: PROCUREMENT (PURCHASE REQUESTS, SUPPLIER INVOICES, GRN & PAYMENTS)
// ============================================================
export async function listProcurementOverview(
  db: DbClient,
  businessId: string,
  allowedBranchIds?: string[] | null
) {
  if (Array.isArray(allowedBranchIds) && allowedBranchIds.length === 0) {
    return {
      requests: [],
      invoices: [],
      supplierBalances: [],
      reorderAlerts: [],
      expiryAlerts: [],
    };
  }

  const branchClause = (col: string) => {
    if (!Array.isArray(allowedBranchIds)) return { clause: '', args: [] as string[] };
    return {
      clause: ` AND ${col} IN (${allowedBranchIds.map(() => '?').join(', ')})`,
      args: allowedBranchIds,
    };
  };

  const fPr = branchClause('pr.branch_id');
  const fSi = branchClause('si.branch_id');
  const fProd = branchClause('branch_id');

  const supplierSql = Array.isArray(allowedBranchIds)
    ? `SELECT s.id, s.name, s.phone,
              COALESCE(SUM(si.total_amount), 0) AS total_billed,
              COALESCE(SUM(si.amount_paid), 0) AS total_paid,
              COALESCE(SUM(si.balance_due), 0) AS balance_due
       FROM suppliers s
       JOIN supplier_invoices si ON si.supplier_id = s.id AND si.business_id = s.business_id ${fSi.clause}
       WHERE s.business_id = ?
       GROUP BY s.id, s.name, s.phone
       ORDER BY balance_due DESC, s.name ASC`
    : `SELECT s.id, s.name, s.phone,
              COALESCE(SUM(si.total_amount), 0) AS total_billed,
              COALESCE(SUM(si.amount_paid), 0) AS total_paid,
              COALESCE(SUM(si.balance_due), 0) AS balance_due
       FROM suppliers s
       LEFT JOIN supplier_invoices si ON si.supplier_id = s.id AND si.business_id = s.business_id
       WHERE s.business_id = ?
       GROUP BY s.id, s.name, s.phone
       ORDER BY balance_due DESC, s.name ASC`;

  const supplierArgs = Array.isArray(allowedBranchIds)
    ? [...fSi.args, businessId]
    : [businessId];

  const [requests, invoices, supplierBalances, reorderAlerts, expiryAlerts] = await Promise.all([
    db
      .prepare(
        `SELECT pr.*, b.name AS branch_name, d.name AS department_name, u.full_name AS requested_by_name
         FROM purchase_requests pr
         JOIN branches b ON b.id = pr.branch_id
         LEFT JOIN departments d ON d.id = pr.department_id
         LEFT JOIN users u ON u.id = pr.requested_by_user_id
         WHERE pr.business_id = ? ${fPr.clause}
         ORDER BY pr.created_at DESC LIMIT 80`
      )
      .all(businessId, ...fPr.args),
    db
      .prepare(
        `SELECT si.*, s.name AS supplier_name, b.name AS branch_name
         FROM supplier_invoices si
         JOIN suppliers s ON s.id = si.supplier_id
         JOIN branches b ON b.id = si.branch_id
         WHERE si.business_id = ? ${fSi.clause}
         ORDER BY si.created_at DESC LIMIT 100`
      )
      .all(businessId, ...fSi.args),
    db.prepare(supplierSql).all(...supplierArgs),
    db
      .prepare(
        `SELECT id, branch_id, name, sku, unit, current_qty, min_stock_level, reorder_level, location_label
         FROM products
         WHERE business_id = ? ${fProd.clause} AND is_active = 1 AND (current_qty <= min_stock_level OR current_qty <= reorder_level)
         ORDER BY current_qty ASC LIMIT 60`
      )
      .all(businessId, ...fProd.args),
    db
      .prepare(
        `SELECT id, branch_id, name, sku, batch_number, expiry_date, current_qty, unit
         FROM products
         WHERE business_id = ? ${fProd.clause} AND is_active = 1 AND expiry_date != ''
           AND expiry_date <= ?
         ORDER BY expiry_date ASC LIMIT 60`
      )
      .all(businessId, ...fProd.args, new Date(Date.now() + 30 * 86400_000).toISOString().slice(0, 10)),
  ]);

  return { requests, invoices, supplierBalances, reorderAlerts, expiryAlerts };
}

export async function createPurchaseRequest(
  db: DbClient,
  params: {
    businessId: string;
    branchId: string;
    departmentId?: string | null;
    requestedByUserId: string;
    actorName: string;
    title: string;
    items: Array<{ name: string; quantity: number; estimatedUnitCost: number }>;
    notes?: string;
  }
) {
  if (!params.title.trim()) throw new DomainError('Purchase request title is required.', 400);
  if (params.departmentId) {
    const dept = (await db
      .prepare(`SELECT id, branch_id FROM departments WHERE id = ? AND business_id = ? LIMIT 1`)
      .get(params.departmentId, params.businessId)) as { id: string; branch_id: string } | undefined;
    if (!dept) {
      throw new DomainError('Selected department was not found for this business.', 404);
    }
    if (String(dept.branch_id) !== params.branchId) {
      throw new DomainError('Selected department does not belong to the requested branch.', 400, 'BRANCH_MISMATCH');
    }
  }
  const est = roundMoney(
    (params.items || []).reduce((a, b) => a + Math.max(0, Number(b.quantity || 0)) * Math.max(0, Number(b.estimatedUnitCost || 0)), 0)
  );
  const id = newId('preq');
  const ref = generateRef('PREQ');
  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO purchase_requests (
         id, request_ref, business_id, branch_id, department_id, requested_by_user_id,
         title, items_json, estimated_total, status, notes, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`
    )
    .run(
      id,
      ref,
      params.businessId,
      params.branchId,
      params.departmentId || null,
      params.requestedByUserId,
      params.title.trim(),
      JSON.stringify(params.items || []),
      est,
      params.notes || '',
      now,
      now
    );

  await recordAuditLog(db, {
    businessId: params.businessId,
    branchId: params.branchId,
    departmentId: params.departmentId || null,
    actorUserId: params.requestedByUserId,
    actorName: params.actorName,
    action: 'purchase_request_created',
    entityType: 'purchase_request',
    entityId: id,
    newValue: { ref, title: params.title, estimatedTotal: est },
  });
  return { id, requestRef: ref, estimatedTotal: est };
}

export async function reviewPurchaseRequest(
  db: DbClient,
  params: {
    id: string;
    businessId: string;
    status: 'approved' | 'rejected';
    reason?: string;
    actorUserId: string;
    actorName: string;
  }
) {
  const existing = (await db
    .prepare(`SELECT id, branch_id, status FROM purchase_requests WHERE id = ? AND business_id = ?`)
    .get(params.id, params.businessId)) as { id: string; branch_id: string; status: string } | undefined;
  if (!existing) throw new DomainError('Purchase request not found.', 404);
  const now = nowIso();
  await db
    .prepare(
      `UPDATE purchase_requests SET status = ?, approved_by_user_id = ?, rejection_reason = ?, updated_at = ?
       WHERE id = ? AND business_id = ?`
    )
    .run(params.status, params.actorUserId, (params.reason || '').trim(), now, params.id, params.businessId);
  await recordAuditLog(db, {
    businessId: params.businessId,
    branchId: existing.branch_id,
    actorUserId: params.actorUserId,
    actorName: params.actorName,
    action: `purchase_request_${params.status}`,
    entityType: 'purchase_request',
    entityId: params.id,
    newValue: { status: params.status, reason: params.reason || '' },
  });
  return { ok: true, id: params.id, status: params.status };
}

export async function createSupplierInvoice(
  db: DbClient,
  params: {
    businessId: string;
    branchId: string;
    supplierId: string;
    purchaseOrderId?: string | null;
    grnNumber?: string;
    subtotal: number;
    taxAmount?: number;
    dueDate?: string;
    receiptUrl?: string;
    notes?: string;
    actorUserId: string;
    actorName: string;
  }
) {
  if (params.subtotal <= 0) throw new DomainError('Invoice subtotal must be positive.', 400);
  const sup = await db
    .prepare(`SELECT id FROM suppliers WHERE id = ? AND business_id = ?`)
    .get(params.supplierId, params.businessId);
  if (!sup) throw new DomainError('Supplier not found for this business.', 404);

  if (params.purchaseOrderId) {
    const po = (await db
      .prepare(`SELECT id, branch_id, supplier_id FROM purchase_orders WHERE id = ? AND business_id = ? LIMIT 1`)
      .get(params.purchaseOrderId, params.businessId)) as
      | { id: string; branch_id: string; supplier_id: string | null }
      | undefined;
    if (!po) {
      throw new DomainError('Referenced purchase order not found for this business.', 404);
    }
    if (String(po.branch_id) !== params.branchId) {
      throw new DomainError('Referenced purchase order belongs to another branch.', 400, 'BRANCH_MISMATCH');
    }
    if (po.supplier_id && String(po.supplier_id) !== params.supplierId) {
      throw new DomainError('Supplier does not match the referenced purchase order.', 400);
    }
  }

  const tax = roundMoney(Math.max(0, params.taxAmount || 0));
  const total = roundMoney(params.subtotal + tax);
  const id = newId('sinv');
  const ref = generateRef('SINV');
  const grn = params.grnNumber?.trim() || generateRef('GRN');
  const now = nowIso();

  await db
    .prepare(
      `INSERT INTO supplier_invoices (
         id, invoice_ref, business_id, branch_id, supplier_id, purchase_order_id, grn_number,
         subtotal, tax_amount, total_amount, amount_paid, balance_due, status, due_date,
         receipt_url, notes, created_by_user_id, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'unpaid', ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      ref,
      params.businessId,
      params.branchId,
      params.supplierId,
      params.purchaseOrderId || null,
      grn,
      roundMoney(params.subtotal),
      tax,
      total,
      total,
      params.dueDate || '',
      params.receiptUrl || '',
      params.notes || '',
      params.actorUserId,
      now,
      now
    );

  await recordAuditLog(db, {
    businessId: params.businessId,
    branchId: params.branchId,
    actorUserId: params.actorUserId,
    actorName: params.actorName,
    action: 'supplier_invoice_created',
    entityType: 'supplier_invoice',
    entityId: id,
    newValue: { ref, grn, total },
  });
  return { id, invoiceRef: ref, grnNumber: grn, totalAmount: total };
}

export async function recordSupplierPayment(
  db: DbClient,
  params: {
    businessId: string;
    supplierInvoiceId: string;
    amount: number;
    paymentMethod?: string;
    referenceNote?: string;
    idempotencyKey?: string;
    actorUserId: string;
    actorName: string;
  }
) {
  const amt = roundMoney(params.amount);
  if (amt <= 0) throw new DomainError('Payment amount must be greater than zero.', 400);

  if (params.idempotencyKey) {
    const dup = await db
      .prepare(`SELECT id FROM supplier_payments WHERE dedupe_key = ? AND business_id = ?`)
      .get(params.idempotencyKey, params.businessId);
    if (dup) return { deduplicated: true };
  }

  const inv = (await db
    .prepare(`SELECT * FROM supplier_invoices WHERE id = ? AND business_id = ?`)
    .get(params.supplierInvoiceId, params.businessId)) as
    | { id: string; invoice_ref: string; branch_id: string; supplier_id: string; amount_paid: number; total_amount: number; balance_due: number }
    | undefined;
  if (!inv) throw new DomainError('Supplier invoice not found.', 404);
  if (Number(inv.balance_due) <= 0) {
    throw new DomainError('Supplier invoice is already fully paid.', 409);
  }
  if (amt > Number(inv.balance_due) + 0.01) {
    throw new DomainError(`Amount exceeds remaining balance (${inv.balance_due}).`, 400);
  }

  const newPaid = roundMoney(Number(inv.amount_paid) + amt);
  const newBalance = Math.max(0, roundMoney(Number(inv.total_amount) - newPaid));
  const nextStatus = newBalance <= 0.01 ? 'paid' : 'partial';
  const now = nowIso();
  const payRef = generateRef('SPAY');

  await withTenantTransaction(params.businessId, async (tx) => {
    await tx
      .prepare(
        `INSERT INTO supplier_payments (
           id, payment_ref, business_id, supplier_id, supplier_invoice_id, amount, payment_method,
           reference_note, paid_by_user_id, dedupe_key, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        newId('spay'),
        payRef,
        params.businessId,
        inv.supplier_id,
        inv.id,
        amt,
        params.paymentMethod || 'bank_transfer',
        params.referenceNote || '',
        params.actorUserId,
        params.idempotencyKey || `${inv.id}:${newPaid}`,
        now
      );

    await tx
      .prepare(
        `UPDATE supplier_invoices SET amount_paid = ?, balance_due = ?, status = ?, updated_at = ?
         WHERE id = ? AND business_id = ?`
      )
      .run(newPaid, newBalance, nextStatus, now, inv.id, params.businessId);
  });

  await recordAuditLog(db, {
    businessId: params.businessId,
    branchId: inv.branch_id,
    actorUserId: params.actorUserId,
    actorName: params.actorName,
    action: 'supplier_payment_recorded',
    entityType: 'supplier_invoice',
    entityId: inv.id,
    newValue: { payRef, amount: amt, newBalance, status: nextStatus },
  });

  return { paymentRef: payRef, amountPaid: newPaid, balanceDue: newBalance, status: nextStatus };
}

// ============================================================
// PHASE 4: HR, ATTENDANCE, SHIFTS, LEAVE, DISCIPLINARY & CONFIGURABLE PAYROLL
// ============================================================
export async function listHrWorkspace(db: DbClient, businessId: string) {
  const [employees, attendance, rawSchedules, leaveRequests, disciplinaryRecords, payrollRuns, departments] =
    await Promise.all([
      db
        .prepare(
          `SELECT e.id, e.user_id, e.employee_code, e.role, e.job_title, e.emergency_contact, e.employment_type,
                  e.base_salary, e.pay_frequency, e.tax_rate_pct, e.default_allowance, e.default_deduction,
                  e.status, e.branch_id, e.department_id, u.full_name, u.email, u.phone,
                  b.name AS branch_name, b.timezone AS branch_timezone, d.name AS department_name
           FROM employees e
           JOIN users u ON u.id = e.user_id
           JOIN branches b ON b.id = e.branch_id
           LEFT JOIN departments d ON d.id = e.department_id
           WHERE e.business_id = ?
           ORDER BY u.full_name ASC`
        )
        .all(businessId),
      db
        .prepare(
          `SELECT a.*, u.full_name, e.employee_code, e.role, b.name AS branch_name
           FROM employee_attendance a
           JOIN employees e ON e.id = a.employee_id
           JOIN users u ON u.id = a.user_id
           JOIN branches b ON b.id = a.branch_id
           WHERE a.business_id = ?
           ORDER BY a.attendance_date DESC, a.clock_in_at DESC LIMIT 100`
        )
        .all(businessId),
      db
        .prepare(
          `SELECT s.*, u.full_name, e.user_id AS employee_user_id, e.role AS employee_role, e.employee_code,
                  b.name AS branch_name, b.timezone AS branch_timezone, d.name AS department_name
           FROM employee_shift_schedules s
           JOIN employees e ON e.id = s.employee_id
           JOIN users u ON u.id = e.user_id
           JOIN branches b ON b.id = s.branch_id
           LEFT JOIN departments d ON d.id = s.department_id
           WHERE s.business_id = ?
           ORDER BY s.shift_date DESC, s.start_time ASC LIMIT 160`
        )
        .all(businessId),
      db
        .prepare(
          `SELECT lr.*, u.full_name, e.employee_code, e.role, e.branch_id
           FROM employee_leave_requests lr
           JOIN employees e ON e.id = lr.employee_id
           JOIN users u ON u.id = lr.user_id
           WHERE lr.business_id = ?
           ORDER BY lr.created_at DESC LIMIT 80`
        )
        .all(businessId),
      db
        .prepare(
          `SELECT dr.*, u.full_name AS employee_name, e.employee_code, e.branch_id, rec.full_name AS recorded_by_name
           FROM employee_disciplinary_records dr
           JOIN employees e ON e.id = dr.employee_id
           JOIN users u ON u.id = e.user_id
           LEFT JOIN users rec ON rec.id = dr.recorded_by_user_id
           WHERE dr.business_id = ?
           ORDER BY dr.created_at DESC LIMIT 60`
        )
        .all(businessId),
      db
        .prepare(`SELECT * FROM payroll_runs WHERE business_id = ? ORDER BY created_at DESC LIMIT 30`)
        .all(businessId),
      db
        .prepare(
          `SELECT id, branch_id, name, type FROM departments WHERE business_id = ? AND is_active = 1 ORDER BY name ASC`
        )
        .all(businessId),
    ]);

  const schedules = enrichAndSortEmployeeShifts(rawSchedules as Array<Record<string, unknown>>);
  return { employees, attendance, schedules, leaveRequests, disciplinaryRecords, payrollRuns, departments };
}

export async function runConfigurablePayroll(
  db: DbClient,
  params: {
    businessId: string;
    branchId?: string | null;
    periodLabel: string;
    periodStart: string;
    periodEnd: string;
    jurisdictionLabel?: string;
    currency?: string;
    actorUserId: string;
    actorName: string;
  }
) {
  if (!params.periodLabel.trim() || !params.periodStart || !params.periodEnd) {
    throw new DomainError('Payroll period label, start date and end date are required.', 400);
  }
  const emps = (await db
    .prepare(
      `SELECT id, base_salary, tax_rate_pct, default_allowance, default_deduction
       FROM employees
       WHERE business_id = ? AND status = 'active' ${params.branchId ? 'AND branch_id = ?' : ''}`
    )
    .all(...(params.branchId ? [params.businessId, params.branchId] : [params.businessId]))) as Array<{
    id: string;
    base_salary: number;
    tax_rate_pct: number;
    default_allowance: number;
    default_deduction: number;
  }>;

  let totalGross = 0;
  let totalTax = 0;
  let totalDeductions = 0;
  let totalNet = 0;
  const runId = newId('prun');
  const payrollRef = generateRef('PAYROLL');
  const now = nowIso();

  await withTenantTransaction(params.businessId, async (tx) => {
    await tx
      .prepare(
        `INSERT INTO payroll_runs (
           id, payroll_ref, business_id, branch_id, period_label, period_start, period_end,
           jurisdiction_label, currency, status, total_gross, total_tax, total_deductions, total_net,
           created_by_user_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', 0, 0, 0, 0, ?, ?, ?)`
      )
      .run(
        runId,
        payrollRef,
        params.businessId,
        params.branchId || null,
        params.periodLabel.trim(),
        params.periodStart,
        params.periodEnd,
        params.jurisdictionLabel?.trim() || 'Configurable Local PAYE / Standard',
        params.currency || 'NGN',
        params.actorUserId,
        now,
        now
      );

    for (const e of emps) {
      const base = roundMoney(Math.max(0, Number(e.base_salary || 0)));
      const allow = roundMoney(Math.max(0, Number(e.default_allowance || 0)));
      const ded = roundMoney(Math.max(0, Number(e.default_deduction || 0)));
      const gross = roundMoney(base + allow);
      const taxRate = Math.max(0, Math.min(60, Number(e.tax_rate_pct || 0)));
      const tax = roundMoney(gross * (taxRate / 100));
      const net = Math.max(0, roundMoney(gross - tax - ded));

      totalGross = roundMoney(totalGross + gross);
      totalTax = roundMoney(totalTax + tax);
      totalDeductions = roundMoney(totalDeductions + ded);
      totalNet = roundMoney(totalNet + net);

      await tx
        .prepare(
          `INSERT INTO payroll_items (id, payroll_run_id, business_id, employee_id, base_pay, allowances, deductions, tax_withheld, net_pay)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(newId('pitem'), runId, params.businessId, e.id, base, allow, ded, tax, net);
    }

    await tx
      .prepare(
        `UPDATE payroll_runs SET total_gross = ?, total_tax = ?, total_deductions = ?, total_net = ? WHERE id = ?`
      )
      .run(totalGross, totalTax, totalDeductions, totalNet, runId);
  });

  await recordAuditLog(db, {
    businessId: params.businessId,
    branchId: params.branchId || null,
    actorUserId: params.actorUserId,
    actorName: params.actorName,
    action: 'payroll_run_prepared',
    entityType: 'payroll_run',
    entityId: runId,
    newValue: { payrollRef, totalGross, totalTax, totalNet, employeeCount: emps.length },
  });

  return { id: runId, payrollRef, totalGross, totalTax, totalDeductions, totalNet, employeeCount: emps.length };
}

// ============================================================
// PHASE 5: HOTEL HOUSEKEEPING, MAINTENANCE & SEASONAL PRICING
// ============================================================
export async function listHotelOps(db: DbClient, businessId: string) {
  const [tasks, maintenance, seasonalRates, rooms] = await Promise.all([
    db
      .prepare(
        `SELECT ht.*, r.room_number, r.housekeeping_status, r.status AS room_status, b.name AS branch_name,
                u.full_name AS assigned_name
         FROM housekeeping_tasks ht
         JOIN rooms r ON r.id = ht.room_id
         JOIN branches b ON b.id = ht.branch_id
         LEFT JOIN users u ON u.id = ht.assigned_to_user_id
         WHERE ht.business_id = ?
         ORDER BY ht.created_at DESC LIMIT 80`
      )
      .all(businessId),
    db
      .prepare(
        `SELECT mr.*, r.room_number, b.name AS branch_name, u.full_name AS reported_by_name
         FROM maintenance_requests mr
         LEFT JOIN rooms r ON r.id = mr.room_id
         JOIN branches b ON b.id = mr.branch_id
         LEFT JOIN users u ON u.id = mr.reported_by_user_id
         WHERE mr.business_id = ?
         ORDER BY mr.created_at DESC LIMIT 80`
      )
      .all(businessId),
    db
      .prepare(
        `SELECT sr.*, rc.name AS category_name, b.name AS branch_name
         FROM room_seasonal_rates sr
         LEFT JOIN room_categories rc ON rc.id = sr.category_id
         JOIN branches b ON b.id = sr.branch_id
         WHERE sr.business_id = ?
         ORDER BY sr.start_date ASC`
      )
      .all(businessId),
    db
      .prepare(
        `SELECT r.id, r.room_number, r.status, r.housekeeping_status, r.branch_id, b.name AS branch_name
         FROM rooms r JOIN branches b ON b.id = r.branch_id
         WHERE r.business_id = ? AND r.is_active = 1
         ORDER BY r.room_number ASC`
      )
      .all(businessId),
  ]);

  return { tasks, maintenance, seasonalRates, rooms };
}
