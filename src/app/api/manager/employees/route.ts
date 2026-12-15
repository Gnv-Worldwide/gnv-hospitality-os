import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId, withTransaction } from '@/lib/db/client';
import { hashPassword } from '@/lib/auth/crypto';
import { ROLE_DEFAULT_PERMISSIONS, StaffRole } from '@/lib/auth/permissions';
import { requireManagementSession, requirePermission, requireSession } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { recordAuditLog } from '@/lib/domain/audit';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError, safeJsonParse } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    const { searchParams } = new URL(req.url);
    const branchId = searchParams.get('branchId') || null;
    const db = await getDb();

    const employees = (await db
      .prepare(
        `SELECT e.*, u.email, u.phone, u.full_name, u.portal_type, u.is_active AS user_active,
                b.name AS branch_name, d.name AS department_name, d.type AS department_type
         FROM employees e
         JOIN users u ON u.id = e.user_id
         JOIN branches b ON b.id = e.branch_id
         LEFT JOIN departments d ON d.id = e.department_id
         WHERE e.business_id = ? ${branchId ? 'AND e.branch_id = ?' : ''}
         ORDER BY e.hired_at DESC`
      )
      .all(...(branchId ? [session.businessId, branchId] : [session.businessId]))) as Array<Record<string, unknown>>;

    return NextResponse.json({
      employees: employees.map((e) => ({
        ...e,
        permissions: safeJsonParse<string[]>(e.permissions_json, []),
      })),
    });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    requirePermission(session, PERMISSIONS.STAFF_MANAGE);

    const body = await req.json();
    const fullName = String(body.fullName || '').trim();
    const email = String(body.email || '').trim().toLowerCase();
    const phone = String(body.phone || '').trim();
    const password = String(body.password || '');
    const role = String(body.role || 'waiter') as StaffRole;
    const branchId = String(body.branchId || session.branchId || '');
    const departmentId = body.departmentId ? String(body.departmentId) : null;

    if (!fullName || !email || password.length < 6 || !branchId) {
      return NextResponse.json(
        { error: 'Full name, unique email, password (min 6 chars), and branch are required.' },
        { status: 400 }
      );
    }

    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId, { checkStaffLimit: true });
    const existing = await db.prepare(`SELECT id FROM users WHERE LOWER(email) = ?`).get(email);
    if (existing) {
      return NextResponse.json(
        { error: 'An account with this email already exists. Every employee must have a unique individual login.' },
        { status: 409 }
      );
    }

    const branch = await db.prepare(`SELECT id FROM branches WHERE id = ? AND business_id = ?`).get(branchId, session.businessId);
    if (!branch) {
      return NextResponse.json({ error: 'Branch not found' }, { status: 404 });
    }

    if (departmentId) {
      const dept = await db.prepare(`SELECT id FROM departments WHERE id = ? AND business_id = ?`).get(departmentId, session.businessId);
      if (!dept) {
        return NextResponse.json({ error: 'Department not found in your business' }, { status: 404 });
      }
    }

    const permissions = Array.isArray(body.permissions)
      ? body.permissions
      : ROLE_DEFAULT_PERMISSIONS[role] ?? [];
    const portalType = role === 'ceo' ? 'ceo' : 'staff';
    const userId = newId('usr');
    const employeeId = newId('emp');
    const employeeCode = String(body.employeeCode || `EMP-${Math.floor(1000 + Math.random() * 9000)}`);

    await withTransaction(async (tx) => {
      await tx
        .prepare(
          `INSERT INTO users (id, email, phone, password_hash, full_name, portal_type)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(userId, email, phone, hashPassword(password), fullName, portalType);

      await tx
        .prepare(
          `INSERT INTO employees (id, user_id, business_id, branch_id, department_id, role, employee_code, permissions_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(employeeId, userId, session.businessId, branchId, departmentId, role, employeeCode, JSON.stringify(permissions));

      await recordAuditLog(tx, {
        businessId: session.businessId,
        branchId,
        departmentId,
        actorUserId: session.userId,
        actorName: session.fullName,
        action: 'employee_created',
        entityType: 'employee',
        entityId: employeeId,
        newValue: { fullName, email, role, departmentId, employeeCode },
      });
    });

    return NextResponse.json({ id: employeeId, userId, email, fullName, role, departmentId }, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    requirePermission(session, PERMISSIONS.STAFF_MANAGE);

    const body = await req.json();
    const employeeId = String(body.id || '');
    const db = await getDb();
    const existing = (await db
      .prepare(`SELECT * FROM employees WHERE id = ? AND business_id = ?`)
      .get(employeeId, session.businessId)) as Record<string, unknown> | undefined;

    if (!existing) {
      return NextResponse.json({ error: 'Employee not found' }, { status: 404 });
    }
    if (body.status === 'active' && String(existing.status) !== 'active') {
      await assertSubscriptionAccess(db, session.businessId, { checkStaffLimit: true });
    } else {
      await assertSubscriptionAccess(db, session.businessId);
    }

    await withTransaction(async (tx) => {
      await tx
        .prepare(
          `UPDATE employees SET
             branch_id = COALESCE(?, branch_id),
             department_id = ?,
             role = COALESCE(?, role),
             permissions_json = COALESCE(?, permissions_json),
             status = COALESCE(?, status)
           WHERE id = ? AND business_id = ?`
        )
        .run(
          body.branchId ?? null,
          body.departmentId !== undefined ? body.departmentId : existing.department_id,
          body.role ?? null,
          Array.isArray(body.permissions) ? JSON.stringify(body.permissions) : null,
          body.status ?? null,
          employeeId,
          session.businessId
        );

      if (body.status === 'suspended' || body.status === 'terminated') {
        await tx.prepare(`UPDATE sessions SET revoked_at = datetime('now') WHERE user_id = ?`).run(String(existing.user_id));
      }

      await recordAuditLog(tx, {
        businessId: session.businessId,
        branchId: String(existing.branch_id),
        departmentId: existing.department_id ? String(existing.department_id) : null,
        actorUserId: session.userId,
        actorName: session.fullName,
        action: 'employee_updated',
        entityType: 'employee',
        entityId: employeeId,
        previousValue: existing,
        newValue: body,
      });
    });

    return NextResponse.json({ ok: true });
  } catch (err) {
    return handleApiError(err);
  }
}
