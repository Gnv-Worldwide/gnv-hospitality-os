import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId, nowIso } from '@/lib/db/client';
import { requireManagementSession, requirePermission, requireSession } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { recordAuditLog } from '@/lib/domain/audit';
import { listHrWorkspace, runConfigurablePayroll } from '@/lib/domain/enterprise';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError, roundMoney } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    requirePermission(session, PERMISSIONS.STAFF_MANAGE);
    const db = await getDb();
    const hr = await listHrWorkspace(db, session.businessId);
    return NextResponse.json(hr);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    const body = await req.json();
    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);
    const kind = String(body.kind || '');

    if (kind === 'payroll_run') {
      requirePermission(session, PERMISSIONS.PAYROLL_MANAGE);
      const res = await runConfigurablePayroll(db, {
        businessId: session.businessId,
        branchId: body.branchId ? String(body.branchId) : null,
        periodLabel: String(body.periodLabel || ''),
        periodStart: String(body.periodStart || ''),
        periodEnd: String(body.periodEnd || ''),
        jurisdictionLabel: body.jurisdictionLabel ? String(body.jurisdictionLabel) : undefined,
        currency: body.currency ? String(body.currency) : 'NGN',
        actorUserId: session.userId,
        actorName: session.fullName,
      });
      return NextResponse.json({ ok: true, ...res }, { status: 201 });
    }

    requirePermission(session, PERMISSIONS.STAFF_MANAGE);
    const now = nowIso();

    if (kind === 'shift_schedule') {
      const empId = String(body.employeeId || '');
      const emp = (await db
        .prepare(`SELECT id, branch_id, department_id FROM employees WHERE id = ? AND business_id = ?`)
        .get(empId, session.businessId)) as { id: string; branch_id: string; department_id: string | null } | undefined;
      if (!emp) return NextResponse.json({ error: 'Employee not found' }, { status: 404 });

      const id = newId('sched');
      await db
        .prepare(
          `INSERT INTO employee_shift_schedules (
             id, business_id, branch_id, department_id, employee_id, shift_date, start_time, end_time, notes, created_by_user_id, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          session.businessId,
          emp.branch_id,
          body.departmentId || emp.department_id || null,
          emp.id,
          String(body.shiftDate || now.slice(0, 10)),
          String(body.startTime || '08:00'),
          String(body.endTime || '17:00'),
          String(body.notes || ''),
          session.userId,
          now
        );
      return NextResponse.json({ ok: true, id }, { status: 201 });
    }

    if (kind === 'disciplinary') {
      const empId = String(body.employeeId || '');
      const summary = String(body.summary || '').trim();
      if (!empId || !summary) return NextResponse.json({ error: 'Employee and summary required' }, { status: 400 });
      const emp = await db
        .prepare(`SELECT id, branch_id FROM employees WHERE id = ? AND business_id = ?`)
        .get(empId, session.businessId);
      if (!emp) return NextResponse.json({ error: 'Employee not found' }, { status: 404 });

      const id = newId('disc');
      await db
        .prepare(
          `INSERT INTO employee_disciplinary_records (
             id, business_id, employee_id, severity, summary, action_taken, recorded_by_user_id, is_confidential, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`
        )
        .run(id, session.businessId, empId, String(body.severity || 'verbal'), summary, String(body.actionTaken || ''), session.userId, now);

      await recordAuditLog(db, {
        businessId: session.businessId,
        actorUserId: session.userId,
        actorName: session.fullName,
        action: 'disciplinary_record_logged',
        entityType: 'employee',
        entityId: empId,
        newValue: { severity: body.severity || 'verbal' },
      });
      return NextResponse.json({ ok: true, id }, { status: 201 });
    }

    return NextResponse.json({ error: 'Unknown HR action' }, { status: 400 });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    const body = await req.json();
    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);
    const kind = String(body.kind || '');
    const now = nowIso();

    if (kind === 'employee_hr_profile') {
      requirePermission(session, PERMISSIONS.STAFF_MANAGE);
      const empId = String(body.employeeId || '');
      const emp = await db
        .prepare(`SELECT id FROM employees WHERE id = ? AND business_id = ?`)
        .get(empId, session.businessId);
      if (!emp) return NextResponse.json({ error: 'Employee not found' }, { status: 404 });

      await db
        .prepare(
          `UPDATE employees
           SET job_title = COALESCE(?, job_title),
               emergency_contact = COALESCE(?, emergency_contact),
               employment_type = COALESCE(?, employment_type),
               base_salary = COALESCE(?, base_salary),
               pay_frequency = COALESCE(?, pay_frequency),
               tax_rate_pct = COALESCE(?, tax_rate_pct),
               default_allowance = COALESCE(?, default_allowance),
               default_deduction = COALESCE(?, default_deduction)
           WHERE id = ? AND business_id = ?`
        )
        .run(
          body.jobTitle ?? null,
          body.emergencyContact ?? null,
          body.employmentType ?? null,
          body.baseSalary !== undefined ? roundMoney(Math.max(0, Number(body.baseSalary))) : null,
          body.payFrequency ?? null,
          body.taxRatePct !== undefined ? Math.max(0, Math.min(60, Number(body.taxRatePct))) : null,
          body.defaultAllowance !== undefined ? roundMoney(Math.max(0, Number(body.defaultAllowance))) : null,
          body.defaultDeduction !== undefined ? roundMoney(Math.max(0, Number(body.defaultDeduction))) : null,
          empId,
          session.businessId
        );
      return NextResponse.json({ ok: true });
    }

    if (kind === 'review_leave') {
      requirePermission(session, PERMISSIONS.STAFF_MANAGE);
      const decision = String(body.status || '') as 'approved' | 'rejected';
      if (!['approved', 'rejected'].includes(decision)) {
        return NextResponse.json({ error: 'Invalid leave decision' }, { status: 400 });
      }
      await db
        .prepare(
          `UPDATE employee_leave_requests
           SET status = ?, reviewed_by_user_id = ?, review_notes = ?, updated_at = ?
           WHERE id = ? AND business_id = ?`
        )
        .run(decision, session.userId, String(body.reviewNotes || ''), now, String(body.id || ''), session.businessId);
      return NextResponse.json({ ok: true, status: decision });
    }

    if (kind === 'approve_payroll') {
      requirePermission(session, PERMISSIONS.PAYROLL_MANAGE);
      const nextStatus = String(body.status || 'approved') as 'approved' | 'paid';
      await db
        .prepare(
          `UPDATE payroll_runs SET status = ?, approved_by_user_id = ?, updated_at = ?
           WHERE id = ? AND business_id = ?`
        )
        .run(nextStatus, session.userId, now, String(body.id || ''), session.businessId);
      return NextResponse.json({ ok: true, status: nextStatus });
    }

    return NextResponse.json({ error: 'Unknown HR patch kind' }, { status: 400 });
  } catch (err) {
    return handleApiError(err);
  }
}
