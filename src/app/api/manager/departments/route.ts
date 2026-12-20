import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId } from '@/lib/db/client';
import { requireManagementSession, requirePermission, requireSession } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { recordAuditLog } from '@/lib/domain/audit';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    const db = await getDb();
    const departments = await db
      .prepare(
        `SELECT d.*, b.name AS branch_name,
                (SELECT COUNT(*) FROM employees e WHERE e.department_id = d.id AND e.status = 'active') AS staff_count
         FROM departments d
         JOIN branches b ON b.id = d.branch_id
         WHERE d.business_id = ?
         ORDER BY d.is_active DESC, b.name ASC, d.name ASC`
      )
      .all(session.businessId);
    return NextResponse.json({ departments });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    requirePermission(session, PERMISSIONS.DEPARTMENTS_MANAGE);

    const body = await req.json();
    const branchId = String(body.branchId || session.branchId || '');
    const name = String(body.name || '').trim();
    const type = String(body.type || 'custom').trim().toLowerCase();
    const description = String(body.description || '').trim();

    if (!branchId || !name) {
      return NextResponse.json({ error: 'Branch and department name are required' }, { status: 400 });
    }

    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);
    const branch = await db.prepare(`SELECT id FROM branches WHERE id = ? AND business_id = ?`).get(branchId, session.businessId);
    if (!branch) {
      return NextResponse.json({ error: 'Branch not found in your business' }, { status: 404 });
    }

    const id = newId('dept');
    await db
      .prepare(
        `INSERT INTO departments (id, business_id, branch_id, name, type, description, custodian_user_id, config_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, session.businessId, branchId, name, type, description, body.custodianUserId || null, JSON.stringify(body.config || {}));

    await recordAuditLog(db, {
      businessId: session.businessId,
      branchId,
      departmentId: id,
      actorUserId: session.userId,
      actorName: session.fullName,
      action: 'department_created',
      entityType: 'department',
      entityId: id,
      newValue: { name, type, branchId },
    });

    return NextResponse.json({ id, name, type, branchId }, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    requirePermission(session, PERMISSIONS.DEPARTMENTS_MANAGE);

    const body = await req.json();
    const id = String(body.id || '');
    const db = await getDb();
    const existing = (await db
      .prepare(`SELECT * FROM departments WHERE id = ? AND business_id = ?`)
      .get(id, session.businessId)) as Record<string, unknown> | undefined;

    if (!existing) {
      return NextResponse.json({ error: 'Department not found' }, { status: 404 });
    }

    if (body.isActive === false) {
      const openShift = await db
        .prepare(`SELECT id FROM shifts WHERE department_id = ? AND status = 'open'`)
        .get(id);
      if (openShift) {
        return NextResponse.json(
          { error: 'Close any open shift in this department before deactivating it.' },
          { status: 409 }
        );
      }
    }

    await db
      .prepare(
        `UPDATE departments SET
           name = COALESCE(?, name),
           type = COALESCE(?, type),
           description = COALESCE(?, description),
           custodian_user_id = COALESCE(?, custodian_user_id),
           is_active = COALESCE(?, is_active),
           config_json = COALESCE(?, config_json),
           default_prep_minutes = COALESCE(?, default_prep_minutes),
           response_sla_minutes = COALESCE(?, response_sla_minutes),
           notification_sound_enabled = COALESCE(?, notification_sound_enabled)
         WHERE id = ? AND business_id = ?`
      )
      .run(
        body.name ?? null,
        body.type ?? null,
        body.description ?? null,
        body.custodianUserId !== undefined ? body.custodianUserId : null,
        body.isActive !== undefined ? (body.isActive ? 1 : 0) : null,
        body.config ? JSON.stringify(body.config) : null,
        body.defaultPrepMinutes !== undefined ? Math.max(1, Math.round(Number(body.defaultPrepMinutes))) : null,
        body.responseSlaMinutes !== undefined ? Math.max(1, Math.round(Number(body.responseSlaMinutes))) : null,
        body.notificationSoundEnabled !== undefined ? (body.notificationSoundEnabled ? 1 : 0) : null,
        id,
        session.businessId
      );

    await recordAuditLog(db, {
      businessId: session.businessId,
      branchId: String(existing.branch_id),
      departmentId: id,
      actorUserId: session.userId,
      actorName: session.fullName,
      action: body.isActive === false ? 'department_deactivated' : 'department_updated',
      entityType: 'department',
      entityId: id,
      previousValue: existing,
      newValue: body,
    });

    return NextResponse.json({ ok: true });
  } catch (err) {
    return handleApiError(err);
  }
}
