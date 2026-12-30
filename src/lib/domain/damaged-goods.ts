import type { DbClient } from '@/lib/db/client';
import { newId, nowIso } from '@/lib/db/client';
import { DomainError, generateRef, safeJsonParse } from '@/lib/utils/format';
import { createNotification, notifyManagement, recordAuditLog } from './audit';
import { recordStockMovement } from './inventory';
import { createLossPreventionAlert } from './loss-prevention';

export type DamageReason = 'damaged' | 'expired' | 'broken' | 'contaminated' | 'spoiled' | 'wastage';

export function normalizeDamagePhotos(businessId: string, rawUrls: unknown): string[] {
  if (!Array.isArray(rawUrls)) return [];
  const safeBiz = businessId.replace(/[^a-zA-Z0-9_-]/g, '');
  const clean: string[] = [];
  for (const item of rawUrls) {
    const raw = String(item || '').trim();
    if (!raw) continue;
    const lower = raw.toLowerCase();
    if (lower.startsWith('javascript:') || lower.startsWith('data:')) {
      throw new DomainError('Unsafe photo URL is rejected.', 400);
    }
    // Private signed upload URLs must match the same business
    if (raw.includes('biz=') && !raw.includes(`biz=${encodeURIComponent(safeBiz)}`) && !raw.includes(`biz=${safeBiz}`)) {
      throw new DomainError('Photo belongs to another business.', 403, 'FORBIDDEN_CROSS_TENANT_ASSET');
    }
    if (!clean.includes(raw)) clean.push(raw);
    if (clean.length >= 8) break;
  }
  return clean;
}

export async function submitDamagedGoodsReport(
  tx: DbClient,
  params: {
    businessId: string;
    branchId: string;
    departmentId?: string | null;
    productId: string;
    quantityDamaged: number;
    damageReason: DamageReason;
    description?: string;
    photoUrls?: unknown;
    reportDate?: string;
    reportedByUserId: string;
    reportedByName: string;
    clientTxId?: string | null;
  }
): Promise<{
  id: string;
  reportRef: string;
  status: 'pending';
  stockDeducted: false;
  originalQty: number;
  deduplicated?: boolean;
}> {
  const qty = Number(params.quantityDamaged);
  if (!Number.isFinite(qty) || qty <= 0) {
    throw new DomainError('Damaged quantity must be a positive number.', 400);
  }

  const allowedReasons: DamageReason[] = ['damaged', 'expired', 'broken', 'contaminated', 'spoiled', 'wastage'];
  if (!allowedReasons.includes(params.damageReason)) {
    throw new DomainError('Invalid damage or expiry reason.', 400);
  }

  if (params.clientTxId) {
    const existingSync = (await tx
      .prepare(`SELECT id, report_ref, original_qty FROM damaged_goods_reports WHERE business_id = ? AND client_tx_id = ? LIMIT 1`)
      .get(params.businessId, params.clientTxId)) as
      | { id: string; report_ref: string; original_qty: number }
      | undefined;
    if (existingSync) {
      return {
        id: existingSync.id,
        reportRef: existingSync.report_ref,
        status: 'pending',
        stockDeducted: false,
        originalQty: Number(existingSync.original_qty || 0),
        deduplicated: true,
      };
    }
  }

  const product = (await tx
    .prepare(
      `SELECT p.id, p.business_id, p.branch_id, p.department_id, p.name, p.unit, p.current_qty,
              COALESCE(pc.name, p.product_type, 'general') AS category_name
       FROM products p
       LEFT JOIN product_categories pc ON pc.id = p.category_id
       WHERE p.id = ? AND p.business_id = ?
       LIMIT 1`
    )
    .get(params.productId, params.businessId)) as
    | {
        id: string;
        business_id: string;
        branch_id: string;
        department_id: string;
        name: string;
        unit: string;
        current_qty: number;
        category_name: string;
      }
    | undefined;

  if (!product) {
    throw new DomainError('Product not found for this business.', 404);
  }
  if (String(product.branch_id) !== params.branchId) {
    throw new DomainError('Product belongs to another branch.', 403, 'FORBIDDEN_BRANCH');
  }
  if (params.departmentId && String(product.department_id) !== params.departmentId) {
    throw new DomainError('Product belongs to another department.', 403, 'FORBIDDEN_DEPARTMENT');
  }

  const originalQty = Number(product.current_qty || 0);
  if (qty > originalQty + 0.0001) {
    throw new DomainError(
      `Reported damaged quantity (${qty} ${product.unit}) exceeds available stock (${originalQty} ${product.unit}).`,
      400,
      'EXCEEDS_AVAILABLE_STOCK'
    );
  }

  const photos = normalizeDamagePhotos(params.businessId, params.photoUrls);
  const now = nowIso();
  const reportDate = (params.reportDate || now.slice(0, 10)).slice(0, 10);
  const id = newId('dmg');
  const reportRef = generateRef('DMG');

  await tx
    .prepare(
      `INSERT INTO damaged_goods_reports
       (id, report_ref, business_id, branch_id, department_id, product_id, product_name, product_category, unit,
        quantity_damaged, original_qty, damage_reason, description, photo_urls_json,
        reported_by_user_id, reported_by_name, report_date, status, client_tx_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`
    )
    .run(
      id,
      reportRef,
      params.businessId,
      product.branch_id,
      product.department_id,
      product.id,
      product.name,
      product.category_name,
      product.unit,
      qty,
      originalQty,
      params.damageReason,
      String(params.description || '').trim(),
      JSON.stringify(photos),
      params.reportedByUserId,
      params.reportedByName,
      reportDate,
      params.clientTxId || null,
      now,
      now
    );

  // Evaluate repeated damaged/expired submissions in last 24h cleanly
  const since = new Date(Date.now() - 86_400_000).toISOString();
  const recentCountRow = (await tx
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM damaged_goods_reports
       WHERE business_id = ? AND reported_by_user_id = ? AND created_at >= ?`
    )
    .get(params.businessId, params.reportedByUserId, since)) as { cnt: number } | undefined;
  if (Number(recentCountRow?.cnt || 0) >= 3) {
    await createLossPreventionAlert(tx, {
      businessId: params.businessId,
      branchId: product.branch_id,
      departmentId: product.department_id,
      employeeUserId: params.reportedByUserId,
      alertType: 'repeated_damaged_goods',
      riskLevel: 'high',
      explanation: `${params.reportedByName} submitted ${recentCountRow?.cnt} damaged/expired goods reports within 24 hours (${product.name}).`,
    });
  }

  await notifyManagement(tx, params.businessId, {
    category: 'damaged_goods',
    title: `Damaged / Expired Goods Report Pending CEO Review (${reportRef})`,
    message: `${params.reportedByName} reported ${qty} ${product.unit} of ${product.name} (${params.damageReason}). Inventory remains unchanged pending CEO approval.`,
    linkUrl: '/ceo?tab=damaged-goods',
  });

  await recordAuditLog(tx, {
    businessId: params.businessId,
    branchId: product.branch_id,
    departmentId: product.department_id,
    actorUserId: params.reportedByUserId,
    actorName: params.reportedByName,
    action: 'damaged_goods_reported',
    entityType: 'damaged_goods_report',
    entityId: id,
    newValue: {
      reportRef,
      productId: product.id,
      productName: product.name,
      quantityDamaged: qty,
      originalQty,
      damageReason: params.damageReason,
      status: 'pending',
    },
  });

  return {
    id,
    reportRef,
    status: 'pending',
    stockDeducted: false,
    originalQty,
  };
}

export async function listDamagedGoodsReports(
  tx: DbClient,
  params: {
    businessId: string;
    branchId?: string | null;
    departmentId?: string | null;
    status?: string | null;
    limit?: number;
  }
) {
  const conditions = ['dgr.business_id = ?'];
  const args: unknown[] = [params.businessId];
  if (params.branchId) {
    conditions.push('dgr.branch_id = ?');
    args.push(params.branchId);
  }
  if (params.departmentId) {
    conditions.push('dgr.department_id = ?');
    args.push(params.departmentId);
  }
  if (params.status) {
    conditions.push('dgr.status = ?');
    args.push(params.status);
  }

  const lim = Math.max(1, Math.min(200, Number(params.limit || 100)));
  const rawRows = (await tx
    .prepare(
      `SELECT dgr.*, br.name AS branch_name, d.name AS department_name, d.type AS department_type,
              p.current_qty AS current_product_qty, p.purchase_price AS product_unit_cost
       FROM damaged_goods_reports dgr
       JOIN branches br ON br.id = dgr.branch_id
       LEFT JOIN departments d ON d.id = dgr.department_id
       LEFT JOIN products p ON p.id = dgr.product_id
       WHERE ${conditions.join(' AND ')}
       ORDER BY CASE dgr.status WHEN 'pending' THEN 0 ELSE 1 END, dgr.created_at DESC
       LIMIT ?`
    )
    .all(...args, lim)) as Array<Record<string, unknown>>;

  const aggRow = (await tx
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS total_pending,
         COALESCE(SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END), 0) AS total_approved,
         COALESCE(SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END), 0) AS total_rejected,
         COALESCE(SUM(CASE WHEN status != 'rejected' THEN quantity_damaged ELSE 0 END), 0) AS total_affected_qty
       FROM damaged_goods_reports
       WHERE business_id = ?`
    )
    .get(params.businessId)) as Record<string, unknown> | undefined;

  const deptBreakdown = (await tx
    .prepare(
      `SELECT dgr.department_id, COALESCE(d.name, 'General Inventory') AS department_name,
              COUNT(*) AS report_count,
              COALESCE(SUM(CASE WHEN dgr.status = 'pending' THEN 1 ELSE 0 END), 0) AS pending_count,
              COALESCE(SUM(CASE WHEN dgr.status != 'rejected' THEN dgr.quantity_damaged ELSE 0 END), 0) AS total_qty
       FROM damaged_goods_reports dgr
       LEFT JOIN departments d ON d.id = dgr.department_id
       WHERE dgr.business_id = ?
       GROUP BY dgr.department_id, d.name
       ORDER BY report_count DESC`
    )
    .all(params.businessId)) as Array<Record<string, unknown>>;

  const reports = rawRows.map((r) => ({
    ...r,
    photos: safeJsonParse<string[]>(r.photo_urls_json, []),
  }));

  return {
    reports,
    summary: {
      totalPending: Number(aggRow?.total_pending || 0),
      totalApproved: Number(aggRow?.total_approved || 0),
      totalRejected: Number(aggRow?.total_rejected || 0),
      totalAffectedQuantity: Number(aggRow?.total_affected_qty || 0),
      departmentBreakdown: deptBreakdown,
    },
  };
}

export async function reviewDamagedGoodsReport(
  tx: DbClient,
  params: {
    businessId: string;
    reportId: string;
    decision: 'approved' | 'rejected';
    approvalComment?: string;
    ceoUserId: string;
    ceoName: string;
  }
) {
  const report = (await tx
    .prepare(
      `SELECT * FROM damaged_goods_reports
       WHERE id = ? AND business_id = ?${tx.dialect === 'postgres' ? ' FOR UPDATE' : ''}`
    )
    .get(params.reportId, params.businessId)) as Record<string, unknown> | undefined;

  if (!report) {
    throw new DomainError('Damaged goods report not found.', 404);
  }
  if (String(report.status) !== 'pending') {
    throw new DomainError(
      `Damaged goods report ${String(report.report_ref)} has already been ${String(report.status)}.`,
      409,
      'ALREADY_REVIEWED'
    );
  }

  const now = nowIso();
  const comment = String(params.approvalComment || '').trim();
  if (params.decision === 'rejected' && !comment) {
    throw new DomainError('An approval/rejection comment is required when rejecting a report.', 400);
  }

  let stockMovementId: string | null = null;
  let adjustedQty: number | null = null;

  if (params.decision === 'approved') {
    const reason = String(report.damage_reason);
    const movementType =
      reason === 'expired' ? 'expired' : reason === 'wastage' ? 'wastage' : 'damaged';

    const deduction = await recordStockMovement(tx, {
      businessId: params.businessId,
      branchId: String(report.branch_id),
      departmentId: String(report.department_id || ''),
      productId: String(report.product_id),
      movementType,
      quantityDelta: -Math.abs(Number(report.quantity_damaged)),
      reason: `CEO approved damaged/expired goods report ${String(report.report_ref)}: ${comment || reason}`,
      referenceType: 'damaged_goods_report',
      referenceId: String(report.id),
      performedByUserId: String(report.reported_by_user_id),
      performedByName: String(report.reported_by_name),
      approvedByUserId: params.ceoUserId,
      clientTxId: `dmg-approve-${String(report.id)}`,
    });

    stockMovementId = deduction.movementId;
    adjustedQty = deduction.newQty;
  }

  const updateRes = await tx
    .prepare(
      `UPDATE damaged_goods_reports
       SET status = ?,
           reviewed_by_user_id = ?,
           reviewed_by_name = ?,
           reviewed_at = ?,
           approval_comment = ?,
           stock_movement_id = COALESCE(?, stock_movement_id),
           adjusted_qty = COALESCE(?, adjusted_qty),
           updated_at = ?
       WHERE id = ? AND business_id = ? AND status = 'pending'`
    )
    .run(
      params.decision,
      params.ceoUserId,
      params.ceoName,
      now,
      comment,
      stockMovementId,
      adjustedQty,
      now,
      params.reportId,
      params.businessId
    );

  if (updateRes.changes === 0) {
    throw new DomainError('Damaged goods report was already processed concurrently.', 409, 'ALREADY_REVIEWED');
  }

  await createNotification(tx, {
    businessId: params.businessId,
    recipientUserId: String(report.reported_by_user_id),
    recipientRole: 'staff',
    category: 'damaged_goods',
    title: `Damaged Goods Report ${params.decision === 'approved' ? 'Approved' : 'Rejected'} (${String(report.report_ref)})`,
    message:
      params.decision === 'approved'
        ? `CEO ${params.ceoName} approved your report for ${String(report.quantity_damaged)} ${String(report.unit)} of ${String(report.product_name)}. Stock updated cleanly.`
        : `CEO ${params.ceoName} rejected report ${String(report.report_ref)}: ${comment}`,
  });

  await recordAuditLog(tx, {
    businessId: params.businessId,
    branchId: String(report.branch_id),
    departmentId: report.department_id ? String(report.department_id) : null,
    actorUserId: params.ceoUserId,
    actorName: params.ceoName,
    action: params.decision === 'approved' ? 'damaged_goods_approved' : 'damaged_goods_rejected',
    entityType: 'damaged_goods_report',
    entityId: params.reportId,
    previousValue: {
      status: 'pending',
      originalQty: report.original_qty,
      quantityDamaged: report.quantity_damaged,
    },
    newValue: {
      status: params.decision,
      approvalComment: comment,
      stockMovementId,
      adjustedQty,
    },
  });

  return {
    ok: true,
    id: params.reportId,
    reportRef: String(report.report_ref),
    status: params.decision,
    originalQty: Number(report.original_qty || 0),
    adjustedQty,
    stockMovementId,
  };
}
