import type { DbClient } from '@/lib/db/client';
import { newId, nowIso } from '@/lib/db/client';
import { createNotification, notifyManagement, recordAuditLog } from '@/lib/domain/audit';
import { assertBranchOperational } from '@/lib/domain/branches';
import { DomainError, generateRef, roundMoney } from '@/lib/utils/format';

export type MaintenanceUrgency = 'low' | 'normal' | 'high' | 'critical';
export type MaintenanceApprovalStatus =
  | 'pending_ceo_approval'
  | 'info_requested'
  | 'approved'
  | 'rejected'
  | 'budget_revision_requested';
export type MaintenanceWorkStatus = 'open' | 'in_progress' | 'resolved' | 'closed';
export type MaintenanceAssetType = 'room' | 'equipment' | 'facility' | 'general';
export type MaintenanceAttachmentType =
  | 'photo'
  | 'document'
  | 'quotation'
  | 'invoice'
  | 'receipt'
  | 'completion_report';

export function normalizeMaintenanceUrgency(raw: unknown): {
  urgency: MaintenanceUrgency;
  priority: 'low' | 'medium' | 'high' | 'critical';
} {
  const v = String(raw || 'normal').trim().toLowerCase();
  if (v === 'low') return { urgency: 'low', priority: 'low' };
  if (v === 'high') return { urgency: 'high', priority: 'high' };
  if (v === 'critical' || v === 'emergency') return { urgency: 'critical', priority: 'critical' };
  return { urgency: 'normal', priority: 'medium' };
}

export function normalizeAssetType(raw: unknown, roomId: string | null): MaintenanceAssetType {
  if (roomId) return 'room';
  const v = String(raw || 'general').trim().toLowerCase();
  if (v === 'room' || v === 'equipment' || v === 'facility') return v;
  return 'general';
}

async function getBusinessCeoRecipient(
  db: DbClient,
  businessId: string
): Promise<{ userId: string; fullName: string } | null> {
  const owner = (await db
    .prepare(
      `SELECT b.owner_user_id AS user_id, COALESCE(u.full_name, 'CEO') AS full_name
       FROM businesses b
       JOIN users u ON u.id = b.owner_user_id
       WHERE b.id = ? AND b.owner_user_id IS NOT NULL
       LIMIT 1`
    )
    .get(businessId)) as { user_id: string; full_name: string } | undefined;
  if (!owner?.user_id) return null;
  return { userId: String(owner.user_id), fullName: String(owner.full_name) };
}

async function recordMaintenanceEvent(
  db: DbClient,
  params: {
    businessId: string;
    branchId: string;
    maintenanceRequestId: string;
    eventType: string;
    actorUserId?: string | null;
    actorName: string;
    actorRole: string;
    summary: string;
    details?: Record<string, unknown>;
  }
) {
  await db
    .prepare(
      `INSERT INTO maintenance_events (
         id, business_id, branch_id, maintenance_request_id, event_type,
         actor_user_id, actor_name, actor_role, summary, details_json, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      newId('mntev'),
      params.businessId,
      params.branchId,
      params.maintenanceRequestId,
      params.eventType,
      params.actorUserId ?? null,
      params.actorName,
      params.actorRole,
      params.summary,
      JSON.stringify(params.details || {}),
      nowIso()
    );
}

export async function listMaintenanceRequestsForBusiness(
  db: DbClient,
  params: {
    businessId: string;
    allowedBranchIds?: string[] | null;
    branchId?: string | null;
    approvalStatus?: string | null;
    status?: string | null;
    urgency?: string | null;
  }
) {
  if (Array.isArray(params.allowedBranchIds) && params.allowedBranchIds.length === 0) {
    return {
      requests: [],
      summary: {
        totalCount: 0,
        pendingApprovalCount: 0,
        criticalPendingCount: 0,
        infoRequestedCount: 0,
        budgetRevisionCount: 0,
        approvedActiveCount: 0,
        rejectedCount: 0,
        completedCount: 0,
        totalApprovedBudget: 0,
        totalActualSpent: 0,
      },
    };
  }

  const conditions = ['m.business_id = ?'];
  const args: unknown[] = [params.businessId];

  if (Array.isArray(params.allowedBranchIds)) {
    const ph = params.allowedBranchIds.map(() => '?').join(', ');
    conditions.push(`m.branch_id IN (${ph})`);
    args.push(...params.allowedBranchIds);
  }
  if (params.branchId) {
    conditions.push('m.branch_id = ?');
    args.push(params.branchId);
  }
  if (params.approvalStatus) {
    conditions.push('m.approval_status = ?');
    args.push(params.approvalStatus);
  }
  if (params.status) {
    conditions.push('m.status = ?');
    args.push(params.status);
  }
  if (params.urgency) {
    conditions.push('m.urgency = ?');
    args.push(params.urgency);
  }

  const rows = (await db
    .prepare(
      `SELECT m.*,
              b.name AS branch_name,
              d.name AS department_name,
              rm.room_number,
              u.full_name AS reported_by_name
       FROM maintenance_requests m
       JOIN branches b ON b.id = m.branch_id
       LEFT JOIN departments d ON d.id = m.department_id
       LEFT JOIN rooms rm ON rm.id = m.room_id
       LEFT JOIN users u ON u.id = m.reported_by_user_id
       WHERE ${conditions.join(' AND ')}
       ORDER BY
         CASE
           WHEN m.approval_status IN ('pending_ceo_approval', 'budget_revision_requested', 'info_requested') THEN 0
           ELSE 1
         END ASC,
         CASE COALESCE(m.urgency, 'normal')
           WHEN 'critical' THEN 0
           WHEN 'high' THEN 1
           WHEN 'normal' THEN 2
           ELSE 3
         END ASC,
         m.created_at DESC
       LIMIT 200`
    )
    .all(...args)) as Array<Record<string, unknown>>;

  const reqIds = rows.map((r) => String(r.id));
  const attachmentsByReq = new Map<string, Array<Record<string, unknown>>>();
  const expensesByReq = new Map<string, Array<Record<string, unknown>>>();
  const eventsByReq = new Map<string, Array<Record<string, unknown>>>();

  if (reqIds.length > 0) {
    const ph = reqIds.map(() => '?').join(', ');
    const [attRows, expRows, evRows] = await Promise.all([
      db
        .prepare(
          `SELECT id, maintenance_request_id, attachment_type, file_name, mime_type,
                  file_size_bytes, uploaded_by_user_id, uploaded_by_name, notes, created_at
           FROM maintenance_attachments
           WHERE business_id = ? AND maintenance_request_id IN (${ph})
           ORDER BY created_at DESC`
        )
        .all(params.businessId, ...reqIds) as Promise<Array<Record<string, unknown>>>,
      db
        .prepare(
          `SELECT id, maintenance_request_id, expense_id, description, vendor_name, invoice_ref,
                  amount, payment_method, expense_date, receipt_attachment_id, recorded_by_name, created_at
           FROM maintenance_expenses
           WHERE business_id = ? AND maintenance_request_id IN (${ph})
           ORDER BY created_at DESC`
        )
        .all(params.businessId, ...reqIds) as Promise<Array<Record<string, unknown>>>,
      db
        .prepare(
          `SELECT id, maintenance_request_id, event_type, actor_name, actor_role, summary, details_json, created_at
           FROM maintenance_events
           WHERE business_id = ? AND maintenance_request_id IN (${ph})
           ORDER BY created_at ASC`
        )
        .all(params.businessId, ...reqIds) as Promise<Array<Record<string, unknown>>>,
    ]);

    for (const a of attRows) {
      const rid = String(a.maintenance_request_id);
      const list = attachmentsByReq.get(rid) ?? [];
      list.push({
        ...a,
        downloadUrl: `/api/maintenance/attachments/${encodeURIComponent(String(a.id))}`,
      });
      attachmentsByReq.set(rid, list);
    }
    for (const ex of expRows) {
      const rid = String(ex.maintenance_request_id);
      const list = expensesByReq.get(rid) ?? [];
      list.push(ex);
      expensesByReq.set(rid, list);
    }
    for (const ev of evRows) {
      const rid = String(ev.maintenance_request_id);
      const list = eventsByReq.get(rid) ?? [];
      list.push(ev);
      eventsByReq.set(rid, list);
    }
  }

  const enriched = rows.map((r) => {
    const rid = String(r.id);
    const approvalStatus = String(r.approval_status || 'pending_ceo_approval');
    const estimatedCost = roundMoney(Number(r.estimated_cost ?? r.cost_estimate ?? 0));
    const approvedBudget = roundMoney(Number(r.approved_budget ?? 0));
    const actualSpent = roundMoney(Number(r.actual_cost_spent ?? 0));
    return {
      ...r,
      status: String(r.status || 'open'),
      urgency: String(r.urgency || (r.priority === 'medium' ? 'normal' : r.priority) || 'normal'),
      approval_status: approvalStatus,
      estimated_cost: estimatedCost,
      approved_budget: approvedBudget,
      actual_cost_spent: actualSpent,
      remaining_budget: roundMoney(Math.max(0, approvedBudget - actualSpent)),
      attachments: attachmentsByReq.get(rid) ?? [],
      expenses: expensesByReq.get(rid) ?? [],
      events: eventsByReq.get(rid) ?? [],
    };
  });

  const summary = {
    totalCount: enriched.length,
    pendingApprovalCount: enriched.filter((r) => r.approval_status === 'pending_ceo_approval').length,
    criticalPendingCount: enriched.filter(
      (r) => r.urgency === 'critical' && ['pending_ceo_approval', 'info_requested'].includes(r.approval_status)
    ).length,
    infoRequestedCount: enriched.filter((r) => r.approval_status === 'info_requested').length,
    budgetRevisionCount: enriched.filter((r) => r.approval_status === 'budget_revision_requested').length,
    approvedActiveCount: enriched.filter(
      (r) => r.approval_status === 'approved' && ['open', 'in_progress'].includes(String(r.status))
    ).length,
    rejectedCount: enriched.filter((r) => r.approval_status === 'rejected').length,
    completedCount: enriched.filter((r) => ['resolved', 'closed'].includes(String(r.status)) && r.approval_status === 'approved').length,
    totalApprovedBudget: roundMoney(enriched.reduce((acc, r) => acc + r.approved_budget, 0)),
    totalActualSpent: roundMoney(enriched.reduce((acc, r) => acc + r.actual_cost_spent, 0)),
  };

  return { requests: enriched, summary };
}

export async function createMaintenanceRequest(
  db: DbClient,
  params: {
    businessId: string;
    branchId: string;
    departmentId?: string | null;
    roomId?: string | null;
    assetType?: string;
    equipmentName?: string;
    title: string;
    description: string;
    urgency?: string;
    estimatedCost?: number;
    vendorName?: string;
    quotationRef?: string;
    assignedTo?: string;
    reportedByUserId: string;
    reportedByName: string;
    reportedByRole: string;
    markRoomOutOfOrder?: boolean;
  }
): Promise<{
  id: string;
  ticketRef: string;
  branchId: string;
  approvalStatus: 'pending_ceo_approval';
  approvedBudget: number;
  urgency: MaintenanceUrgency;
}> {
  const title = String(params.title || '').trim();
  const description = String(params.description || '').trim();
  if (!title || !description) {
    throw new DomainError('Maintenance title and problem description are required.', 400);
  }
  const branchId = String(params.branchId || '').trim();
  if (!branchId) {
    throw new DomainError('Branch is required for a maintenance request.', 400);
  }
  await assertBranchOperational(db, params.businessId, branchId, 'maintenance request', {
    allowTemporarilyClosed: true,
  });

  const departmentId = params.departmentId ? String(params.departmentId).trim() : null;
  if (departmentId) {
    const dept = (await db
      .prepare(`SELECT id, branch_id FROM departments WHERE id = ? AND business_id = ? LIMIT 1`)
      .get(departmentId, params.businessId)) as { id: string; branch_id: string } | undefined;
    if (!dept) throw new DomainError('Selected department not found.', 404);
    if (String(dept.branch_id) !== branchId) {
      throw new DomainError('Selected department does not belong to the chosen branch.', 403, 'FORBIDDEN_BRANCH');
    }
  }

  const roomId = params.roomId ? String(params.roomId).trim() : null;
  if (roomId) {
    const room = (await db
      .prepare(`SELECT id, branch_id FROM rooms WHERE id = ? AND business_id = ? LIMIT 1`)
      .get(roomId, params.businessId)) as { id: string; branch_id: string } | undefined;
    if (!room) throw new DomainError('Selected room not found.', 404);
    if (String(room.branch_id) !== branchId) {
      throw new DomainError('Selected room does not belong to the chosen branch.', 403, 'FORBIDDEN_BRANCH');
    }
    if (params.markRoomOutOfOrder !== false) {
      await db
        .prepare(`UPDATE rooms SET status = 'maintenance', housekeeping_status = 'out_of_order' WHERE id = ? AND business_id = ?`)
        .run(roomId, params.businessId);
    }
  }

  const estimatedCost = roundMoney(Math.max(0, Number(params.estimatedCost || 0)));
  if (!Number.isFinite(estimatedCost)) {
    throw new DomainError('Estimated cost must be a valid non-negative number.', 400);
  }

  const { urgency, priority } = normalizeMaintenanceUrgency(params.urgency);
  const assetType = normalizeAssetType(params.assetType, roomId);
  const equipmentName = String(params.equipmentName || '').trim();
  const vendorName = String(params.vendorName || '').trim();
  const quotationRef = String(params.quotationRef || '').trim();
  const assignedTo = String(params.assignedTo || '').trim();

  const id = newId('mnt');
  const ticketRef = generateRef('MNT');
  const now = nowIso();

  // SECURITY INVARIANT: All new maintenance requests begin in pending_ceo_approval with approved_budget = 0.
  await db
    .prepare(
      `INSERT INTO maintenance_requests (
         id, ticket_ref, business_id, branch_id, department_id, room_id, asset_type, equipment_name,
         title, description, priority, urgency, status, approval_status,
         reported_by_user_id, assigned_to, cost_estimate, estimated_cost, approved_budget, actual_cost_spent,
         vendor_name, quotation_ref, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 'pending_ceo_approval', ?, ?, ?, ?, 0, 0, ?, ?, ?, ?)`
    )
    .run(
      id,
      ticketRef,
      params.businessId,
      branchId,
      departmentId,
      roomId,
      assetType,
      equipmentName,
      title,
      description,
      priority,
      urgency,
      params.reportedByUserId,
      assignedTo,
      estimatedCost,
      estimatedCost,
      vendorName,
      quotationRef,
      now,
      now
    );

  await recordMaintenanceEvent(db, {
    businessId: params.businessId,
    branchId,
    maintenanceRequestId: id,
    eventType: 'submitted',
    actorUserId: params.reportedByUserId,
    actorName: params.reportedByName,
    actorRole: params.reportedByRole,
    summary: `Submitted ${urgency.toUpperCase()} maintenance request (${ticketRef}) awaiting CEO approval. Est. cost: ${estimatedCost}.`,
    details: { urgency, estimatedCost, assetType, equipmentName, vendorName, quotationRef },
  });

  await recordAuditLog(db, {
    businessId: params.businessId,
    branchId,
    departmentId,
    actorUserId: params.reportedByUserId,
    actorName: params.reportedByName,
    action: 'maintenance_request_submitted',
    entityType: 'maintenance_request',
    entityId: id,
    newValue: {
      ticketRef,
      title,
      urgency,
      estimatedCost,
      approvalStatus: 'pending_ceo_approval',
      approvedBudget: 0,
    },
  });

  const ceo = await getBusinessCeoRecipient(db, params.businessId);
  if (ceo) {
    const isEmergency = urgency === 'critical';
    await createNotification(db, {
      businessId: params.businessId,
      recipientUserId: ceo.userId,
      recipientRole: 'ceo',
      category: isEmergency ? 'maintenance_critical_alert' : 'maintenance_approval_required',
      title: isEmergency
        ? `CRITICAL EMERGENCY MAINTENANCE: ${title}`
        : `CEO Approval Needed: Maintenance ${ticketRef}`,
      message: isEmergency
        ? `${params.reportedByName} reported a CRITICAL emergency (${ticketRef}): ${title}. Est. cost: ${estimatedCost}. CEO financial approval is still required before work or expenditure.`
        : `${params.reportedByName} submitted maintenance request ${ticketRef} (${title}) with estimated cost ${estimatedCost}. Review and approve budget before execution.`,
      linkUrl: '/ceo?tab=maintenance',
    });
  }

  return {
    id,
    ticketRef,
    branchId,
    approvalStatus: 'pending_ceo_approval',
    approvedBudget: 0,
    urgency,
  };
}

export async function attachMaintenanceFileMetadata(
  db: DbClient,
  params: {
    businessId: string;
    requestId: string;
    attachmentType: MaintenanceAttachmentType;
    fileName: string;
    mimeType: string;
    fileSizeBytes: number;
    storageProvider: 'supabase_private' | 'local_encrypted';
    storagePath: string;
    urlOrKey: string;
    uploadedByUserId: string;
    uploadedByName: string;
    uploadedByRole: string;
    notes?: string;
  }
): Promise<{ id: string; downloadUrl: string }> {
  const existing = (await db
    .prepare(`SELECT id, branch_id, ticket_ref FROM maintenance_requests WHERE id = ? AND business_id = ? LIMIT 1`)
    .get(params.requestId, params.businessId)) as { id: string; branch_id: string; ticket_ref: string } | undefined;
  if (!existing) {
    throw new DomainError('Maintenance request not found.', 404);
  }

  if (String(params.attachmentType || '').toLowerCase() === 'video') {
    throw new DomainError(
      'Video uploads are disabled for maintenance requests. Attach PNG, JPEG, or WebP images or PDF documents up to 4 MB.',
      400,
      'VIDEO_UPLOADS_DISABLED'
    );
  }

  const allowedTypes: MaintenanceAttachmentType[] = [
    'photo',
    'document',
    'quotation',
    'invoice',
    'receipt',
    'completion_report',
  ];
  const attType = allowedTypes.includes(params.attachmentType) ? params.attachmentType : 'document';

  const id = newId('mntatt');
  await db
    .prepare(
      `INSERT INTO maintenance_attachments (
         id, business_id, branch_id, maintenance_request_id, attachment_type,
         file_name, mime_type, file_size_bytes, storage_provider, storage_path, url_or_key,
         uploaded_by_user_id, uploaded_by_name, notes, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      params.businessId,
      existing.branch_id,
      existing.id,
      attType,
      params.fileName,
      params.mimeType,
      params.fileSizeBytes,
      params.storageProvider,
      params.storagePath,
      params.urlOrKey,
      params.uploadedByUserId,
      params.uploadedByName,
      String(params.notes || '').trim(),
      nowIso()
    );

  await recordMaintenanceEvent(db, {
    businessId: params.businessId,
    branchId: existing.branch_id,
    maintenanceRequestId: existing.id,
    eventType: 'attachment_uploaded',
    actorUserId: params.uploadedByUserId,
    actorName: params.uploadedByName,
    actorRole: params.uploadedByRole,
    summary: `Uploaded ${attType.replace(/_/g, ' ')}: ${params.fileName}`,
    details: { attachmentId: id, attachmentType: attType, fileName: params.fileName, mimeType: params.mimeType },
  });

  await recordAuditLog(db, {
    businessId: params.businessId,
    branchId: existing.branch_id,
    actorUserId: params.uploadedByUserId,
    actorName: params.uploadedByName,
    action: 'maintenance_attachment_uploaded',
    entityType: 'maintenance_request',
    entityId: existing.id,
    newValue: { attachmentId: id, attachmentType: attType, fileName: params.fileName },
  });

  return { id, downloadUrl: `/api/maintenance/attachments/${encodeURIComponent(id)}` };
}

export async function ceoReviewMaintenanceRequest(
  db: DbClient,
  params: {
    businessId: string;
    requestId: string;
    action: 'approve' | 'reject' | 'request_info' | 'approve_budget_revision' | 'reject_budget_revision';
    approvedBudget?: number;
    comments?: string;
    infoRequestNote?: string;
    ceoUserId: string;
    ceoName: string;
  }
) {
  const lockSuffix = db.dialect === 'postgres' ? ' FOR UPDATE' : '';
  const existing = (await db
    .prepare(`SELECT * FROM maintenance_requests WHERE id = ? AND business_id = ? LIMIT 1${lockSuffix}`)
    .get(params.requestId, params.businessId)) as Record<string, unknown> | undefined;
  if (!existing) {
    throw new DomainError('Maintenance request not found.', 404);
  }

  const branchId = String(existing.branch_id);
  const ticketRef = String(existing.ticket_ref);
  const currentApprovalStatus = String(existing.approval_status || 'pending_ceo_approval');
  const currentBudget = roundMoney(Number(existing.approved_budget || 0));
  const actualSpent = roundMoney(Number(existing.actual_cost_spent || 0));
  const comments = String(params.comments || '').trim();
  const now = nowIso();

  if (params.action === 'approve') {
    if (!['pending_ceo_approval', 'info_requested', 'rejected', 'budget_revision_requested'].includes(currentApprovalStatus)) {
      throw new DomainError('Request is already in an approved state.', 409);
    }
    const rawBudget =
      params.approvedBudget !== undefined && params.approvedBudget !== null
        ? Number(params.approvedBudget)
        : Number(existing.estimated_cost ?? existing.cost_estimate ?? 0);
    if (!Number.isFinite(rawBudget) || rawBudget < 0) {
      throw new DomainError('Approved budget must be a valid non-negative amount.', 400);
    }
    const budget = roundMoney(rawBudget);

    await db
      .prepare(
        `UPDATE maintenance_requests
         SET approval_status = 'approved',
             approved_budget = ?,
             status = CASE WHEN status = 'closed' THEN 'open' ELSE status END,
             ceo_decision_by_user_id = ?,
             ceo_decision_by_name = ?,
             ceo_decision_at = ?,
             ceo_comments = ?,
             revised_budget_requested = NULL,
             updated_at = ?
         WHERE id = ? AND business_id = ?`
      )
      .run(budget, params.ceoUserId, params.ceoName, now, comments, now, params.requestId, params.businessId);

    await recordMaintenanceEvent(db, {
      businessId: params.businessId,
      branchId,
      maintenanceRequestId: params.requestId,
      eventType: 'ceo_approved',
      actorUserId: params.ceoUserId,
      actorName: params.ceoName,
      actorRole: 'ceo',
      summary: `CEO approved ${ticketRef} with maximum budget of ${budget}.${comments ? ` Note: ${comments}` : ''}`,
      details: { previousApprovalStatus: currentApprovalStatus, approvedBudget: budget, comments },
    });

    await recordAuditLog(db, {
      businessId: params.businessId,
      branchId,
      departmentId: existing.department_id ? String(existing.department_id) : null,
      actorUserId: params.ceoUserId,
      actorName: params.ceoName,
      action: 'maintenance_ceo_approved',
      entityType: 'maintenance_request',
      entityId: params.requestId,
      previousValue: { approvalStatus: currentApprovalStatus, approvedBudget: currentBudget },
      newValue: { approvalStatus: 'approved', approvedBudget: budget, comments },
    });

    if (existing.reported_by_user_id) {
      await createNotification(db, {
        businessId: params.businessId,
        recipientUserId: String(existing.reported_by_user_id),
        category: 'maintenance_approved',
        title: `CEO Approved Maintenance ${ticketRef}`,
        message: `${params.ceoName} approved ${ticketRef} with max budget ${budget}. You may now proceed with authorized work.`,
        linkUrl: '/manager?tab=maintenance',
      });
    }

    return { ok: true, id: params.requestId, approvalStatus: 'approved', approvedBudget: budget };
  }

  if (params.action === 'reject') {
    if (!comments) {
      throw new DomainError('A rejection reason is required when rejecting a maintenance request.', 400);
    }
    await db
      .prepare(
        `UPDATE maintenance_requests
         SET approval_status = 'rejected',
             status = 'closed',
             approved_budget = CASE WHEN actual_cost_spent > 0 THEN approved_budget ELSE 0 END,
             ceo_decision_by_user_id = ?,
             ceo_decision_by_name = ?,
             ceo_decision_at = ?,
             ceo_comments = ?,
             revised_budget_requested = NULL,
             resolved_at = ?,
             updated_at = ?
         WHERE id = ? AND business_id = ?`
      )
      .run(params.ceoUserId, params.ceoName, now, comments, now, now, params.requestId, params.businessId);

    if (existing.room_id) {
      const otherOpen = (await db
        .prepare(
          `SELECT id FROM maintenance_requests
           WHERE business_id = ? AND room_id = ? AND id != ?
             AND status IN ('open', 'in_progress') AND approval_status != 'rejected'
           LIMIT 1`
        )
        .get(params.businessId, String(existing.room_id), params.requestId)) as { id: string } | undefined;
      if (!otherOpen) {
        await db
          .prepare(`UPDATE rooms SET status = 'available', housekeeping_status = 'clean' WHERE id = ? AND business_id = ? AND status = 'maintenance'`)
          .run(String(existing.room_id), params.businessId);
      }
    }

    await recordMaintenanceEvent(db, {
      businessId: params.businessId,
      branchId,
      maintenanceRequestId: params.requestId,
      eventType: 'ceo_rejected',
      actorUserId: params.ceoUserId,
      actorName: params.ceoName,
      actorRole: 'ceo',
      summary: `CEO rejected ${ticketRef}. Reason: ${comments}`,
      details: { previousApprovalStatus: currentApprovalStatus, comments },
    });

    await recordAuditLog(db, {
      businessId: params.businessId,
      branchId,
      departmentId: existing.department_id ? String(existing.department_id) : null,
      actorUserId: params.ceoUserId,
      actorName: params.ceoName,
      action: 'maintenance_ceo_rejected',
      entityType: 'maintenance_request',
      entityId: params.requestId,
      previousValue: { approvalStatus: currentApprovalStatus, approvedBudget: currentBudget },
      newValue: { approvalStatus: 'rejected', comments },
    });

    if (existing.reported_by_user_id) {
      await createNotification(db, {
        businessId: params.businessId,
        recipientUserId: String(existing.reported_by_user_id),
        category: 'maintenance_rejected',
        title: `Maintenance Request ${ticketRef} Rejected`,
        message: `${params.ceoName} rejected ${ticketRef}. Reason: ${comments}`,
        linkUrl: '/manager?tab=maintenance',
      });
    }

    return { ok: true, id: params.requestId, approvalStatus: 'rejected', approvedBudget: 0 };
  }

  if (params.action === 'request_info') {
    const infoNote = String(params.infoRequestNote || comments || '').trim();
    if (!infoNote) {
      throw new DomainError('Please enter what additional information is required from the manager.', 400);
    }
    await db
      .prepare(
        `UPDATE maintenance_requests
         SET approval_status = 'info_requested',
             info_request_note = ?,
             ceo_comments = ?,
             ceo_decision_by_user_id = ?,
             ceo_decision_by_name = ?,
             updated_at = ?
         WHERE id = ? AND business_id = ?`
      )
      .run(infoNote, comments || infoNote, params.ceoUserId, params.ceoName, now, params.requestId, params.businessId);

    await recordMaintenanceEvent(db, {
      businessId: params.businessId,
      branchId,
      maintenanceRequestId: params.requestId,
      eventType: 'ceo_info_requested',
      actorUserId: params.ceoUserId,
      actorName: params.ceoName,
      actorRole: 'ceo',
      summary: `CEO requested additional information: ${infoNote}`,
      details: { infoRequestNote: infoNote },
    });

    await recordAuditLog(db, {
      businessId: params.businessId,
      branchId,
      actorUserId: params.ceoUserId,
      actorName: params.ceoName,
      action: 'maintenance_ceo_info_requested',
      entityType: 'maintenance_request',
      entityId: params.requestId,
      previousValue: { approvalStatus: currentApprovalStatus },
      newValue: { approvalStatus: 'info_requested', infoRequestNote: infoNote },
    });

    if (existing.reported_by_user_id) {
      await createNotification(db, {
        businessId: params.businessId,
        recipientUserId: String(existing.reported_by_user_id),
        category: 'maintenance_info_requested',
        title: `CEO Requested Info for ${ticketRef}`,
        message: `${params.ceoName} requested more details on ${ticketRef}: ${infoNote}`,
        linkUrl: '/manager?tab=maintenance',
      });
    }

    return { ok: true, id: params.requestId, approvalStatus: 'info_requested' };
  }

  if (params.action === 'approve_budget_revision') {
    if (currentApprovalStatus !== 'budget_revision_requested') {
      throw new DomainError('No pending budget revision request found on this maintenance ticket.', 409);
    }
    const candidate =
      params.approvedBudget !== undefined && params.approvedBudget !== null
        ? Number(params.approvedBudget)
        : Number(existing.revised_budget_requested || 0);
    if (!Number.isFinite(candidate) || candidate < actualSpent || candidate <= 0) {
      throw new DomainError(
        `Revised approved budget must be positive and at least the already spent amount (${actualSpent}).`,
        400
      );
    }
    const nextBudget = roundMoney(candidate);

    await db
      .prepare(
        `UPDATE maintenance_requests
         SET approval_status = 'approved',
             approved_budget = ?,
             ceo_decision_by_user_id = ?,
             ceo_decision_by_name = ?,
             ceo_decision_at = ?,
             ceo_comments = ?,
             revised_budget_requested = NULL,
             updated_at = ?
         WHERE id = ? AND business_id = ?`
      )
      .run(nextBudget, params.ceoUserId, params.ceoName, now, comments, now, params.requestId, params.businessId);

    await recordMaintenanceEvent(db, {
      businessId: params.businessId,
      branchId,
      maintenanceRequestId: params.requestId,
      eventType: 'budget_revision_approved',
      actorUserId: params.ceoUserId,
      actorName: params.ceoName,
      actorRole: 'ceo',
      summary: `CEO approved revised maintenance budget: ${currentBudget} -> ${nextBudget}.${comments ? ` Note: ${comments}` : ''}`,
      details: { previousBudget: currentBudget, newBudget: nextBudget, comments },
    });

    await recordAuditLog(db, {
      businessId: params.businessId,
      branchId,
      actorUserId: params.ceoUserId,
      actorName: params.ceoName,
      action: 'maintenance_budget_revision_approved',
      entityType: 'maintenance_request',
      entityId: params.requestId,
      previousValue: { approvedBudget: currentBudget, approvalStatus: currentApprovalStatus },
      newValue: { approvedBudget: nextBudget, approvalStatus: 'approved', comments },
    });

    if (existing.reported_by_user_id) {
      await createNotification(db, {
        businessId: params.businessId,
        recipientUserId: String(existing.reported_by_user_id),
        category: 'maintenance_budget_approved',
        title: `CEO Approved Budget Increase for ${ticketRef}`,
        message: `${params.ceoName} raised the approved budget on ${ticketRef} to ${nextBudget}.`,
        linkUrl: '/manager?tab=maintenance',
      });
    }

    return { ok: true, id: params.requestId, approvalStatus: 'approved', approvedBudget: nextBudget };
  }

  // reject_budget_revision: restores prior approved budget/status without increasing cap
  await db
    .prepare(
      `UPDATE maintenance_requests
       SET approval_status = CASE WHEN approved_budget > 0 OR ceo_decision_at IS NOT NULL THEN 'approved' ELSE 'rejected' END,
           ceo_comments = ?,
           revised_budget_requested = NULL,
           updated_at = ?
       WHERE id = ? AND business_id = ?`
    )
    .run(comments || 'Budget increase rejected; remain within original approved cap.', now, params.requestId, params.businessId);

  await recordMaintenanceEvent(db, {
    businessId: params.businessId,
    branchId,
    maintenanceRequestId: params.requestId,
    eventType: 'budget_revision_rejected',
    actorUserId: params.ceoUserId,
    actorName: params.ceoName,
    actorRole: 'ceo',
    summary: `CEO declined budget increase on ${ticketRef}; cap stays at ${currentBudget}.${comments ? ` Reason: ${comments}` : ''}`,
    details: { keptBudget: currentBudget, comments },
  });

  await recordAuditLog(db, {
    businessId: params.businessId,
    branchId,
    actorUserId: params.ceoUserId,
    actorName: params.ceoName,
    action: 'maintenance_budget_revision_rejected',
    entityType: 'maintenance_request',
    entityId: params.requestId,
    previousValue: { approvalStatus: currentApprovalStatus, approvedBudget: currentBudget },
    newValue: { approvalStatus: 'approved', approvedBudget: currentBudget, comments },
  });

  return { ok: true, id: params.requestId, approvalStatus: 'approved', approvedBudget: currentBudget };
}

export async function managerUpdateMaintenanceRequest(
  db: DbClient,
  params: {
    businessId: string;
    requestId: string;
    action: string;
    actorUserId: string;
    actorName: string;
    actorRole: string;
    infoResponseNote?: string;
    estimatedCost?: number;
    vendorName?: string;
    quotationRef?: string;
    assignedTo?: string;
    revisedBudgetRequested?: number;
    revisedBudgetReason?: string;
    expenseAmount?: number;
    expenseDescription?: string;
    expensePaymentMethod?: string;
    expenseInvoiceRef?: string;
    expenseDate?: string;
    completionNotes?: string;
    rawBody?: Record<string, unknown>;
  }
) {
  const act = String(params.action || '').trim();

  // SECURITY INVARIANT: Managers can NEVER self-approve, reject, or mutate approved_budget directly
  if (
    ['approve', 'reject', 'request_info', 'approve_budget_revision', 'reject_budget_revision'].includes(act) ||
    params.rawBody?.approvedBudget !== undefined ||
    params.rawBody?.approved_budget !== undefined ||
    params.rawBody?.approvalStatus !== undefined ||
    params.rawBody?.approval_status !== undefined
  ) {
    throw new DomainError(
      'Forbidden: Only the verified Business Owner / CEO may approve maintenance requests or authorize budgets.',
      403,
      'FORBIDDEN_CEO_ONLY'
    );
  }

  const lockSuffix = db.dialect === 'postgres' ? ' FOR UPDATE' : '';
  const existing = (await db
    .prepare(`SELECT * FROM maintenance_requests WHERE id = ? AND business_id = ? LIMIT 1${lockSuffix}`)
    .get(params.requestId, params.businessId)) as Record<string, unknown> | undefined;
  if (!existing) {
    throw new DomainError('Maintenance request not found.', 404);
  }

  const branchId = String(existing.branch_id);
  const ticketRef = String(existing.ticket_ref);
  const approvalStatus = String(existing.approval_status || 'pending_ceo_approval');
  const approvedBudget = roundMoney(Number(existing.approved_budget || 0));
  const actualSpent = roundMoney(Number(existing.actual_cost_spent || 0));
  const now = nowIso();

  if (act === 'submit_info') {
    if (!['info_requested', 'pending_ceo_approval'].includes(approvalStatus)) {
      throw new DomainError('Additional information can only be submitted while review is pending.', 409);
    }
    const note = String(params.infoResponseNote || '').trim();
    if (!note) {
      throw new DomainError('Response details are required when answering a CEO information request.', 400);
    }
    const nextEst =
      params.estimatedCost !== undefined && Number.isFinite(Number(params.estimatedCost)) && Number(params.estimatedCost) >= 0
        ? roundMoney(Number(params.estimatedCost))
        : Number(existing.estimated_cost ?? existing.cost_estimate ?? 0);

    await db
      .prepare(
        `UPDATE maintenance_requests
         SET approval_status = 'pending_ceo_approval',
             info_response_note = ?,
             estimated_cost = ?,
             cost_estimate = ?,
             vendor_name = COALESCE(NULLIF(?, ''), vendor_name),
             quotation_ref = COALESCE(NULLIF(?, ''), quotation_ref),
             updated_at = ?
         WHERE id = ? AND business_id = ?`
      )
      .run(
        note,
        nextEst,
        nextEst,
        String(params.vendorName || '').trim(),
        String(params.quotationRef || '').trim(),
        now,
        params.requestId,
        params.businessId
      );

    await recordMaintenanceEvent(db, {
      businessId: params.businessId,
      branchId,
      maintenanceRequestId: params.requestId,
      eventType: 'info_submitted',
      actorUserId: params.actorUserId,
      actorName: params.actorName,
      actorRole: params.actorRole,
      summary: `Manager submitted requested info & returned ${ticketRef} to CEO review. Note: ${note}`,
      details: { infoResponseNote: note, estimatedCost: nextEst },
    });

    await recordAuditLog(db, {
      businessId: params.businessId,
      branchId,
      actorUserId: params.actorUserId,
      actorName: params.actorName,
      action: 'maintenance_info_submitted',
      entityType: 'maintenance_request',
      entityId: params.requestId,
      previousValue: { approvalStatus },
      newValue: { approvalStatus: 'pending_ceo_approval', infoResponseNote: note, estimatedCost: nextEst },
    });

    const ceo = await getBusinessCeoRecipient(db, params.businessId);
    if (ceo) {
      await createNotification(db, {
        businessId: params.businessId,
        recipientUserId: ceo.userId,
        recipientRole: 'ceo',
        category: 'maintenance_info_submitted',
        title: `Info Provided for Maintenance ${ticketRef}`,
        message: `${params.actorName} updated ${ticketRef} with requested details. Ready for CEO approval.`,
        linkUrl: '/ceo?tab=maintenance',
      });
    }

    return { ok: true, id: params.requestId, approvalStatus: 'pending_ceo_approval' };
  }

  if (act === 'request_budget_increase') {
    if (approvalStatus !== 'approved') {
      throw new DomainError('Initial CEO approval is required before requesting a budget increase.', 403, 'MAINTENANCE_CEO_APPROVAL_REQUIRED');
    }
    const reqBudget = roundMoney(Number(params.revisedBudgetRequested || 0));
    const reason = String(params.revisedBudgetReason || '').trim();
    if (!Number.isFinite(reqBudget) || reqBudget <= approvedBudget || !reason) {
      throw new DomainError(
        `Revised budget must exceed current approved budget (${approvedBudget}) and include a justification.`,
        400
      );
    }

    await db
      .prepare(
        `UPDATE maintenance_requests
         SET approval_status = 'budget_revision_requested',
             revised_budget_requested = ?,
             revised_budget_reason = ?,
             updated_at = ?
         WHERE id = ? AND business_id = ?`
      )
      .run(reqBudget, reason, now, params.requestId, params.businessId);

    await recordMaintenanceEvent(db, {
      businessId: params.businessId,
      branchId,
      maintenanceRequestId: params.requestId,
      eventType: 'budget_increase_requested',
      actorUserId: params.actorUserId,
      actorName: params.actorName,
      actorRole: params.actorRole,
      summary: `Manager requested budget increase on ${ticketRef}: ${approvedBudget} -> ${reqBudget}. Reason: ${reason}`,
      details: { currentApprovedBudget: approvedBudget, requestedBudget: reqBudget, reason },
    });

    await recordAuditLog(db, {
      businessId: params.businessId,
      branchId,
      actorUserId: params.actorUserId,
      actorName: params.actorName,
      action: 'maintenance_budget_increase_requested',
      entityType: 'maintenance_request',
      entityId: params.requestId,
      previousValue: { approvedBudget, approvalStatus },
      newValue: { approvalStatus: 'budget_revision_requested', requestedBudget: reqBudget, reason },
    });

    const ceo = await getBusinessCeoRecipient(db, params.businessId);
    if (ceo) {
      await createNotification(db, {
        businessId: params.businessId,
        recipientUserId: ceo.userId,
        recipientRole: 'ceo',
        category: 'maintenance_budget_revision',
        title: `Budget Increase Needed: ${ticketRef}`,
        message: `${params.actorName} requested a budget increase from ${approvedBudget} to ${reqBudget} on ${ticketRef}: ${reason}`,
        linkUrl: '/ceo?tab=maintenance',
      });
    }

    return { ok: true, id: params.requestId, approvalStatus: 'budget_revision_requested', approvedBudget };
  }

  // ALL execution & expenditure actions strictly require active CEO approval
  if (approvalStatus !== 'approved') {
    throw new DomainError(
      'CEO approval is mandatory before starting maintenance work, committing expenditure, or marking maintenance complete.',
      403,
      'MAINTENANCE_CEO_APPROVAL_REQUIRED'
    );
  }

  if (act === 'start_work') {
    await db
      .prepare(
        `UPDATE maintenance_requests
         SET status = 'in_progress',
             assigned_to = COALESCE(NULLIF(?, ''), assigned_to),
             started_at = COALESCE(started_at, ?),
             updated_at = ?
         WHERE id = ? AND business_id = ?`
      )
      .run(String(params.assignedTo || '').trim(), now, now, params.requestId, params.businessId);

    await recordMaintenanceEvent(db, {
      businessId: params.businessId,
      branchId,
      maintenanceRequestId: params.requestId,
      eventType: 'work_started',
      actorUserId: params.actorUserId,
      actorName: params.actorName,
      actorRole: params.actorRole,
      summary: `Maintenance work started on ${ticketRef}${params.assignedTo ? ` (assigned to ${params.assignedTo})` : ''}.`,
    });

    await recordAuditLog(db, {
      businessId: params.businessId,
      branchId,
      actorUserId: params.actorUserId,
      actorName: params.actorName,
      action: 'maintenance_work_started',
      entityType: 'maintenance_request',
      entityId: params.requestId,
      newValue: { status: 'in_progress', assignedTo: params.assignedTo || '' },
    });

    return { ok: true, id: params.requestId, status: 'in_progress' };
  }

  if (act === 'record_expense') {
    const amount = roundMoney(Number(params.expenseAmount || 0));
    const description = String(params.expenseDescription || '').trim();
    if (!Number.isFinite(amount) || amount <= 0 || !description) {
      throw new DomainError('Valid positive maintenance expense amount and description are required.', 400);
    }

    const projectedSpent = roundMoney(actualSpent + amount);
    if (projectedSpent > approvedBudget) {
      throw new DomainError(
        `Maintenance expenditure (${projectedSpent}) exceeds CEO-approved budget (${approvedBudget}). Request a CEO budget increase before committing additional spend.`,
        403,
        'MAINTENANCE_BUDGET_EXCEEDED'
      );
    }

    // Enforce budget cap atomically at SQL level before inserting expense rows so concurrent writers cannot overspend.
    const budgetUpdate = await db
      .prepare(
        `UPDATE maintenance_requests
         SET actual_cost_spent = ?,
             status = CASE WHEN status = 'open' THEN 'in_progress' ELSE status END,
             started_at = COALESCE(started_at, ?),
             updated_at = ?
         WHERE id = ?
           AND business_id = ?
           AND approval_status = 'approved'
           AND COALESCE(approved_budget, 0) + 0.001 >= ?
           AND ABS(COALESCE(actual_cost_spent, 0) - ?) < 0.001`
      )
      .run(projectedSpent, now, now, params.requestId, params.businessId, projectedSpent, actualSpent);

    if (budgetUpdate.changes !== 1) {
      throw new DomainError(
        `Maintenance expenditure could not be authorized against current CEO-approved budget (${approvedBudget}). Refresh and verify remaining budget.`,
        409,
        'MAINTENANCE_BUDGET_CONFLICT'
      );
    }

    const expDate = String(params.expenseDate || now.slice(0, 10));
    const payMethod = String(params.expensePaymentMethod || 'cash').trim();
    const vendorName = String(params.vendorName || existing.vendor_name || '').trim();
    const invoiceRef = String(params.expenseInvoiceRef || '').trim();
    const expenseId = newId('exp');
    const mntExpId = newId('mntexp');

    await db
      .prepare(
        `INSERT INTO expenses (
           id, business_id, branch_id, department_id, category, description, amount, payment_method,
           expense_date, recorded_by_user_id, approved_by_user_id, receipt_url, status, maintenance_request_id
         ) VALUES (?, ?, ?, ?, 'Maintenance', ?, ?, ?, ?, ?, ?, ?, 'approved', ?)`
      )
      .run(
        expenseId,
        params.businessId,
        branchId,
        existing.department_id ?? null,
        `[${ticketRef}] ${description}`,
        amount,
        payMethod,
        expDate,
        params.actorUserId,
        existing.ceo_decision_by_user_id ?? null,
        invoiceRef,
        params.requestId
      );

    await db
      .prepare(
        `INSERT INTO maintenance_expenses (
           id, business_id, branch_id, department_id, maintenance_request_id, expense_id,
           description, vendor_name, invoice_ref, amount, payment_method, expense_date,
           recorded_by_user_id, recorded_by_name, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        mntExpId,
        params.businessId,
        branchId,
        existing.department_id ?? null,
        params.requestId,
        expenseId,
        description,
        vendorName,
        invoiceRef,
        amount,
        payMethod,
        expDate,
        params.actorUserId,
        params.actorName,
        now
      );

    await recordMaintenanceEvent(db, {
      businessId: params.businessId,
      branchId,
      maintenanceRequestId: params.requestId,
      eventType: 'expense_recorded',
      actorUserId: params.actorUserId,
      actorName: params.actorName,
      actorRole: params.actorRole,
      summary: `Recorded maintenance spend of ${amount} (${description}). Total spent: ${projectedSpent} / ${approvedBudget}.`,
      details: { mntExpId, expenseId, amount, projectedSpent, approvedBudget, vendorName, invoiceRef },
    });

    await recordAuditLog(db, {
      businessId: params.businessId,
      branchId,
      departmentId: existing.department_id ? String(existing.department_id) : null,
      actorUserId: params.actorUserId,
      actorName: params.actorName,
      action: 'maintenance_expense_recorded',
      entityType: 'maintenance_request',
      entityId: params.requestId,
      previousValue: { actualCostSpent: actualSpent, approvedBudget },
      newValue: { expenseId, mntExpId, amount, actualCostSpent: projectedSpent, approvedBudget, invoiceRef },
    });

    return {
      ok: true,
      id: params.requestId,
      expenseId,
      maintenanceExpenseId: mntExpId,
      actualCostSpent: projectedSpent,
      remainingBudget: roundMoney(approvedBudget - projectedSpent),
    };
  }

  if (act === 'complete_work') {
    const completionNotes = String(params.completionNotes || '').trim();
    if (!completionNotes) {
      throw new DomainError('Completion notes are required when marking maintenance complete.', 400);
    }

    await db
      .prepare(
        `UPDATE maintenance_requests
         SET status = 'resolved',
             completion_notes = ?,
             resolution_notes = ?,
             completed_by_user_id = ?,
             resolved_at = ?,
             updated_at = ?
         WHERE id = ? AND business_id = ?`
      )
      .run(completionNotes, completionNotes, params.actorUserId, now, now, params.requestId, params.businessId);

    if (existing.room_id) {
      const otherOpen = (await db
        .prepare(
          `SELECT id FROM maintenance_requests
           WHERE business_id = ? AND room_id = ? AND id != ?
             AND status IN ('open', 'in_progress') AND approval_status != 'rejected'
           LIMIT 1`
        )
        .get(params.businessId, String(existing.room_id), params.requestId)) as { id: string } | undefined;
      if (!otherOpen) {
        await db
          .prepare(`UPDATE rooms SET status = 'available', housekeeping_status = 'clean' WHERE id = ? AND business_id = ? AND status = 'maintenance'`)
          .run(String(existing.room_id), params.businessId);
      }
    }

    await recordMaintenanceEvent(db, {
      businessId: params.businessId,
      branchId,
      maintenanceRequestId: params.requestId,
      eventType: 'completed',
      actorUserId: params.actorUserId,
      actorName: params.actorName,
      actorRole: params.actorRole,
      summary: `Maintenance completed on ${ticketRef}. Spent ${actualSpent} of ${approvedBudget}. Notes: ${completionNotes}`,
      details: { completionNotes, actualCostSpent: actualSpent, approvedBudget },
    });

    await recordAuditLog(db, {
      businessId: params.businessId,
      branchId,
      departmentId: existing.department_id ? String(existing.department_id) : null,
      actorUserId: params.actorUserId,
      actorName: params.actorName,
      action: 'maintenance_completed',
      entityType: 'maintenance_request',
      entityId: params.requestId,
      previousValue: { status: existing.status },
      newValue: { status: 'resolved', completionNotes, actualCostSpent: actualSpent, approvedBudget },
    });

    const ceo = await getBusinessCeoRecipient(db, params.businessId);
    if (ceo) {
      await createNotification(db, {
        businessId: params.businessId,
        recipientUserId: ceo.userId,
        recipientRole: 'ceo',
        category: 'maintenance_completed',
        title: `Maintenance Completed: ${ticketRef}`,
        message: `${params.actorName} completed ${ticketRef}. Actual spent: ${actualSpent} / Approved budget: ${approvedBudget}.`,
        linkUrl: '/ceo?tab=maintenance',
      });
    }

    return { ok: true, id: params.requestId, status: 'resolved' };
  }

  throw new DomainError(`Unsupported maintenance action "${act}".`, 400);
}

export async function notifyManagersOfCeoMaintenanceUrgentAction(
  db: DbClient,
  businessId: string,
  title: string,
  message: string
) {
  await notifyManagement(db, businessId, {
    category: 'maintenance',
    title,
    message,
    linkUrl: '/manager?tab=maintenance',
  });
}
