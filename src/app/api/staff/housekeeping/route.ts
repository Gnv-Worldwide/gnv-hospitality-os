import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId, nowIso } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  AuthError,
  getAuthorizedBranchIds,
  hasPermission,
  requireSession,
  requireTenantStaffSession,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { recordAuditLog } from '@/lib/domain/audit';
import { assertBranchOperational } from '@/lib/domain/branches';
import { listHotelOps } from '@/lib/domain/enterprise';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { generateRef, handleApiError } from '@/lib/utils/format';

function assertHotelOpsAccess(session: ReturnType<typeof requireTenantStaffSession>) {
  if (
    !hasPermission(session, PERMISSIONS.HOUSEKEEPING_MANAGE) &&
    !hasPermission(session, PERMISSIONS.ROOMS_MANAGE) &&
    !hasPermission(session, PERMISSIONS.ROOMS_VIEW)
  ) {
    throw new AuthError('Room / housekeeping access required', 403, 'FORBIDDEN_PERMISSION');
  }
}

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    assertHotelOpsAccess(session);
    const db = await getDb();
    const data = await listHotelOps(db, session.businessId);
    const scope = getAuthorizedBranchIds(session);
    if (scope !== 'ALL') {
      return NextResponse.json({
        ...data,
        rooms: (data.rooms as Array<Record<string, unknown>>).filter(
          (r) => !r.branch_id || scope.has(String(r.branch_id))
        ),
        tasks: (data.tasks as Array<Record<string, unknown>>).filter(
          (r) => !r.branch_id || scope.has(String(r.branch_id))
        ),
        maintenance: (data.maintenance as Array<Record<string, unknown>>).filter(
          (r) => !r.branch_id || scope.has(String(r.branch_id))
        ),
        seasonalRates: (data.seasonalRates as Array<Record<string, unknown>>).filter(
          (r) => !r.branch_id || scope.has(String(r.branch_id))
        ),
      });
    }
    return NextResponse.json(data);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    assertHotelOpsAccess(session);
    const body = await req.json();
    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);
    const now = nowIso();
    const kind = String(body.kind || '');

    if (kind === 'housekeeping_task') {
      const roomId = String(body.roomId || '');
      const room = (await db
        .prepare(`SELECT id, branch_id FROM rooms WHERE id = ? AND business_id = ?`)
        .get(roomId, session.businessId)) as { id: string; branch_id: string } | undefined;
      if (!room) return NextResponse.json({ error: 'Room not found' }, { status: 404 });
      await assertBranchAccessOrAlert(session, room.branch_id, 'create housekeeping task', { tx: db });
      await assertBranchOperational(db, session.businessId, room.branch_id, 'housekeeping task', {
        allowTemporarilyClosed: true,
      });

      const id = newId('hk');
      await db
        .prepare(
          `INSERT INTO housekeeping_tasks (
             id, business_id, branch_id, room_id, assigned_to_user_id, task_type, priority, status, notes, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`
        )
        .run(
          id,
          session.businessId,
          room.branch_id,
          room.id,
          body.assignedToUserId || null,
          String(body.taskType || 'turnover'),
          String(body.priority || 'normal'),
          String(body.notes || ''),
          now,
          now
        );
      await db
        .prepare(`UPDATE rooms SET housekeeping_status = 'dirty' WHERE id = ? AND business_id = ?`)
        .run(room.id, session.businessId);
      return NextResponse.json({ ok: true, id }, { status: 201 });
    }

    if (kind === 'maintenance_request') {
      const title = String(body.title || '').trim();
      const description = String(body.description || '').trim();
      if (!title || !description) {
        return NextResponse.json({ error: 'Title and description are required' }, { status: 400 });
      }
      const roomId = body.roomId ? String(body.roomId) : null;
      let branchId = String(body.branchId || session.branchId || '');
      if (roomId) {
        const room = (await db
          .prepare(`SELECT id, branch_id FROM rooms WHERE id = ? AND business_id = ?`)
          .get(roomId, session.businessId)) as { id: string; branch_id: string } | undefined;
        if (!room) return NextResponse.json({ error: 'Room not found' }, { status: 404 });
      await assertBranchAccessOrAlert(session, room.branch_id, 'create housekeeping task', { tx: db });
      await assertBranchOperational(db, session.businessId, room.branch_id, 'housekeeping task', {
        allowTemporarilyClosed: true,
      });
        branchId = room.branch_id;
        await db
          .prepare(`UPDATE rooms SET status = 'maintenance', housekeeping_status = 'out_of_order' WHERE id = ? AND business_id = ?`)
          .run(roomId, session.businessId);
      }
      await assertBranchAccessOrAlert(session, branchId, 'create maintenance request', { tx: db });
      await assertBranchOperational(db, session.businessId, branchId, 'maintenance request', {
        allowTemporarilyClosed: true,
      });

      const id = newId('mnt');
      const ref = generateRef('MNT');
      await db
        .prepare(
          `INSERT INTO maintenance_requests (
             id, ticket_ref, business_id, branch_id, room_id, title, description, priority, status,
             reported_by_user_id, assigned_to, cost_estimate, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          ref,
          session.businessId,
          branchId,
          roomId,
          title,
          description,
          String(body.priority || 'medium'),
          session.userId,
          String(body.assignedTo || ''),
          Number(body.costEstimate || 0),
          now,
          now
        );
      return NextResponse.json({ ok: true, id, ticketRef: ref }, { status: 201 });
    }

    if (kind === 'seasonal_rate') {
      if (!hasPermission(session, PERMISSIONS.ROOMS_MANAGE)) {
        return NextResponse.json({ error: 'Room pricing permission required' }, { status: 403 });
      }
      const targetBranchId = String(body.branchId || session.branchId || '');
      await assertBranchAccessOrAlert(session, targetBranchId, 'create seasonal room rate', { tx: db });
      await assertBranchOperational(db, session.businessId, targetBranchId, 'seasonal rate creation', {
        allowTemporarilyClosed: true,
      });
      const id = newId('srate');
      await db
        .prepare(
          `INSERT INTO room_seasonal_rates (
             id, business_id, branch_id, category_id, name, start_date, end_date, multiplier, fixed_override_price, is_active, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`
        )
        .run(
          id,
          session.businessId,
          String(body.branchId || session.branchId || ''),
          body.categoryId ? String(body.categoryId) : null,
          String(body.name || 'Seasonal Rate'),
          String(body.startDate || now.slice(0, 10)),
          String(body.endDate || now.slice(0, 10)),
          Number(body.multiplier || 1.0),
          body.fixedOverridePrice !== undefined ? Number(body.fixedOverridePrice) : null,
          now
        );
      return NextResponse.json({ ok: true, id }, { status: 201 });
    }

    return NextResponse.json({ error: 'Unknown hotel operation kind' }, { status: 400 });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    assertHotelOpsAccess(session);
    const body = await req.json();
    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);
    const now = nowIso();
    const kind = String(body.kind || '');

    if (kind === 'housekeeping_task') {
      const task = (await db
        .prepare(`SELECT id, room_id, branch_id FROM housekeeping_tasks WHERE id = ? AND business_id = ?`)
        .get(String(body.id || ''), session.businessId)) as { id: string; room_id: string; branch_id: string } | undefined;
      if (!task) return NextResponse.json({ error: 'Housekeeping task not found' }, { status: 404 });
      await assertBranchAccessOrAlert(session, task.branch_id, 'update housekeeping task', { tx: db });

      const status = String(body.status || 'completed');
      await db
        .prepare(
          `UPDATE housekeeping_tasks
           SET status = ?, verified_by_user_id = ?, completed_at = ?, updated_at = ?
           WHERE id = ? AND business_id = ?`
        )
        .run(
          status,
          status === 'verified' ? session.userId : null,
          ['completed', 'verified'].includes(status) ? now : null,
          now,
          task.id,
          session.businessId
        );

      const hkStatus = status === 'verified' || status === 'completed' ? 'clean' : status === 'in_progress' ? 'inspecting' : 'dirty';
      await db
        .prepare(`UPDATE rooms SET housekeeping_status = ? WHERE id = ? AND business_id = ?`)
        .run(hkStatus, task.room_id, session.businessId);
      return NextResponse.json({ ok: true, status, housekeepingStatus: hkStatus });
    }

    if (kind === 'maintenance_request') {
      const reqRow = (await db
        .prepare(`SELECT id, room_id, branch_id FROM maintenance_requests WHERE id = ? AND business_id = ?`)
        .get(String(body.id || ''), session.businessId)) as { id: string; room_id: string | null; branch_id: string } | undefined;
      if (!reqRow) return NextResponse.json({ error: 'Maintenance request not found' }, { status: 404 });
      await assertBranchAccessOrAlert(session, reqRow.branch_id, 'update maintenance request', { tx: db });

      const status = String(body.status || 'resolved');
      await db
        .prepare(
          `UPDATE maintenance_requests
           SET status = ?, resolution_notes = COALESCE(?, resolution_notes), resolved_at = ?, updated_at = ?
           WHERE id = ? AND business_id = ?`
        )
        .run(
          status,
          body.resolutionNotes ?? null,
          ['resolved', 'closed'].includes(status) ? now : null,
          now,
          reqRow.id,
          session.businessId
        );

      if (reqRow.room_id && ['resolved', 'closed'].includes(status)) {
        await db
          .prepare(`UPDATE rooms SET status = 'available', housekeeping_status = 'clean' WHERE id = ? AND business_id = ?`)
          .run(reqRow.room_id, session.businessId);
      }
      await recordAuditLog(db, {
        businessId: session.businessId,
        branchId: reqRow.branch_id,
        actorUserId: session.userId,
        actorName: session.fullName,
        action: `maintenance_${status}`,
        entityType: 'maintenance_request',
        entityId: reqRow.id,
        newValue: { status, notes: body.resolutionNotes || '' },
      });
      return NextResponse.json({ ok: true, status });
    }

    return NextResponse.json({ error: 'Unknown hotel patch kind' }, { status: 400 });
  } catch (err) {
    return handleApiError(err);
  }
}
