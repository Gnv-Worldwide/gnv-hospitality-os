import { NextRequest, NextResponse } from 'next/server';
import { newId, nowIso, withTenantTransaction } from '@/lib/db/client';
import { assertBranchAccessOrAlert, assertNotCeoOperationalWrite, requireSession, requireTenantStaffSession } from '@/lib/auth/session';
import { assertBranchOperational } from '@/lib/domain/branches';
import {
  DEFAULT_HOSPITALITY_TIMEZONE,
  enrichAndSortEmployeeShifts,
  formatLagosDate,
  getNowInTimezone,
} from '@/lib/domain/hr-shifts';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);

    const { searchParams } = new URL(req.url);
    const statusFilter = (searchParams.get('status') || '').trim().toLowerCase();

    const result = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      const empRow = (await tx
        .prepare(
          `SELECT id, user_id, branch_id, department_id
           FROM employees
           WHERE business_id = ? AND (id = ? OR user_id = ?)
           ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END
           LIMIT 1`
        )
        .get(session.businessId, session.employeeId || '', session.userId, session.employeeId || '')) as
        | { id: string; user_id: string; branch_id: string; department_id: string | null }
        | undefined;
      const employeeScopeId = empRow?.id || session.employeeId || '';

      const [attendance, rawSchedules, leaveRequests] = await Promise.all([
        tx
          .prepare(
            `SELECT * FROM employee_attendance
             WHERE employee_id = ? AND business_id = ?
             ORDER BY attendance_date DESC LIMIT 30`
          )
          .all(employeeScopeId, session.businessId),
        tx
          .prepare(
            `SELECT s.*, d.name AS department_name, b.name AS branch_name, b.timezone AS branch_timezone,
                    e.user_id AS employee_user_id, e.role AS employee_role
             FROM employee_shift_schedules s
             JOIN employees e ON e.id = s.employee_id AND e.business_id = s.business_id
             JOIN branches b ON b.id = s.branch_id
             LEFT JOIN departments d ON d.id = s.department_id
             WHERE s.employee_id = ? AND s.business_id = ? AND e.user_id = ?
             ORDER BY s.shift_date ASC, s.start_time ASC LIMIT 100`
          )
          .all(employeeScopeId, session.businessId, session.userId),
        tx
          .prepare(
            `SELECT * FROM employee_leave_requests
             WHERE employee_id = ? AND business_id = ?
             ORDER BY created_at DESC LIMIT 30`
          )
          .all(employeeScopeId, session.businessId),
      ]);

      const enriched = enrichAndSortEmployeeShifts(rawSchedules as Array<Record<string, unknown>>);
      const schedules =
        statusFilter === 'active_upcoming'
          ? enriched.filter((s) => s.shiftStatus === 'active' || s.shiftStatus === 'upcoming')
          : statusFilter && ['active', 'upcoming', 'completed', 'cancelled'].includes(statusFilter)
          ? enriched.filter((s) => s.shiftStatus === statusFilter)
          : enriched;

      const lagosClock = getNowInTimezone(DEFAULT_HOSPITALITY_TIMEZONE);
      const summary = {
        activeCount: enriched.filter((s) => s.shiftStatus === 'active').length,
        upcomingCount: enriched.filter((s) => s.shiftStatus === 'upcoming').length,
        completedCount: enriched.filter((s) => s.shiftStatus === 'completed').length,
        cancelledCount: enriched.filter((s) => s.shiftStatus === 'cancelled').length,
        totalCount: enriched.length,
        timezone: DEFAULT_HOSPITALITY_TIMEZONE,
        lagosToday: lagosClock.localDate,
        lagosNowTime: lagosClock.localHHmm,
      };

      return { attendance, schedules, leaveRequests, summary };
    });

    return NextResponse.json(result);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    const body = await parseBoundedJson<Record<string, any>>(req, 16 * 1024);
    const now = nowIso();
    const today = formatLagosDate();

    const result = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      assertNotCeoOperationalWrite(session, 'staff HR self-service write');

      if (body.action === 'clock_in') {
        const targetBranchId = String(body.branchId || session.branchId || '').trim();
        if (!targetBranchId) {
          return { status: 400 as const, body: { error: 'Assigned branch is required to clock in.' } };
        }
        await assertBranchAccessOrAlert(session, targetBranchId, 'staff attendance clock-in', { tx });
        await assertBranchOperational(tx, session.businessId, targetBranchId, 'staff attendance clock-in');

        const existing = await tx
          .prepare(`SELECT id, clock_in_at FROM employee_attendance WHERE employee_id = ? AND attendance_date = ?`)
          .get(session.employeeId!, today);
        if (existing) {
          return { status: 200 as const, body: { ok: true, alreadyClockedIn: true, record: existing } };
        }
        const id = newId('att');
        await tx
          .prepare(
            `INSERT INTO employee_attendance (
               id, business_id, branch_id, employee_id, user_id, attendance_date, clock_in_at, status, notes, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            id,
            session.businessId,
            targetBranchId,
            session.employeeId!,
            session.userId,
            today,
            now,
            String(body.status || 'present'),
            String(body.notes || ''),
            now
          );
        return { status: 201 as const, body: { ok: true, id, clockInAt: now } };
      }

      if (body.action === 'clock_out') {
        const res = await tx
          .prepare(
            `UPDATE employee_attendance SET clock_out_at = ?
             WHERE employee_id = ? AND business_id = ? AND attendance_date = ? AND clock_out_at IS NULL`
          )
          .run(now, session.employeeId!, session.businessId, today);
        return { status: 200 as const, body: { ok: true, updated: res.changes > 0, clockOutAt: now } };
      }

      if (body.action === 'request_leave') {
        const startDate = String(body.startDate || '');
        const endDate = String(body.endDate || '');
        const reason = String(body.reason || '').trim();
        if (!startDate || !endDate || !reason) {
          return { status: 400 as const, body: { error: 'Start date, end date, and reason are required' } };
        }
        const id = newId('leave');
        await tx
          .prepare(
            `INSERT INTO employee_leave_requests (
               id, business_id, employee_id, user_id, leave_type, start_date, end_date, reason, status, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
          )
          .run(
            id,
            session.businessId,
            session.employeeId!,
            session.userId,
            String(body.leaveType || 'annual'),
            startDate,
            endDate,
            reason,
            now,
            now
          );
        return { status: 201 as const, body: { ok: true, id, status: 'pending' } };
      }

      return { status: 400 as const, body: { error: 'Unknown HR self-service action' } };
    });

    return NextResponse.json(result.body, { status: result.status });
  } catch (err) {
    return handleApiError(err);
  }
}
