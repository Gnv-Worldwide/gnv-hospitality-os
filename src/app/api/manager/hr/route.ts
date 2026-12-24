import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId, nowIso } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  AuthError,
  getAuthorizedBranchIds,
  getTrustedEmployeeAuthority,
  requireManagementSession,
  requirePermission,
  requireSession,
} from '@/lib/auth/session';
import { getStaffRoleRank, isValidStaffRole, PERMISSIONS } from '@/lib/auth/permissions';
import { recordAuditLog } from '@/lib/domain/audit';
import { assertBranchOperational } from '@/lib/domain/branches';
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
    const scope = getAuthorizedBranchIds(session);
    if (scope !== 'ALL') {
      const filterRow = (row: Record<string, unknown>) => Boolean(row.branch_id && scope.has(String(row.branch_id)));
      return NextResponse.json({
        ...hr,
        employees: (hr.employees as Array<Record<string, unknown>>).filter((r) => filterRow(r)),
        attendance: (hr.attendance as Array<Record<string, unknown>>).filter((r) => filterRow(r)),
        leaveRequests: (hr.leaveRequests as Array<Record<string, unknown>>).filter((r) => filterRow(r)),
        disciplinaryRecords: (hr.disciplinaryRecords as Array<Record<string, unknown>>).filter((r) => filterRow(r)),
        schedules: (hr.schedules as Array<Record<string, unknown>>).filter((r) => filterRow(r)),
        payrollRuns: (hr.payrollRuns as Array<Record<string, unknown>>).filter((r) => filterRow(r)),
      });
    }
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
      const targetBranchId = body.branchId ? String(body.branchId) : null;
      if (targetBranchId) {
        await assertBranchAccessOrAlert(session, targetBranchId, 'run branch payroll', { tx: db });
      } else if (getAuthorizedBranchIds(session) !== 'ALL') {
        return NextResponse.json(
          { error: 'Branch managers must specify their authorized branchId when running payroll.' },
          { status: 403 }
        );
      }
      const res = await runConfigurablePayroll(db, {
        businessId: session.businessId,
        branchId: targetBranchId,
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
      await assertBranchAccessOrAlert(session, emp.branch_id, 'schedule employee shift', { tx: db });
      await assertBranchOperational(db, session.businessId, emp.branch_id, 'shift scheduling');

      let departmentId: string | null = emp.department_id || null;
      if (body.departmentId !== undefined && body.departmentId !== null && String(body.departmentId).trim() !== '') {
        const requestedDeptId = String(body.departmentId).trim();
        const dept = (await db
          .prepare(`SELECT id, branch_id FROM departments WHERE id = ? AND business_id = ? LIMIT 1`)
          .get(requestedDeptId, session.businessId)) as { id: string; branch_id: string } | undefined;
        if (!dept) {
          return NextResponse.json({ error: 'Department not found for this business' }, { status: 404 });
        }
        if (String(dept.branch_id) !== emp.branch_id) {
          return NextResponse.json(
            { error: 'Selected department does not belong to the employee branch' },
            { status: 400 }
          );
        }
        departmentId = dept.id;
      }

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
          departmentId,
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
      const emp = (await db
        .prepare(`SELECT id, branch_id FROM employees WHERE id = ? AND business_id = ?`)
        .get(empId, session.businessId)) as { id: string; branch_id: string } | undefined;
      if (!emp) return NextResponse.json({ error: 'Employee not found' }, { status: 404 });
      await assertBranchAccessOrAlert(session, emp.branch_id, 'record employee disciplinary action', { tx: db });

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
      const emp = (await db
        .prepare(
          `SELECT e.id, e.branch_id, e.role, u.portal_type
           FROM employees e
           JOIN users u ON u.id = e.user_id
           WHERE e.id = ? AND e.business_id = ?`
        )
        .get(empId, session.businessId)) as
        | { id: string; branch_id: string; role: string; portal_type: string }
        | undefined;
      if (!emp) return NextResponse.json({ error: 'Employee not found' }, { status: 404 });
      await assertBranchAccessOrAlert(session, emp.branch_id, 'update employee HR profile', { tx: db });

      const caller = await getTrustedEmployeeAuthority(db, session.userId, session.businessId);
      if (!caller.isCeo) {
        if (emp.role === 'ceo' || emp.portal_type === 'ceo') {
          throw new AuthError('Only the business CEO can edit CEO HR profile records.', 403, 'FORBIDDEN_ROLE_ESCALATION');
        }
        if (isValidStaffRole(emp.role) && getStaffRoleRank(emp.role) >= getStaffRoleRank(caller.role)) {
          throw new AuthError(
            'You cannot edit the HR profile of an employee with equal or higher authority.',
            403,
            'FORBIDDEN_ROLE_ESCALATION'
          );
        }
      }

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
      await recordAuditLog(db, {
        businessId: session.businessId,
        branchId: emp.branch_id,
        actorUserId: session.userId,
        actorName: session.fullName,
        action: 'employee_hr_profile_updated',
        entityType: 'employee',
        entityId: empId,
        newValue: {
          jobTitle: body.jobTitle,
          employmentType: body.employmentType,
          baseSalary: body.baseSalary,
        },
      });
      return NextResponse.json({ ok: true });
    }

    if (kind === 'review_leave') {
      requirePermission(session, PERMISSIONS.STAFF_MANAGE);
      const decision = String(body.status || '') as 'approved' | 'rejected';
      if (!['approved', 'rejected'].includes(decision)) {
        return NextResponse.json({ error: 'Invalid leave decision' }, { status: 400 });
      }
      const leaveRow = (await db
        .prepare(
          `SELECT lr.id, e.branch_id
           FROM employee_leave_requests lr
           JOIN employees e ON e.id = lr.employee_id
           WHERE lr.id = ? AND lr.business_id = ?`
        )
        .get(String(body.id || ''), session.businessId)) as { id: string; branch_id: string } | undefined;
      if (!leaveRow) return NextResponse.json({ error: 'Leave request not found' }, { status: 404 });
      await assertBranchAccessOrAlert(session, leaveRow.branch_id, 'review employee leave request', { tx: db });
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
      const payrollRow = (await db
        .prepare(`SELECT id, branch_id FROM payroll_runs WHERE id = ? AND business_id = ?`)
        .get(String(body.id || ''), session.businessId)) as { id: string; branch_id: string | null } | undefined;
      if (!payrollRow) return NextResponse.json({ error: 'Payroll run not found' }, { status: 404 });
      if (payrollRow.branch_id) {
        await assertBranchAccessOrAlert(session, payrollRow.branch_id, 'approve branch payroll', { tx: db });
      } else if (getAuthorizedBranchIds(session) !== 'ALL') {
        return NextResponse.json(
          { error: 'Company-wide payroll approval requires company-wide management authority.' },
          { status: 403 }
        );
      }
      const nextStatus = String(body.status || 'approved');
      if (nextStatus !== 'approved' && nextStatus !== 'paid') {
        return NextResponse.json(
          { error: 'Invalid payroll status. Allowed values are approved or paid.' },
          { status: 400 }
        );
      }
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
