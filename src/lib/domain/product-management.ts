import type { DbClient } from '@/lib/db/client';
import { newId, nowIso } from '@/lib/db/client';
import { recordAuditLog } from '@/lib/domain/audit';
import { DomainError } from '@/lib/utils/format';

function getTrustedSupabasePublicOrigins(): Set<string> {
  const origins = new Set<string>(['https://jrrkaausdithhswlwbtt.supabase.co']);
  const configured = (process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim();
  if (configured) {
    try {
      const parsed = new URL(configured);
      if (parsed.protocol === 'https:') {
        origins.add(parsed.origin.toLowerCase());
      }
    } catch {
      // ignore malformed env URL
    }
  }
  const extra = (process.env.TRUSTED_SUPABASE_STORAGE_ORIGINS || '').trim();
  if (extra) {
    for (const part of extra.split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      try {
        const parsed = new URL(trimmed);
        if (parsed.protocol === 'https:') {
          origins.add(parsed.origin.toLowerCase());
        }
      } catch {
        // ignore invalid origin entry
      }
    }
  }
  return origins;
}

function getTrustedPublicAssetBuckets(): Set<string> {
  const buckets = new Set<string>(['business-assets-public']);
  const b1 = (process.env.BUSINESS_ASSETS_STORAGE_BUCKET || '').trim();
  const b2 = (process.env.PUBLIC_ASSETS_STORAGE_BUCKET || '').trim();
  if (b1) buckets.add(b1);
  if (b2) buckets.add(b2);
  return buckets;
}

export function isTrustedRoomImageUrl(rawUrl: string): boolean {
  const raw = rawUrl.trim();
  if (!raw || raw.includes('..') || raw.includes('\\') || /[\r\n\0]/.test(raw)) {
    return false;
  }

  // Relative uploaded business asset paths (non-private PNG/JPEG/WebP only)
  if (/^\/api\/uploads\/[a-zA-Z0-9_-]+\.(png|jpg|jpeg|webp)$/i.test(raw)) {
    return true;
  }

  // Built-in local hospitality SVG/image placeholders under /images/
  if (/^\/images\/[a-zA-Z0-9_/-]+\.(svg|png|jpg|jpeg|webp)$/i.test(raw)) {
    return true;
  }

  // Strict allowlist for trusted Supabase Storage public asset bucket URLs
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    return false;
  }
  if (!getTrustedSupabasePublicOrigins().has(parsed.origin.toLowerCase())) {
    return false;
  }

  const storageMatch = parsed.pathname.match(/^\/storage\/v1\/object\/public\/([^/]+)\/(.+)$/);
  if (!storageMatch) {
    return false;
  }
  let bucket = '';
  let objectKey = '';
  try {
    bucket = decodeURIComponent(storageMatch[1] || '');
    objectKey = decodeURIComponent(storageMatch[2] || '');
  } catch {
    return false;
  }
  if (!getTrustedPublicAssetBuckets().has(bucket)) {
    return false;
  }
  if (!objectKey || objectKey.includes('..') || objectKey.includes('\\')) {
    return false;
  }
  return /^[a-zA-Z0-9/_-]+\.(png|jpg|jpeg|webp)$/i.test(objectKey);
}

/**
 * Validates room photograph URLs cleanly for tenant isolation, trusted origins & XSS/private-leak safety.
 */
export function normalizeAndValidateRoomImages(
  businessId: string,
  rawImages: unknown,
  preferredPrimaryUrl?: unknown
): { images: string[]; primaryImageUrl: string } {
  if (rawImages === undefined || rawImages === null) {
    return { images: [], primaryImageUrl: '' };
  }
  if (!Array.isArray(rawImages)) {
    throw new DomainError('Room photographs must be provided as a list of URLs.', 400, 'INVALID_ROOM_IMAGES');
  }
  if (rawImages.length > 12) {
    throw new DomainError('A maximum of 12 photographs is permitted per room.', 400, 'TOO_MANY_ROOM_IMAGES');
  }

  const safeBiz = businessId.replace(/[^a-zA-Z0-9_-]/g, '');
  const normalized: string[] = [];
  const seen = new Set<string>();

  for (const item of rawImages) {
    const raw = String(item || '').trim();
    if (!raw) continue;
    const lower = raw.toLowerCase();

    if (
      lower.startsWith('javascript:') ||
      lower.startsWith('data:') ||
      lower.startsWith('vbscript:') ||
      lower.startsWith('file:') ||
      lower.startsWith('blob:') ||
      lower.includes('private=1') ||
      lower.includes('guest-ids-private') ||
      lower.includes('private-docs') ||
      lower.includes('tenant-private/')
    ) {
      throw new DomainError('Private documents or unsafe URLs cannot be attached as room photographs.', 403, 'UNSAFE_ROOM_IMAGE_URL');
    }

    // Prevent referencing another tenant's uploaded asset (rooms-<otherBiz>-... or <otherBiz>-...)
    const tenantPrefixMatch = raw.match(/(?:^|\/)(?:rooms-)?(biz_[a-zA-Z0-9_-]+)-[a-f0-9]+\./i);
    if (tenantPrefixMatch && tenantPrefixMatch[1] && tenantPrefixMatch[1] !== safeBiz) {
      throw new DomainError(
        'Room image belongs to another business and cannot be attached.',
        403,
        'FORBIDDEN_CROSS_TENANT_ASSET'
      );
    }

    if (!isTrustedRoomImageUrl(raw)) {
      throw new DomainError(
        'Room photograph must use a trusted application upload or verified Supabase Storage public asset URL.',
        400,
        'UNTRUSTED_ROOM_IMAGE_ORIGIN'
      );
    }

    if (!seen.has(raw)) {
      seen.add(raw);
      normalized.push(raw);
    }
  }

  const pref = typeof preferredPrimaryUrl === 'string' ? preferredPrimaryUrl.trim() : '';
  if (pref && normalized.includes(pref)) {
    const reordered = [pref, ...normalized.filter((u) => u !== pref)];
    return { images: reordered, primaryImageUrl: pref };
  }

  return { images: normalized, primaryImageUrl: normalized[0] || '' };
}

export function normalizeRoomFacilities(rawFacilities: unknown): string[] {
  if (!Array.isArray(rawFacilities)) return [];
  return Array.from(
    new Set(
      rawFacilities
        .map((f) => String(f || '').trim())
        .filter((f) => f.length > 0 && f.length <= 60)
    )
  ).slice(0, 24);
}

export interface ProductHistoryCounts {
  orderItems: number;
  stockMovements: number;
  purchaseOrderItems: number;
  recipesAsIngredient: number;
  damagedGoodsReports: number;
  hasAnyHistory: boolean;
}

export async function inspectProductHistory(
  db: DbClient,
  businessId: string,
  productId: string
): Promise<ProductHistoryCounts> {
  const [ordCnt, stkCnt, poCnt, rcpCnt, dmgCnt] = await Promise.all([
    db
      .prepare(`SELECT COUNT(*) AS cnt FROM order_items WHERE product_id = ?`)
      .get(productId) as Promise<{ cnt: number } | undefined>,
    db
      .prepare(`SELECT COUNT(*) AS cnt FROM stock_movements WHERE business_id = ? AND product_id = ?`)
      .get(businessId, productId) as Promise<{ cnt: number } | undefined>,
    db
      .prepare(`SELECT COUNT(*) AS cnt FROM purchase_order_items WHERE product_id = ?`)
      .get(productId) as Promise<{ cnt: number } | undefined>,
    db
      .prepare(`SELECT COUNT(*) AS cnt FROM recipes WHERE business_id = ? AND ingredient_product_id = ?`)
      .get(businessId, productId) as Promise<{ cnt: number } | undefined>,
    db
      .prepare(`SELECT COUNT(*) AS cnt FROM damaged_goods_reports WHERE business_id = ? AND product_id = ?`)
      .get(businessId, productId)
      .catch(() => ({ cnt: 0 })) as Promise<{ cnt: number } | undefined>,
  ]);

  const orderItems = Number(ordCnt?.cnt || 0);
  const stockMovements = Number(stkCnt?.cnt || 0);
  const purchaseOrderItems = Number(poCnt?.cnt || 0);
  const recipesAsIngredient = Number(rcpCnt?.cnt || 0);
  const damagedGoodsReports = Number(dmgCnt?.cnt || 0);

  return {
    orderItems,
    stockMovements,
    purchaseOrderItems,
    recipesAsIngredient,
    damagedGoodsReports,
    hasAnyHistory:
      orderItems > 0 ||
      stockMovements > 0 ||
      purchaseOrderItems > 0 ||
      recipesAsIngredient > 0 ||
      damagedGoodsReports > 0,
  };
}

export async function removeArchiveOrReassignProduct(
  tx: DbClient,
  params: {
    businessId: string;
    productId: string;
    mode: 'remove_from_department' | 'archive' | 'delete' | 'restore' | 'reassign_department';
    targetDepartmentId?: string | null;
    targetCategoryId?: string | null;
    reason?: string;
    actorUserId: string;
    actorName: string;
  }
) {
  const existing = (await tx
    .prepare(
      `SELECT p.*, d.name AS department_name, d.type AS department_type
       FROM products p
       JOIN departments d ON d.id = p.department_id
       WHERE p.id = ? AND p.business_id = ?
       LIMIT 1`
    )
    .get(params.productId, params.businessId)) as Record<string, unknown> | undefined;

  if (!existing) {
    throw new DomainError('Product or menu item not found for this business.', 404);
  }

  const now = nowIso();
  const reason = (params.reason || '').trim();

  if (params.mode === 'reassign_department') {
    const targetDeptId = String(params.targetDepartmentId || '').trim();
    if (!targetDeptId) {
      throw new DomainError('Target department is required to reassign this item.', 400);
    }
    const targetDept = (await tx
      .prepare(`SELECT id, branch_id, name, type, status FROM departments WHERE id = ? AND business_id = ? LIMIT 1`)
      .get(targetDeptId, params.businessId)) as
      | { id: string; branch_id: string; name: string; type: string; status: string }
      | undefined;
    if (!targetDept || targetDept.status !== 'active') {
      throw new DomainError('Target active department not found.', 404);
    }
    if (String(targetDept.branch_id) !== String(existing.branch_id)) {
      throw new DomainError(
        'Cannot move item across branches via department reassignment. Archive it and recreate in the target branch.',
        400,
        'BRANCH_MISMATCH'
      );
    }

    let nextCatId = params.targetCategoryId ? String(params.targetCategoryId).trim() : null;
    if (!nextCatId) {
      const catRec = (await tx
        .prepare(`SELECT id FROM product_categories WHERE business_id = ? AND department_id = ? LIMIT 1`)
        .get(params.businessId, targetDept.id)) as { id: string } | undefined;
      nextCatId = catRec?.id ?? null;
    }

    await tx
      .prepare(
        `UPDATE products
         SET department_id = ?, category_id = COALESCE(?, category_id), updated_at = ?
         WHERE id = ? AND business_id = ?`
      )
      .run(targetDept.id, nextCatId, now, params.productId, params.businessId);

    await recordAuditLog(tx, {
      businessId: params.businessId,
      branchId: String(existing.branch_id),
      departmentId: targetDept.id,
      actorUserId: params.actorUserId,
      actorName: params.actorName,
      action: 'product_department_reassigned',
      entityType: 'product',
      entityId: params.productId,
      previousValue: {
        departmentId: existing.department_id,
        departmentName: existing.department_name,
      },
      newValue: {
        departmentId: targetDept.id,
        departmentName: targetDept.name,
        reason,
      },
    });

    return {
      ok: true,
      actionTaken: 'reassigned',
      departmentId: targetDept.id,
      departmentName: targetDept.name,
      globalCataloguePreserved: true,
    };
  }

  if (params.mode === 'restore') {
    await tx
      .prepare(
        `UPDATE products
         SET is_active = 1, is_available = 1, sold_out_manual = 0, updated_at = ?
         WHERE id = ? AND business_id = ?`
      )
      .run(now, params.productId, params.businessId);

    await recordAuditLog(tx, {
      businessId: params.businessId,
      branchId: String(existing.branch_id),
      departmentId: String(existing.department_id),
      actorUserId: params.actorUserId,
      actorName: params.actorName,
      action: 'product_restored',
      entityType: 'product',
      entityId: params.productId,
      newValue: { name: existing.name, isActive: 1, reason },
    });

    return {
      ok: true,
      actionTaken: 'restored',
      globalCataloguePreserved: true,
    };
  }

  const history = await inspectProductHistory(tx, params.businessId, params.productId);

  if (params.mode === 'delete') {
    if (history.hasAnyHistory) {
      throw new DomainError(
        'This item has existing orders, stock movements, purchase orders, or damage history and cannot be permanently deleted. Archive or remove it from the department menu instead to preserve financial and audit history.',
        409,
        'HISTORICAL_RECORDS_EXIST'
      );
    }

    await tx
      .prepare(`DELETE FROM special_menu_override_items WHERE product_id = ? AND business_id = ?`)
      .run(params.productId, params.businessId);
    await tx
      .prepare(`DELETE FROM menu_schedules WHERE product_id = ? AND business_id = ?`)
      .run(params.productId, params.businessId);
    await tx
      .prepare(`DELETE FROM recipes WHERE product_id = ? AND business_id = ?`)
      .run(params.productId, params.businessId);
    await tx
      .prepare(`DELETE FROM products WHERE id = ? AND business_id = ?`)
      .run(params.productId, params.businessId);

    await recordAuditLog(tx, {
      businessId: params.businessId,
      branchId: String(existing.branch_id),
      departmentId: String(existing.department_id),
      actorUserId: params.actorUserId,
      actorName: params.actorName,
      action: 'product_permanently_deleted',
      entityType: 'product',
      entityId: params.productId,
      previousValue: {
        name: existing.name,
        departmentId: existing.department_id,
        departmentName: existing.department_name,
        globalCatalogueId: existing.global_catalogue_id || '',
      },
      newValue: { reason, globalCataloguePreserved: true },
    });

    return {
      ok: true,
      actionTaken: 'deleted',
      history,
      globalCataloguePreserved: true,
    };
  }

  // Safe removal from department / archive (preserves global_food_catalogue & historical records)
  await tx
    .prepare(
      `UPDATE products
       SET is_active = 0, is_available = 0, sold_out_manual = 1, sold_out_reason = ?,
           availability_updated_by = ?, availability_updated_at = ?, updated_at = ?
       WHERE id = ? AND business_id = ?`
    )
    .run(
      reason || (params.mode === 'remove_from_department' ? 'Removed from department menu' : 'Archived'),
      params.actorUserId,
      now,
      now,
      params.productId,
      params.businessId
    );

  await tx
    .prepare(`UPDATE menu_schedules SET is_active = 0, updated_at = ? WHERE product_id = ? AND business_id = ?`)
    .run(now, params.productId, params.businessId);
  await tx
    .prepare(`DELETE FROM special_menu_override_items WHERE product_id = ? AND business_id = ?`)
    .run(params.productId, params.businessId);

  await recordAuditLog(tx, {
    businessId: params.businessId,
    branchId: String(existing.branch_id),
    departmentId: String(existing.department_id),
    actorUserId: params.actorUserId,
    actorName: params.actorName,
    action: params.mode === 'remove_from_department' ? 'product_removed_from_department' : 'product_archived',
    entityType: 'product',
    entityId: params.productId,
    previousValue: {
      name: existing.name,
      departmentId: existing.department_id,
      departmentName: existing.department_name,
      isActive: existing.is_active,
    },
    newValue: {
      isActive: 0,
      historyPreserved: history.hasAnyHistory,
      reason,
      globalCataloguePreserved: true,
    },
  });

  return {
    ok: true,
    actionTaken: 'archived',
    history,
    globalCataloguePreserved: true,
  };
}
