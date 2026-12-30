import { NextRequest, NextResponse } from 'next/server';
import { withTenantTransaction } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  assertNotCeoOperationalWrite,
  buildSqlBranchFilter,
  hasPermission,
  requireManagementSession,
  requireSession,
  resolveScopedBranchFilter,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import {
  attachMaintenanceFileMetadata,
  createMaintenanceRequest,
  listMaintenanceRequestsForBusiness,
  MaintenanceAttachmentType,
  managerUpdateMaintenanceRequest,
} from '@/lib/domain/maintenance';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { storeValidatedMaintenanceAttachment } from '@/lib/storage/media';
import { checkRequestRateLimit } from '@/lib/utils/rate-limit';
import {
  assertFormDataTotalWithinLimit,
  assertMultipartPayloadWithinLimit,
  assertUploadedFilesWithinLimits,
  DomainError,
  handleApiError,
  MAX_FILE_UPLOAD_BYTES,
  MAX_FILE_UPLOAD_LABEL,
  parseBoundedJson,
} from '@/lib/utils/format';

function assertManagerMaintenanceAccess(session: ReturnType<typeof requireManagementSession>) {
  if (
    !hasPermission(session, PERMISSIONS.HOUSEKEEPING_MANAGE) &&
    !hasPermission(session, PERMISSIONS.ROOMS_MANAGE) &&
    !hasPermission(session, PERMISSIONS.PROCUREMENT_MANAGE) &&
    !hasPermission(session, PERMISSIONS.EXPENSES_RECORD) &&
    !hasPermission(session, PERMISSIONS.REPORTS_EXECUTIVE)
  ) {
    throw new DomainError('Maintenance management permission is required.', 403, 'FORBIDDEN_PERMISSION');
  }
}

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    assertManagerMaintenanceAccess(session);

    const { searchParams } = new URL(req.url);
    const branchId = searchParams.get('branchId') || null;
    const approvalStatus = searchParams.get('approvalStatus') || null;
    const status = searchParams.get('status') || null;
    const urgency = searchParams.get('urgency') || null;

    const payload = await withTenantTransaction(session.businessId, async (tx) => {
      const scope = await resolveScopedBranchFilter(session, branchId, 'view maintenance requests', { tx });
      const allowedBranchIds = scope.allBranches ? null : scope.branchIds;

      const fB = buildSqlBranchFilter('id', scope);
      const fDept = buildSqlBranchFilter('branch_id', scope);

      const [result, branches, departments, rooms] = await Promise.all([
        listMaintenanceRequestsForBusiness(tx, {
          businessId: session.businessId,
          allowedBranchIds,
          branchId,
          approvalStatus,
          status,
          urgency,
        }),
        tx
          .prepare(
            `SELECT id, name, code, status, is_active
             FROM branches
             WHERE business_id = ? ${fB.clause} AND COALESCE(status, 'active') != 'archived'
             ORDER BY is_primary DESC, name ASC`
          )
          .all(session.businessId, ...fB.args),
        tx
          .prepare(
            `SELECT id, branch_id, name, type
             FROM departments
             WHERE business_id = ? ${fDept.clause} AND is_active = 1
             ORDER BY name ASC`
          )
          .all(session.businessId, ...fDept.args),
        tx
          .prepare(
            `SELECT id, branch_id, room_number, status
             FROM rooms
             WHERE business_id = ? ${fDept.clause} AND is_active = 1
             ORDER BY room_number ASC`
          )
          .all(session.businessId, ...fDept.args),
      ]);

      return {
        ...result,
        branches,
        departments,
        rooms,
      };
    });

    return NextResponse.json(payload);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    if (!(await checkRequestRateLimit(req, 'mnt_create', 40, 60_000)).allowed) {
      return NextResponse.json({ error: 'Too many maintenance submissions. Please wait a minute.' }, { status: 429 });
    }

    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    assertManagerMaintenanceAccess(session);

    await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      assertNotCeoOperationalWrite(
        session,
        'create maintenance requests or upload maintenance attachments (use CEO Maintenance Governance to review requests)'
      );
    });

    const contentType = (req.headers.get('content-type') || '').toLowerCase();
    let payload: Record<string, unknown> = {};
    const uploadedEntries: Array<{ file: File; attachmentType: MaintenanceAttachmentType; notes: string }> = [];

    if (contentType.includes('multipart/form-data')) {
      assertMultipartPayloadWithinLimit(req);
      const formData = await req.formData();
      payload = {
        action: formData.get('action') || 'create',
        requestId: formData.get('requestId') || '',
        branchId: formData.get('branchId') || '',
        departmentId: formData.get('departmentId') || '',
        roomId: formData.get('roomId') || '',
        assetType: formData.get('assetType') || 'general',
        equipmentName: formData.get('equipmentName') || '',
        title: formData.get('title') || '',
        description: formData.get('description') || '',
        urgency: formData.get('urgency') || 'normal',
        estimatedCost: formData.get('estimatedCost') || 0,
        vendorName: formData.get('vendorName') || '',
        quotationRef: formData.get('quotationRef') || '',
        assignedTo: formData.get('assignedTo') || '',
        attachmentType: formData.get('attachmentType') || 'photo',
        attachmentNotes: formData.get('attachmentNotes') || '',
        approvedBudget: formData.get('approvedBudget') ?? undefined,
        approvalStatus: formData.get('approvalStatus') ?? undefined,
      };
      const defaultType = String(formData.get('attachmentType') || 'photo') as MaintenanceAttachmentType;
      const attNotes = String(formData.get('attachmentNotes') || '');
      for (const entry of formData.getAll('files')) {
        if (entry instanceof File && entry.size > 0) {
          uploadedEntries.push({ file: entry, attachmentType: defaultType, notes: attNotes });
        }
      }
      const single = formData.get('file');
      if (single instanceof File && single.size > 0) {
        uploadedEntries.push({ file: single, attachmentType: defaultType, notes: attNotes });
      }
      const quotationFile = formData.get('quotationFile');
      if (quotationFile instanceof File && quotationFile.size > 0) {
        uploadedEntries.push({ file: quotationFile, attachmentType: 'quotation', notes: attNotes || 'Vendor quotation' });
      }
      if (uploadedEntries.some((entry) => String(entry.attachmentType).toLowerCase() === 'video' || entry.file.type.toLowerCase().startsWith('video/'))) {
        return NextResponse.json(
          {
            error: `Video uploads are disabled for maintenance requests. Attach PNG, JPEG, or WebP images or PDF documents up to ${MAX_FILE_UPLOAD_LABEL}.`,
            code: 'VIDEO_UPLOADS_DISABLED',
          },
          { status: 400 }
        );
      }
      if (uploadedEntries.length > 0) {
        assertUploadedFilesWithinLimits(
          uploadedEntries.map((e) => ({ size: e.file.size, name: e.file.name })),
          MAX_FILE_UPLOAD_BYTES
        );
      }
      assertFormDataTotalWithinLimit(formData);
    } else {
      payload = await parseBoundedJson<Record<string, unknown>>(req, 32 * 1024);
    }

    const action = String(payload.action || 'create');
    if (
      ['approve', 'reject', 'request_info', 'approve_budget_revision', 'reject_budget_revision'].includes(action) ||
      payload.approvedBudget !== undefined ||
      payload.approved_budget !== undefined ||
      payload.approvalStatus !== undefined ||
      payload.approval_status !== undefined
    ) {
      return NextResponse.json(
        {
          error: 'Forbidden: Only the verified Business Owner / CEO can approve maintenance requests or authorize budgets.',
          code: 'FORBIDDEN_CEO_ONLY',
        },
        { status: 403 }
      );
    }

    if (action === 'upload_attachment') {
      const requestId = String(payload.requestId || '').trim();
      if (!requestId) {
        return NextResponse.json({ error: 'requestId is required' }, { status: 400 });
      }
      if (uploadedEntries.length === 0) {
        return NextResponse.json({ error: `At least one photo, quotation, or PDF document (max ${MAX_FILE_UPLOAD_LABEL}) is required.` }, { status: 400 });
      }
      const existingReq = await withTenantTransaction(session.businessId, async (tx) => {
        const row = (await tx
          .prepare(`SELECT id, branch_id FROM maintenance_requests WHERE id = ? AND business_id = ? LIMIT 1`)
          .get(requestId, session.businessId)) as { id: string; branch_id: string } | undefined;
        if (row) {
          await assertBranchAccessOrAlert(session, row.branch_id, 'upload maintenance attachment', { tx });
        }
        return row;
      });
      if (!existingReq) {
        return NextResponse.json({ error: 'Maintenance request not found.' }, { status: 404 });
      }

      const storedFiles = await Promise.all(
        uploadedEntries.map(async (item) => {
          const bytes = Buffer.from(await item.file.arrayBuffer());
          const saved = await storeValidatedMaintenanceAttachment({
            bytes,
            declaredMime: item.file.type,
            businessId: session.businessId,
            userId: session.userId,
          });
          return { ...saved, originalName: item.file.name || saved.filename, attachmentType: item.attachmentType, notes: item.notes };
        })
      );

      const attached = await withTenantTransaction(session.businessId, async (tx) => {
        const results = [];
        for (const sf of storedFiles) {
          const att = await attachMaintenanceFileMetadata(tx, {
            businessId: session.businessId,
            requestId,
            attachmentType: sf.attachmentType,
            fileName: sf.originalName,
            mimeType: sf.mimeType,
            fileSizeBytes: sf.sizeBytes,
            storageProvider: sf.provider,
            storagePath: sf.storagePath,
            urlOrKey: sf.filename,
            uploadedByUserId: session.userId,
            uploadedByName: session.fullName || session.role || 'Manager',
            uploadedByRole: session.role || 'manager',
            notes: sf.notes,
          });
          results.push(att);
        }
        return results;
      });

      return NextResponse.json({ ok: true, attachments: attached }, { status: 201 });
    }

    const branchId = String(payload.branchId || session.branchId || '').trim();
    await withTenantTransaction(session.businessId, (tx) =>
      assertBranchAccessOrAlert(session, branchId, 'create maintenance request', { tx })
    );

    const preStored = await Promise.all(
      uploadedEntries.map(async (item) => {
        const bytes = Buffer.from(await item.file.arrayBuffer());
        const saved = await storeValidatedMaintenanceAttachment({
          bytes,
          declaredMime: item.file.type,
          businessId: session.businessId,
          userId: session.userId,
        });
        return { ...saved, originalName: item.file.name || saved.filename, attachmentType: item.attachmentType, notes: item.notes };
      })
    );

    const created = await withTenantTransaction(session.businessId, async (tx) => {
      const reqRes = await createMaintenanceRequest(tx, {
        businessId: session.businessId,
        branchId,
        departmentId: payload.departmentId ? String(payload.departmentId) : null,
        roomId: payload.roomId ? String(payload.roomId) : null,
        assetType: payload.assetType ? String(payload.assetType) : undefined,
        equipmentName: payload.equipmentName ? String(payload.equipmentName) : '',
        title: String(payload.title || ''),
        description: String(payload.description || ''),
        urgency: payload.urgency ? String(payload.urgency) : 'normal',
        estimatedCost: Number(payload.estimatedCost || 0),
        vendorName: payload.vendorName ? String(payload.vendorName) : '',
        quotationRef: payload.quotationRef ? String(payload.quotationRef) : '',
        assignedTo: payload.assignedTo ? String(payload.assignedTo) : '',
        reportedByUserId: session.userId,
        reportedByName: session.fullName || session.role || 'Manager',
        reportedByRole: session.role || 'manager',
      });

      for (const sf of preStored) {
        await attachMaintenanceFileMetadata(tx, {
          businessId: session.businessId,
          requestId: reqRes.id,
          attachmentType: sf.attachmentType,
          fileName: sf.originalName,
          mimeType: sf.mimeType,
          fileSizeBytes: sf.sizeBytes,
          storageProvider: sf.provider,
          storagePath: sf.storagePath,
          urlOrKey: sf.filename,
          uploadedByUserId: session.userId,
          uploadedByName: session.fullName || session.role || 'Manager',
          uploadedByRole: session.role || 'manager',
          notes: sf.notes,
        });
      }

      return reqRes;
    });

    return NextResponse.json({ ok: true, ...created }, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    assertManagerMaintenanceAccess(session);

    await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      assertNotCeoOperationalWrite(
        session,
        'execute maintenance work or submit operational updates (use CEO Maintenance Governance to approve/reject requests)'
      );
    });

    const contentType = (req.headers.get('content-type') || '').toLowerCase();
    let payload: Record<string, unknown> = {};
    const uploadedEntries: Array<{ file: File; attachmentType: MaintenanceAttachmentType; notes: string }> = [];

    if (contentType.includes('multipart/form-data')) {
      assertMultipartPayloadWithinLimit(req);
      const formData = await req.formData();
      formData.forEach((v, k) => {
        if (typeof v === 'string') payload[k] = v;
      });
      const defaultType = String(formData.get('attachmentType') || 'document') as MaintenanceAttachmentType;
      const attNotes = String(formData.get('attachmentNotes') || '');
      for (const entry of formData.getAll('files')) {
        if (entry instanceof File && entry.size > 0) {
          uploadedEntries.push({ file: entry, attachmentType: defaultType, notes: attNotes });
        }
      }
      const single = formData.get('file');
      if (single instanceof File && single.size > 0) {
        uploadedEntries.push({ file: single, attachmentType: defaultType, notes: attNotes });
      }
      if (uploadedEntries.some((entry) => String(entry.attachmentType).toLowerCase() === 'video' || entry.file.type.toLowerCase().startsWith('video/'))) {
        return NextResponse.json(
          {
            error: `Video uploads are disabled for maintenance requests. Attach PNG, JPEG, or WebP images or PDF documents up to ${MAX_FILE_UPLOAD_LABEL}.`,
            code: 'VIDEO_UPLOADS_DISABLED',
          },
          { status: 400 }
        );
      }
      if (uploadedEntries.length > 0) {
        assertUploadedFilesWithinLimits(
          uploadedEntries.map((e) => ({ size: e.file.size, name: e.file.name })),
          MAX_FILE_UPLOAD_BYTES
        );
      }
      assertFormDataTotalWithinLimit(formData);
    } else {
      payload = await parseBoundedJson<Record<string, unknown>>(req, 32 * 1024);
    }

    const requestId = String(payload.id || payload.requestId || '').trim();
    const action = String(payload.action || '').trim();
    if (!requestId || !action) {
      return NextResponse.json({ error: 'Maintenance request id and action are required.' }, { status: 400 });
    }

    if (
      ['approve', 'reject', 'request_info', 'approve_budget_revision', 'reject_budget_revision'].includes(action) ||
      payload.approvedBudget !== undefined ||
      payload.approved_budget !== undefined ||
      payload.approvalStatus !== undefined ||
      payload.approval_status !== undefined
    ) {
      return NextResponse.json(
        {
          error: 'Forbidden: Only the verified Business Owner / CEO may approve maintenance requests or modify approved budgets.',
          code: 'FORBIDDEN_CEO_ONLY',
        },
        { status: 403 }
      );
    }

    const existing = await withTenantTransaction(session.businessId, async (tx) => {
      const row = (await tx
        .prepare(`SELECT id, branch_id FROM maintenance_requests WHERE id = ? AND business_id = ? LIMIT 1`)
        .get(requestId, session.businessId)) as { id: string; branch_id: string } | undefined;
      if (row) {
        await assertBranchAccessOrAlert(session, row.branch_id, `maintenance action (${action})`, { tx });
      }
      return row;
    });
    if (!existing) {
      return NextResponse.json({ error: 'Maintenance request not found.' }, { status: 404 });
    }

    const preStored = await Promise.all(
      uploadedEntries.map(async (item) => {
        const bytes = Buffer.from(await item.file.arrayBuffer());
        const saved = await storeValidatedMaintenanceAttachment({
          bytes,
          declaredMime: item.file.type,
          businessId: session.businessId,
          userId: session.userId,
        });
        return { ...saved, originalName: item.file.name || saved.filename, attachmentType: item.attachmentType, notes: item.notes };
      })
    );

    const res = await withTenantTransaction(session.businessId, async (tx) => {
      const updateResult = await managerUpdateMaintenanceRequest(tx, {
        businessId: session.businessId,
        requestId,
        action,
        actorUserId: session.userId,
        actorName: session.fullName || session.role || 'Manager',
        actorRole: session.role || 'manager',
        infoResponseNote: payload.infoResponseNote ? String(payload.infoResponseNote) : undefined,
        estimatedCost: payload.estimatedCost !== undefined ? Number(payload.estimatedCost) : undefined,
        vendorName: payload.vendorName ? String(payload.vendorName) : undefined,
        quotationRef: payload.quotationRef ? String(payload.quotationRef) : undefined,
        assignedTo: payload.assignedTo ? String(payload.assignedTo) : undefined,
        revisedBudgetRequested:
          payload.revisedBudgetRequested !== undefined ? Number(payload.revisedBudgetRequested) : undefined,
        revisedBudgetReason: payload.revisedBudgetReason ? String(payload.revisedBudgetReason) : undefined,
        expenseAmount: payload.expenseAmount !== undefined ? Number(payload.expenseAmount) : undefined,
        expenseDescription: payload.expenseDescription ? String(payload.expenseDescription) : undefined,
        expensePaymentMethod: payload.expensePaymentMethod ? String(payload.expensePaymentMethod) : undefined,
        expenseInvoiceRef: payload.expenseInvoiceRef ? String(payload.expenseInvoiceRef) : undefined,
        expenseDate: payload.expenseDate ? String(payload.expenseDate) : undefined,
        completionNotes: payload.completionNotes ? String(payload.completionNotes) : undefined,
        rawBody: payload,
      });

      for (const sf of preStored) {
        await attachMaintenanceFileMetadata(tx, {
          businessId: session.businessId,
          requestId,
          attachmentType: sf.attachmentType,
          fileName: sf.originalName,
          mimeType: sf.mimeType,
          fileSizeBytes: sf.sizeBytes,
          storageProvider: sf.provider,
          storagePath: sf.storagePath,
          urlOrKey: sf.filename,
          uploadedByUserId: session.userId,
          uploadedByName: session.fullName || session.role || 'Manager',
          uploadedByRole: session.role || 'manager',
          notes: sf.notes,
        });
      }

      return updateResult;
    });

    return NextResponse.json(res);
  } catch (err) {
    return handleApiError(err);
  }
}
