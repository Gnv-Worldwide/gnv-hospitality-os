import { NextRequest, NextResponse } from 'next/server';
import { newId, nowIso, withTenantTransaction } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  assertNotCeoOperationalWrite,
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
import { createMaintenanceRequest, managerUpdateMaintenanceRequest } from '@/lib/domain/maintenance';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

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
    const data = await withTenantTransaction(session.businessId, (tx) =>
      listHotelOps(tx, session.businessId)
    );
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
    const body = await parseBoundedJson<Record<string, any>>(req, 32 * 1024);
    const now = nowIso();
    const kind = String(body.kind || '');

    const result = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      assertNotCeoOperationalWrite(session, 'create housekeeping tasks or seasonal operational entries');

      if (kind === 'housekeeping_task') {
        const roomId = String(body.roomId || '');
        const room = (await tx
          .prepare(`SELECT id, branch_id FROM rooms WHERE id = ? AND business_id = ?`)
          .get(roomId, session.businessId)) as { id: string; branch_id: string } | undefined;
        if (!room) return { status: 404 as const, body: { error: 'Room not found' } };
        await assertBranchAccessOrAlert(session, room.branch_id, 'create housekeeping task', { tx });
        await assertBranchOperational(tx, session.businessId, room.branch_id, 'housekeeping task', {
          allowTemporarilyClosed: true,
        });

        const id = newId('hk');
        await tx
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
        await tx
          .prepare(`UPDATE rooms SET housekeeping_status = 'dirty' WHERE id = ? AND business_id = ?`)
          .run(room.id, session.businessId);
        return { status: 201 as const, body: { ok: true, id } };
      }

      if (kind === 'maintenance_request') {
        const roomId = body.roomId ? String(body.roomId) : null;
        let branchId = String(body.branchId || session.branchId || '');
        if (roomId) {
          const room = (await tx
            .prepare(`SELECT id, branch_id FROM rooms WHERE id = ? AND business_id = ?`)
            .get(roomId, session.businessId)) as { id: string; branch_id: string } | undefined;
          if (!room) return { status: 404 as const, body: { error: 'Room not found' } };
          branchId = room.branch_id;
        }
        await assertBranchAccessOrAlert(session, branchId, 'create maintenance request', { tx });

        const created = await createMaintenanceRequest(tx, {
          businessId: session.businessId,
          branchId,
          departmentId: body.departmentId ? String(body.departmentId) : session.departmentId || null,
          roomId,
          assetType: body.assetType ? String(body.assetType) : undefined,
          equipmentName: body.equipmentName ? String(body.equipmentName) : '',
          title: String(body.title || ''),
          description: String(body.description || ''),
          urgency: String(body.urgency || body.priority || 'normal'),
          estimatedCost: Number(body.estimatedCost ?? body.costEstimate ?? 0),
          vendorName: body.vendorName ? String(body.vendorName) : '',
          quotationRef: body.quotationRef ? String(body.quotationRef) : '',
          assignedTo: String(body.assignedTo || ''),
          reportedByUserId: session.userId,
          reportedByName: session.fullName || session.role || 'Staff',
          reportedByRole: session.role || 'staff',
        });
        return {
          status: 201 as const,
          body: { ok: true, id: created.id, ticketRef: created.ticketRef, approvalStatus: created.approvalStatus },
        };
      }

      if (kind === 'seasonal_rate') {
        if (!hasPermission(session, PERMISSIONS.ROOMS_MANAGE)) {
          return { status: 403 as const, body: { error: 'Room pricing permission required' } };
        }
        const targetBranchId = String(body.branchId || session.branchId || '');
        await assertBranchAccessOrAlert(session, targetBranchId, 'create seasonal room rate', { tx });
        await assertBranchOperational(tx, session.businessId, targetBranchId, 'seasonal rate creation', {
          allowTemporarilyClosed: true,
        });
        const id = newId('srate');
        await tx
          .prepare(
            `INSERT INTO room_seasonal_rates (
               id, business_id, branch_id, category_id, name, start_date, end_date, multiplier, fixed_override_price, is_active, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`
          )
          .run(
            id,
            session.businessId,
            targetBranchId,
            body.categoryId ? String(body.categoryId) : null,
            String(body.name || 'Seasonal Rate'),
            String(body.startDate || now.slice(0, 10)),
            String(body.endDate || now.slice(0, 10)),
            Number(body.multiplier || 1.0),
            body.fixedOverridePrice !== undefined ? Number(body.fixedOverridePrice) : null,
            now
          );
        return { status: 201 as const, body: { ok: true, id } };
      }

      return { status: 400 as const, body: { error: 'Unknown hotel operation kind' } };
    });

    return NextResponse.json(result.body, { status: result.status });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    assertHotelOpsAccess(session);
    const body = await parseBoundedJson<Record<string, any>>(req, 32 * 1024);
    const now = nowIso();
    const kind = String(body.kind || '');

    const result = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      assertNotCeoOperationalWrite(session, 'update housekeeping tasks or maintenance execution');

      if (kind === 'housekeeping_task') {
        const task = (await tx
          .prepare(`SELECT id, room_id, branch_id FROM housekeeping_tasks WHERE id = ? AND business_id = ?`)
          .get(String(body.id || ''), session.businessId)) as { id: string; room_id: string; branch_id: string } | undefined;
        if (!task) return { status: 404 as const, body: { error: 'Housekeeping task not found' } };
        await assertBranchAccessOrAlert(session, task.branch_id, 'update housekeeping task', { tx });

        const status = String(body.status || 'completed');
        await tx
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
        await tx
          .prepare(`UPDATE rooms SET housekeeping_status = ? WHERE id = ? AND business_id = ?`)
          .run(hkStatus, task.room_id, session.businessId);
        return { status: 200 as const, body: { ok: true, status, housekeepingStatus: hkStatus } };
      }

      if (kind === 'maintenance_request') {
        const targetStatus = String(body.status || 'resolved');
        const action = targetStatus === 'in_progress' ? 'start_work' : 'complete_work';
        const reqRow = (await tx
          .prepare(`SELECT id, room_id, branch_id, approval_status FROM maintenance_requests WHERE id = ? AND business_id = ?`)
          .get(String(body.id || ''), session.businessId)) as
          | { id: string; room_id: string | null; branch_id: string; approval_status?: string }
          | undefined;
        if (!reqRow) return { status: 404 as const, body: { error: 'Maintenance request not found' } };
        await assertBranchAccessOrAlert(session, reqRow.branch_id, 'update maintenance request', { tx });

        if (reqRow.approval_status !== 'approved') {
          return {
            status: 403 as const,
            body: {
              error: 'CEO approval is mandatory before maintenance work can be started or marked resolved.',
              code: 'MAINTENANCE_CEO_APPROVAL_REQUIRED',
            },
          };
        }

        const res = await managerUpdateMaintenanceRequest(tx, {
          businessId: session.businessId,
          requestId: reqRow.id,
          action,
          actorUserId: session.userId,
          actorName: session.fullName || session.role || 'Staff',
          actorRole: session.role || 'staff',
          assignedTo: body.assignedTo ? String(body.assignedTo) : undefined,
          completionNotes: String(body.resolutionNotes || 'Fixed & inspected'),
          rawBody: body,
        });
        return { status: 200 as const, body: { ok: true, status: res?.status || targetStatus } };
      }

      return { status: 400 as const, body: { error: 'Unknown hotel patch kind' } };
    });

    return NextResponse.json(result.body, { status: result.status });
  } catch (err) {
    return handleApiError(err);
  }
}
