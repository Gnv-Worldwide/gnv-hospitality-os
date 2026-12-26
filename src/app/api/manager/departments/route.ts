import { NextRequest, NextResponse } from 'next/server';
import { newId, withTenantTransaction } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  buildSqlBranchFilter,
  requireManagementSession,
  requirePermission,
  requireSession,
  resolveScopedBranchFilter,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { recordAuditLog } from '@/lib/domain/audit';
import { assertBranchOperational } from '@/lib/domain/branches';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    const { searchParams } = new URL(req.url);
    const branchId = searchParams.get('branchId') || null;
    const departments = await withTenantTransaction(session.businessId, async (tx) => {
      const scope = await resolveScopedBranchFilter(session, branchId, 'view departments', { tx });
      const fD = buildSqlBranchFilter('d.branch_id', scope);
      return tx
        .prepare(
          `SELECT d.*, b.name AS branch_name,
                  (SELECT COUNT(*) FROM employees e
                   JOIN businesses bx ON bx.id = e.business_id
                   LEFT JOIN users ux ON ux.id = e.user_id
                   WHERE e.department_id = d.id
                     AND e.status = 'active'
                     AND NOT (
                       bx.owner_user_id IS NOT NULL
                       AND e.user_id = bx.owner_user_id
                       AND e.role = 'ceo'
                       AND COALESCE(ux.portal_type, '') = 'ceo'
                     )) AS staff_count
           FROM departments d
           JOIN branches b ON b.id = d.branch_id
           WHERE d.business_id = ? ${fD.clause}
           ORDER BY d.is_active DESC, b.name ASC, d.name ASC`
        )
        .all(session.businessId, ...fD.args);
    });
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

    const body = await parseBoundedJson<Record<string, any>>(req, 16 * 1024);
    const branchId = String(body.branchId || session.branchId || '');
    const name = String(body.name || '').trim();
    const type = String(body.type || 'custom').trim().toLowerCase();
    const description = String(body.description || '').trim();

    if (!branchId || !name) {
      return NextResponse.json({ error: 'Branch and department name are required' }, { status: 400 });
    }

    const id = newId('dept');
    await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      const branch = await tx.prepare(`SELECT id FROM branches WHERE id = ? AND business_id = ?`).get(branchId, session.businessId);
      if (!branch) {
        throw new Error('DEPARTMENT_BRANCH_NOT_FOUND');
      }
      await assertBranchAccessOrAlert(session, branchId, 'create department', { tx });
      await assertBranchOperational(tx, session.businessId, branchId, 'department creation', {
        allowTemporarilyClosed: true,
      });

      await tx
        .prepare(
          `INSERT INTO departments (id, business_id, branch_id, name, type, description, custodian_user_id, config_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(id, session.businessId, branchId, name, type, description, body.custodianUserId || null, JSON.stringify(body.config || {}));

      await recordAuditLog(tx, {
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
    });

    return NextResponse.json({ id, name, type, branchId }, { status: 201 });
  } catch (err) {
    if (err instanceof Error && err.message === 'DEPARTMENT_BRANCH_NOT_FOUND') {
      return NextResponse.json({ error: 'Branch not found in your business' }, { status: 404 });
    }
    return handleApiError(err);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    requirePermission(session, PERMISSIONS.DEPARTMENTS_MANAGE);

    const body = await parseBoundedJson<Record<string, any>>(req, 16 * 1024);
    const id = String(body.id || '');
    await withTenantTransaction(session.businessId, async (tx) => {
      const existing = (await tx
        .prepare(`SELECT * FROM departments WHERE id = ? AND business_id = ?`)
        .get(id, session.businessId)) as Record<string, unknown> | undefined;

      if (!existing) {
        throw new Error('DEPARTMENT_NOT_FOUND');
      }
      await assertBranchAccessOrAlert(session, String(existing.branch_id), 'update department', { tx });
      const isDeactivationOnly =
        body.isActive === false &&
        body.name === undefined &&
        body.type === undefined &&
        body.description === undefined &&
        body.custodianUserId === undefined &&
        body.config === undefined &&
        body.defaultPrepMinutes === undefined &&
        body.responseSlaMinutes === undefined &&
        body.notificationSoundEnabled === undefined;
      await assertBranchOperational(
        tx,
        session.businessId,
        String(existing.branch_id),
        body.isActive === true ? 'department reactivation' : 'department updates',
        { allowTemporarilyClosed: isDeactivationOnly }
      );

      if (body.isActive === false) {
        const openShift = await tx
          .prepare(`SELECT id FROM shifts WHERE department_id = ? AND status = 'open'`)
          .get(id);
        if (openShift) {
          throw new Error('DEPARTMENT_OPEN_SHIFT');
        }
      }

      await tx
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

      await recordAuditLog(tx, {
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
    });

    return NextResponse.json({ ok: true });
  } catch (err) {
    if (err instanceof Error && err.message === 'DEPARTMENT_NOT_FOUND') {
      return NextResponse.json({ error: 'Department not found' }, { status: 404 });
    }
    if (err instanceof Error && err.message === 'DEPARTMENT_OPEN_SHIFT') {
      return NextResponse.json(
        { error: 'Close any open shift in this department before deactivating it.' },
        { status: 409 }
      );
    }
    return handleApiError(err);
  }
}
