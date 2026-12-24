import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId, nowIso } from '@/lib/db/client';
import { assertBranchAccessOrAlert, requireSession, requireTenantStaffSession } from '@/lib/auth/session';
import { assertBranchOperational } from '@/lib/domain/branches';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);

    const [attendance, schedules, leaveRequests] = await Promise.all([
      db
        .prepare(
          `SELECT * FROM employee_attendance
           WHERE employee_id = ? AND business_id = ?
           ORDER BY attendance_date DESC LIMIT 30`
        )
        .all(session.employeeId!, session.businessId),
      db
        .prepare(
          `SELECT s.*, d.name AS department_name, b.name AS branch_name
           FROM employee_shift_schedules s
           JOIN branches b ON b.id = s.branch_id
           LEFT JOIN departments d ON d.id = s.department_id
           WHERE s.employee_id = ? AND s.business_id = ?
           ORDER BY s.shift_date DESC LIMIT 30`
        )
        .all(session.employeeId!, session.businessId),
      db
        .prepare(
          `SELECT * FROM employee_leave_requests
           WHERE employee_id = ? AND business_id = ?
           ORDER BY created_at DESC LIMIT 30`
        )
        .all(session.employeeId!, session.businessId),
    ]);

    return NextResponse.json({ attendance, schedules, leaveRequests });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    const body = await req.json();
    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);
    const now = nowIso();
    const today = now.slice(0, 10);

    if (body.action === 'clock_in') {
      const targetBranchId = String(body.branchId || session.branchId || '').trim();
      if (!targetBranchId) {
        return NextResponse.json({ error: 'Assigned branch is required to clock in.' }, { status: 400 });
      }
      await assertBranchAccessOrAlert(session, targetBranchId, 'staff attendance clock-in', { tx: db });
      await assertBranchOperational(db, session.businessId, targetBranchId, 'staff attendance clock-in');

      const existing = await db
        .prepare(`SELECT id, clock_in_at FROM employee_attendance WHERE employee_id = ? AND attendance_date = ?`)
        .get(session.employeeId!, today);
      if (existing) {
        return NextResponse.json({ ok: true, alreadyClockedIn: true, record: existing });
      }
      const id = newId('att');
      await db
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
      return NextResponse.json({ ok: true, id, clockInAt: now }, { status: 201 });
    }

    if (body.action === 'clock_out') {
      const res = await db
        .prepare(
          `UPDATE employee_attendance SET clock_out_at = ?
           WHERE employee_id = ? AND business_id = ? AND attendance_date = ? AND clock_out_at IS NULL`
        )
        .run(now, session.employeeId!, session.businessId, today);
      return NextResponse.json({ ok: true, updated: res.changes > 0, clockOutAt: now });
    }

    if (body.action === 'request_leave') {
      const startDate = String(body.startDate || '');
      const endDate = String(body.endDate || '');
      const reason = String(body.reason || '').trim();
      if (!startDate || !endDate || !reason) {
        return NextResponse.json({ error: 'Start date, end date, and reason are required' }, { status: 400 });
      }
      const id = newId('leave');
      await db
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
      return NextResponse.json({ ok: true, id, status: 'pending' }, { status: 201 });
    }

    return NextResponse.json({ error: 'Unknown HR self-service action' }, { status: 400 });
  } catch (err) {
    return handleApiError(err);
  }
}
