import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId, withTenantTransaction } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  assertNotCeoOperationalWrite,
  buildSqlBranchFilter,
  requireManagementSession,
  requirePermission,
  requireSession,
  resolveScopedBranchFilter,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { recordAuditLog } from '@/lib/domain/audit';
import { assertBranchOperational } from '@/lib/domain/branches';
import {
  normalizeAndValidateRoomImages,
  normalizeRoomFacilities,
  removeArchiveOrReassignProduct,
} from '@/lib/domain/product-management';
import { getPlatformDomainConfig } from '@/lib/domain/qr';
import { recordStockMovement } from '@/lib/domain/inventory';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError, parseBoundedJson, safeJsonParse } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    const { searchParams } = new URL(req.url);
    const branchId = searchParams.get('branchId') || null;
    const db = await getDb();
    const domainConfig = await getPlatformDomainConfig(db);

    const payload = await withTenantTransaction(session.businessId, async (tx) => {
      const scope = await resolveScopedBranchFilter(session, branchId, 'view branch products and inventory', { tx });
      const fP = buildSqlBranchFilter('p.branch_id', scope);
      const fD = buildSqlBranchFilter('d.branch_id', scope);
      const fRc = buildSqlBranchFilter('branch_id', scope);
      const fRm = buildSqlBranchFilter('rm.branch_id', scope);
      const fT = buildSqlBranchFilter('t.branch_id', scope);

      const limitParam = searchParams.get('limit');
      const offsetParam = searchParams.get('offset');
      const hasPagination = limitParam !== null || offsetParam !== null;
      const limitVal = Math.max(1, Math.min(200, Number(limitParam || 100)));
      const offsetVal = Math.max(0, Number(offsetParam || 0));
      const limitSql = hasPagination ? `LIMIT ? OFFSET ?` : '';
      const limitArgs = hasPagination ? [limitVal, offsetVal] : [];

      const products = await tx
        .prepare(
          `SELECT p.*, d.name AS department_name, d.type AS department_type, b.name AS branch_name, s.name AS supplier_name,
                  pc.name AS category_name,
                  COALESCE(u_pc.full_name, u_dc.full_name, 'Unassigned') AS custodian_name
           FROM products p
           JOIN departments d ON d.id = p.department_id
           JOIN branches b ON b.id = p.branch_id
           LEFT JOIN product_categories pc ON pc.id = p.category_id
           LEFT JOIN suppliers s ON s.id = p.supplier_id
           LEFT JOIN users u_pc ON u_pc.id = p.custodian_user_id
           LEFT JOIN users u_dc ON u_dc.id = d.custodian_user_id
           WHERE p.business_id = ? ${fP.clause}
           ORDER BY p.is_active DESC, d.name ASC, p.name ASC
           ${limitSql}`
        )
        .all(session.businessId, ...fP.args, ...limitArgs);

      const productCategories = await tx
        .prepare(
          `SELECT pc.*, d.name AS department_name, d.type AS department_type
           FROM product_categories pc
           JOIN departments d ON d.id = pc.department_id
           WHERE pc.business_id = ? ${fD.clause}
           ORDER BY pc.name ASC`
        )
        .all(session.businessId, ...fD.args);

      const recipes = await tx
        .prepare(
          `SELECT r.*, prod.name AS product_name, ing.name AS ingredient_name, ing.unit AS ingredient_stock_unit
           FROM recipes r
           JOIN products prod ON prod.id = r.product_id
           JOIN products ing ON ing.id = r.ingredient_product_id
           WHERE r.business_id = ? ${buildSqlBranchFilter('prod.branch_id', scope).clause}`
        )
        .all(session.businessId, ...buildSqlBranchFilter('prod.branch_id', scope).args);

      const roomCategories = await tx
        .prepare(`SELECT * FROM room_categories WHERE business_id = ? ${fRc.clause}`)
        .all(session.businessId, ...fRc.args);

      const roomsRaw = (await tx
        .prepare(
          `SELECT rm.*, rc.name AS category_name, rc.max_occupancy AS category_max_occupancy,
                  rc.bed_type AS category_bed_type, rc.amenities_json AS category_amenities_json,
                  rc.image_url AS category_image_url, b.name AS branch_name
           FROM rooms rm
           JOIN room_categories rc ON rc.id = rm.category_id
           JOIN branches b ON b.id = rm.branch_id
           WHERE rm.business_id = ? ${fRm.clause}
           ORDER BY rm.room_number ASC`
        )
        .all(session.businessId, ...fRm.args)) as Array<Record<string, unknown>>;

      const rooms = roomsRaw.map((rm) => {
        const imgs = safeJsonParse<string[]>(rm.images_json, []);
        const facs = safeJsonParse<string[]>(rm.facilities_json, []);
        const catFacs = safeJsonParse<string[]>(rm.category_amenities_json, []);
        return {
          ...rm,
          images: imgs,
          primaryImageUrl: String(rm.primary_image_url || imgs[0] || rm.category_image_url || ''),
          facilities: facs.length ? facs : catFacs,
          max_occupancy: Number(rm.max_occupancy || rm.category_max_occupancy || 2),
          bed_type: String(rm.bed_type || rm.category_bed_type || ''),
        };
      });

      const tables = await tx
        .prepare(
          `SELECT t.*, b.name AS branch_name, d.name AS department_name, d.type AS department_type
           FROM tables t
           JOIN branches b ON b.id = t.branch_id
           LEFT JOIN departments d ON d.id = t.department_id
           WHERE t.business_id = ? ${fT.clause}
           ORDER BY t.table_number ASC`
        )
        .all(session.businessId, ...fT.args);

      const bizProfile = (await tx
        .prepare(`SELECT custom_domain FROM business_profiles WHERE business_id = ?`)
        .get(session.businessId)) as { custom_domain?: string } | undefined;

      return {
        products,
        productCategories,
        recipes,
        roomCategories,
        rooms,
        tables,
        qrDomain: {
          centralQrDomain: domainConfig.centralQrDomain,
          customDomain: bizProfile?.custom_domain || '',
        },
      };
    });

    return NextResponse.json(payload);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    const body = await parseBoundedJson<Record<string, any>>(req, 64 * 1024);
    const kind = String(body.kind || 'product');

    const outcome = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      assertNotCeoOperationalWrite(session, 'create rooms, inventory products, menu categories, recipes, or dining tables');

      if (kind === 'product_category') {
        requirePermission(session, PERMISSIONS.PRODUCTS_CREATE);
        const departmentId = String(body.departmentId || '');
        const name = String(body.name || '').trim();
        if (!departmentId || !name) {
          return { status: 400 as const, body: { error: 'Department and category name are required' } };
        }
        const catDept = (await tx
          .prepare(`SELECT id, branch_id FROM departments WHERE id = ? AND business_id = ?`)
          .get(departmentId, session.businessId)) as { id: string; branch_id: string } | undefined;
        if (!catDept) return { status: 404 as const, body: { error: 'Department not found' } };
        await assertBranchAccessOrAlert(session, catDept.branch_id, 'create product category', { tx });
        await assertBranchOperational(tx, session.businessId, catDept.branch_id, 'product category creation', {
          allowTemporarilyClosed: true,
        });
        const id = newId('pcat');
        await tx
          .prepare(`INSERT INTO product_categories (id, business_id, department_id, name) VALUES (?, ?, ?, ?)`)
          .run(id, session.businessId, departmentId, name);
        return { status: 201 as const, body: { id, name } };
      }

      if (kind === 'room_category') {
        requirePermission(session, PERMISSIONS.ROOMS_MANAGE);
        const targetBranchId = String(body.branchId || session.branchId || '');
        await assertBranchAccessOrAlert(session, targetBranchId, 'create room category', { tx });
        await assertBranchOperational(tx, session.businessId, targetBranchId, 'room category creation', {
          allowTemporarilyClosed: true,
        });
        const id = newId('rcat');
        const safeCatImages = body.imageUrl
          ? normalizeAndValidateRoomImages(session.businessId, [body.imageUrl])
          : { images: [], primaryImageUrl: '' };
        await tx
          .prepare(
            `INSERT INTO room_categories (id, business_id, branch_id, name, description, base_price, max_occupancy, bed_type, amenities_json, image_url)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            id,
            session.businessId,
            targetBranchId,
            String(body.name),
            String(body.description || ''),
            Number(body.basePrice || 0),
            Number(body.maxOccupancy || 2),
            String(body.bedType || ''),
            JSON.stringify(normalizeRoomFacilities(body.amenities)),
            safeCatImages.primaryImageUrl
          );
        return { status: 201 as const, body: { id } };
      }

      if (kind === 'room') {
        requirePermission(session, PERMISSIONS.ROOMS_MANAGE);
        const targetBranchId = String(body.branchId || session.branchId || '');
        await assertBranchAccessOrAlert(session, targetBranchId, 'create room', { tx });
        await assertBranchOperational(tx, session.businessId, targetBranchId, 'room creation', {
          allowTemporarilyClosed: true,
        });
        const categoryId = String(body.categoryId || '').trim();
        const cat = (await tx
          .prepare(`SELECT id, branch_id, max_occupancy, bed_type, amenities_json FROM room_categories WHERE id = ? AND business_id = ? LIMIT 1`)
          .get(categoryId, session.businessId)) as
          | { id: string; branch_id: string; max_occupancy?: number; bed_type?: string; amenities_json?: string }
          | undefined;
        if (!cat) {
          return { status: 404 as const, body: { error: 'Room category not found for this business' } };
        }
        if (String(cat.branch_id) !== targetBranchId) {
          return { status: 400 as const, body: { error: 'Selected room category belongs to another branch' } };
        }
        const validatedImgs = normalizeAndValidateRoomImages(
          session.businessId,
          body.images,
          body.primaryImageUrl
        );
        const facilities = normalizeRoomFacilities(
          body.facilities !== undefined
            ? body.facilities
            : safeJsonParse<string[]>(cat.amenities_json, [])
        );
        const maxOccupancy = Math.max(1, Number(body.maxOccupancy ?? cat.max_occupancy ?? 2));
        const bedType = String(body.bedType ?? cat.bed_type ?? '').trim();
        const roomName = String(body.roomName || '').trim();
        const id = newId('rm');
        const qrToken = `qr_rm_${crypto.randomUUID().slice(0, 12)}`;
        await tx
          .prepare(
            `INSERT INTO rooms
             (id, business_id, branch_id, category_id, room_number, room_name, floor, price_per_night, description,
              bed_type, max_occupancy, facilities_json, primary_image_url, images_json, qr_token, status, is_active)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            id,
            session.businessId,
            targetBranchId,
            categoryId,
            String(body.roomNumber),
            roomName,
            String(body.floor || '1'),
            Number(body.pricePerNight || 0),
            String(body.description || ''),
            bedType,
            maxOccupancy,
            JSON.stringify(facilities),
            validatedImgs.primaryImageUrl,
            JSON.stringify(validatedImgs.images),
            qrToken,
            String(body.status || 'available'),
            body.isActive !== false ? 1 : 0
          );
        await recordAuditLog(tx, {
          businessId: session.businessId,
          branchId: targetBranchId,
          actorUserId: session.userId,
          actorName: session.fullName,
          action: 'room_created',
          entityType: 'room',
          entityId: id,
          newValue: {
            roomNumber: body.roomNumber,
            roomName,
            pricePerNight: body.pricePerNight,
            imagesCount: validatedImgs.images.length,
            qrToken,
          },
        });
        return { status: 201 as const, body: { id, qrToken, images: validatedImgs.images, primaryImageUrl: validatedImgs.primaryImageUrl } };
      }

      if (kind === 'table') {
        requirePermission(session, PERMISSIONS.TABLES_MANAGE);
        const targetBranchId = String(body.branchId || session.branchId || '');
        await assertBranchAccessOrAlert(session, targetBranchId, 'create dining table', { tx });
        await assertBranchOperational(tx, session.businessId, targetBranchId, 'table creation', {
          allowTemporarilyClosed: true,
        });
        const deptId = body.departmentId ? String(body.departmentId).trim() : null;
        if (deptId) {
          const deptCheck = (await tx
            .prepare(`SELECT id, branch_id FROM departments WHERE id = ? AND business_id = ? LIMIT 1`)
            .get(deptId, session.businessId)) as { id: string; branch_id: string } | undefined;
          if (!deptCheck) {
            return { status: 404 as const, body: { error: 'Selected department not found for this business' } };
          }
          if (String(deptCheck.branch_id) !== targetBranchId) {
            return { status: 400 as const, body: { error: 'Selected department belongs to another branch' } };
          }
        }
        const id = newId('tbl');
        const qrToken = `qr_tbl_${crypto.randomUUID().slice(0, 12)}`;
        await tx
          .prepare(
            `INSERT INTO tables (id, business_id, branch_id, department_id, table_number, zone, capacity, qr_token)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            id,
            session.businessId,
            targetBranchId,
            deptId,
            String(body.tableNumber),
            String(body.zone || 'Main Hall'),
            Number(body.capacity || 4),
            qrToken
          );
        await recordAuditLog(tx, {
          businessId: session.businessId,
          branchId: targetBranchId,
          departmentId: deptId,
          actorUserId: session.userId,
          actorName: session.fullName,
          action: 'table_created',
          entityType: 'table',
          entityId: id,
          newValue: { tableNumber: body.tableNumber, zone: body.zone || 'Main Hall', capacity: body.capacity || 4, departmentId: deptId },
        });
        return { status: 201 as const, body: { id, qrToken } };
      }

      if (kind === 'recipe') {
        requirePermission(session, PERMISSIONS.PRODUCTS_CREATE);
        const productId = String(body.productId || '').trim();
        const targetProduct = (await tx
          .prepare(`SELECT id, branch_id FROM products WHERE id = ? AND business_id = ? LIMIT 1`)
          .get(productId, session.businessId)) as { id: string; branch_id: string } | undefined;
        if (!targetProduct) {
          return { status: 404 as const, body: { error: 'Recipe target product not found' } };
        }
        await assertBranchAccessOrAlert(session, targetProduct.branch_id, 'manage product recipe', { tx });
        await assertBranchOperational(tx, session.businessId, targetProduct.branch_id, 'recipe updates', {
          allowTemporarilyClosed: true,
        });

        const ingredients = (body.ingredients || []) as Array<{
          ingredientProductId: string;
          quantityRequired: number;
          unit: string;
        }>;
        for (const ing of ingredients) {
          const ingId = String(ing.ingredientProductId || '').trim();
          const ingProduct = (await tx
            .prepare(`SELECT id, branch_id FROM products WHERE id = ? AND business_id = ? LIMIT 1`)
            .get(ingId, session.businessId)) as { id: string; branch_id: string } | undefined;
          if (!ingProduct) {
            return { status: 404 as const, body: { error: `Ingredient product not found (${ingId})` } };
          }
          if (String(ingProduct.branch_id) !== String(targetProduct.branch_id)) {
            return { status: 400 as const, body: { error: 'Recipe ingredients must belong to the same branch as the recipe product.' } };
          }
        }

        await tx.prepare(`DELETE FROM recipes WHERE product_id = ? AND business_id = ?`).run(
          productId,
          session.businessId
        );
        for (const ing of ingredients) {
          await tx
            .prepare(
              `INSERT INTO recipes (id, business_id, product_id, ingredient_product_id, quantity_required, unit)
               VALUES (?, ?, ?, ?, ?, ?)`
            )
            .run(newId('rcp'), session.businessId, productId, String(ing.ingredientProductId).trim(), ing.quantityRequired, ing.unit);
        }
        await tx
          .prepare(`UPDATE products SET is_recipe_item = 1 WHERE id = ? AND business_id = ?`)
          .run(productId, session.businessId);
        return { status: 201 as const, body: { ok: true } };
      }

      requirePermission(session, PERMISSIONS.PRODUCTS_CREATE);
      const departmentId = String(body.departmentId || '');
      const dept = (await tx
        .prepare(`SELECT id, branch_id FROM departments WHERE id = ? AND business_id = ?`)
        .get(departmentId, session.businessId)) as { id: string; branch_id: string } | undefined;
      if (!dept) {
        return { status: 404 as const, body: { error: 'Department not found' } };
      }
      await assertBranchAccessOrAlert(session, dept.branch_id, 'create product', { tx });
      await assertBranchOperational(tx, session.businessId, dept.branch_id, 'product creation', {
        allowTemporarilyClosed: true,
      });

      const id = newId('prd');
      const sku = String(body.sku || `SKU-${Math.floor(10000 + Math.random() * 90000)}`).trim().toUpperCase();
      const openingQty = Number(body.openingQty ?? body.currentQty ?? 0);

      await tx
        .prepare(
          `INSERT INTO products
           (id, business_id, branch_id, department_id, category_id, name, sku, barcode, image_url, description, product_type, unit,
            purchase_price, selling_price, original_price, opening_qty, current_qty, min_stock_level, supplier_id, batch_number, expiry_date, date_received,
            is_recipe_item, is_fractional, bottle_volume_ml, serving_size_ml, is_popular, special_offer_label, is_available, is_active, custodian_user_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`
        )
        .run(
          id,
          session.businessId,
          dept.branch_id,
          dept.id,
          body.categoryId || null,
          String(body.name || '').trim(),
          sku,
          String(body.barcode || ''),
          String(body.imageUrl || ''),
          String(body.description || ''),
          String(body.productType || 'retail'),
          String(body.unit || 'pcs'),
          Number(body.purchasePrice || 0),
          Number(body.sellingPrice || 0),
          Number(body.originalPrice || 0),
          openingQty,
          openingQty,
          Number(body.minStockLevel ?? 5),
          body.supplierId || null,
          String(body.batchNumber || ''),
          String(body.expiryDate || ''),
          String(body.dateReceived || new Date().toISOString().slice(0, 10)),
          body.isRecipeItem ? 1 : 0,
          body.isFractional ? 1 : 0,
          Number(body.bottleVolumeMl || 0),
          Number(body.servingSizeMl || 0),
          body.isPopular ? 1 : 0,
          String(body.specialOfferLabel || ''),
          body.isAvailable !== false ? 1 : 0,
          body.custodianUserId || null
        );

      if (openingQty > 0) {
        await tx
          .prepare(
            `INSERT INTO stock_movements
             (id, business_id, branch_id, department_id, product_id, movement_type, quantity_delta, previous_qty, new_qty, unit_cost, reason, approved_by_user_id, performed_by_user_id)
             VALUES (?, ?, ?, ?, ?, 'received', ?, 0, ?, ?, 'Initial opening stock', ?, ?)`
          )
          .run(
            newId('stk'),
            session.businessId,
            dept.branch_id,
            dept.id,
            id,
            openingQty,
            openingQty,
            Number(body.purchasePrice || 0),
            session.userId,
            session.userId
          );
      }

      await recordAuditLog(tx, {
        businessId: session.businessId,
        branchId: dept.branch_id,
        departmentId: dept.id,
        actorUserId: session.userId,
        actorName: session.fullName,
        action: 'product_created',
        entityType: 'product',
        entityId: id,
        newValue: { name: body.name, sku, sellingPrice: body.sellingPrice, openingQty },
      });

      return { status: 201 as const, body: { id, sku } };
    });

    return NextResponse.json(outcome.body, { status: outcome.status });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    const body = await parseBoundedJson<Record<string, any>>(req, 64 * 1024);
    const id = String(body.id || '');

      const outcome = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      assertNotCeoOperationalWrite(session, 'modify rooms, products, tables, stock, or pricing directly');

      if (body.kind === 'room_category') {
        requirePermission(session, PERMISSIONS.ROOMS_MANAGE);
        const cat = (await tx
          .prepare(`SELECT * FROM room_categories WHERE id = ? AND business_id = ?`)
          .get(id, session.businessId)) as Record<string, unknown> | undefined;
        if (!cat) return { status: 404 as const, body: { error: 'Room category not found' } };
        await assertBranchAccessOrAlert(session, String(cat.branch_id), 'update room category', { tx });
        const safeCatImages =
          body.imageUrl !== undefined
            ? normalizeAndValidateRoomImages(session.businessId, body.imageUrl ? [body.imageUrl] : [])
            : null;
        await tx
          .prepare(
            `UPDATE room_categories
             SET name = COALESCE(?, name),
                 description = COALESCE(?, description),
                 base_price = COALESCE(?, base_price),
                 max_occupancy = COALESCE(?, max_occupancy),
                 bed_type = COALESCE(?, bed_type),
                 amenities_json = COALESCE(?, amenities_json),
                 image_url = COALESCE(?, image_url)
             WHERE id = ? AND business_id = ?`
          )
          .run(
            body.name ?? null,
            body.description ?? null,
            body.basePrice !== undefined ? Number(body.basePrice) : null,
            body.maxOccupancy !== undefined ? Number(body.maxOccupancy) : null,
            body.bedType ?? null,
            body.amenities !== undefined ? JSON.stringify(normalizeRoomFacilities(body.amenities)) : null,
            safeCatImages ? safeCatImages.primaryImageUrl : null,
            id,
            session.businessId
          );
        return { status: 200 as const, body: { ok: true } };
      }

      if (body.kind === 'room') {
        requirePermission(session, PERMISSIONS.ROOMS_MANAGE);
        const room = (await tx
          .prepare(`SELECT * FROM rooms WHERE id = ? AND business_id = ?`)
          .get(id, session.businessId)) as Record<string, unknown> | undefined;
        if (!room) return { status: 404 as const, body: { error: 'Room not found' } };
        await assertBranchAccessOrAlert(session, String(room.branch_id), 'update room', { tx });

        let nextCategoryId: string | null = null;
        if (body.categoryId !== undefined && String(body.categoryId).trim() !== String(room.category_id)) {
          const nextCat = (await tx
            .prepare(`SELECT id, branch_id FROM room_categories WHERE id = ? AND business_id = ? LIMIT 1`)
            .get(String(body.categoryId).trim(), session.businessId)) as { id: string; branch_id: string } | undefined;
          if (!nextCat) return { status: 404 as const, body: { error: 'Target room category not found' } };
          if (String(nextCat.branch_id) !== String(room.branch_id)) {
            return { status: 400 as const, body: { error: 'Room category belongs to another branch' } };
          }
          nextCategoryId = nextCat.id;
        }

        const existingImgs = safeJsonParse<string[]>(room.images_json, []);
        const hasImageUpdate = body.images !== undefined || body.primaryImageUrl !== undefined;
        const validatedImgs = hasImageUpdate
          ? normalizeAndValidateRoomImages(
              session.businessId,
              body.images !== undefined ? body.images : existingImgs,
              body.primaryImageUrl
            )
          : null;

        await tx
          .prepare(
            `UPDATE rooms
             SET category_id = COALESCE(?, category_id),
                 room_number = COALESCE(?, room_number),
                 room_name = COALESCE(?, room_name),
                 floor = COALESCE(?, floor),
                 price_per_night = COALESCE(?, price_per_night),
                 status = COALESCE(?, status),
                 description = COALESCE(?, description),
                 bed_type = COALESCE(?, bed_type),
                 max_occupancy = COALESCE(?, max_occupancy),
                 facilities_json = COALESCE(?, facilities_json),
                 images_json = COALESCE(?, images_json),
                 primary_image_url = COALESCE(?, primary_image_url),
                 is_active = COALESCE(?, is_active)
             WHERE id = ? AND business_id = ?`
          )
          .run(
            nextCategoryId,
            body.roomNumber !== undefined ? String(body.roomNumber).trim() : null,
            body.roomName !== undefined ? String(body.roomName).trim() : null,
            body.floor !== undefined ? String(body.floor).trim() : null,
            body.pricePerNight !== undefined ? Number(body.pricePerNight) : null,
            body.status ?? null,
            body.description ?? null,
            body.bedType !== undefined ? String(body.bedType).trim() : null,
            body.maxOccupancy !== undefined ? Math.max(1, Number(body.maxOccupancy)) : null,
            body.facilities !== undefined ? JSON.stringify(normalizeRoomFacilities(body.facilities)) : null,
            validatedImgs ? JSON.stringify(validatedImgs.images) : null,
            validatedImgs ? validatedImgs.primaryImageUrl : null,
            body.isActive !== undefined ? (body.isActive ? 1 : 0) : null,
            id,
            session.businessId
          );

        await recordAuditLog(tx, {
          businessId: session.businessId,
          branchId: String(room.branch_id),
          actorUserId: session.userId,
          actorName: session.fullName,
          action: 'room_updated',
          entityType: 'room',
          entityId: id,
          newValue: {
            roomNumber: body.roomNumber ?? room.room_number,
            roomName: body.roomName ?? room.room_name,
            pricePerNight: body.pricePerNight ?? room.price_per_night,
            imagesCount: validatedImgs ? validatedImgs.images.length : existingImgs.length,
          },
        });
        return {
          status: 200 as const,
          body: {
            ok: true,
            images: validatedImgs ? validatedImgs.images : existingImgs,
            primaryImageUrl: validatedImgs ? validatedImgs.primaryImageUrl : String(room.primary_image_url || existingImgs[0] || ''),
          },
        };
      }

      if (body.kind === 'table') {
        requirePermission(session, PERMISSIONS.TABLES_MANAGE);
        const tbl = (await tx
          .prepare(`SELECT * FROM tables WHERE id = ? AND business_id = ?`)
          .get(id, session.businessId)) as Record<string, unknown> | undefined;
        if (!tbl) return { status: 404 as const, body: { error: 'Table not found' } };
        await assertBranchAccessOrAlert(session, String(tbl.branch_id), 'update table', { tx });
        const nextDeptId = body.departmentId !== undefined ? (body.departmentId ? String(body.departmentId).trim() : null) : undefined;
        if (nextDeptId) {
          const deptCheck = (await tx
            .prepare(`SELECT id, branch_id FROM departments WHERE id = ? AND business_id = ? LIMIT 1`)
            .get(nextDeptId, session.businessId)) as { id: string; branch_id: string } | undefined;
          if (!deptCheck) return { status: 404 as const, body: { error: 'Selected department not found' } };
          if (String(deptCheck.branch_id) !== String(tbl.branch_id)) {
            return { status: 400 as const, body: { error: 'Selected department belongs to another branch' } };
          }
        }
        const nextQrToken = body.regenerateQr ? `qr_tbl_${crypto.randomUUID().slice(0, 12)}` : null;
        await tx
          .prepare(
            `UPDATE tables
             SET table_number = COALESCE(?, table_number),
                 zone = COALESCE(?, zone),
                 capacity = COALESCE(?, capacity),
                 status = COALESCE(?, status),
                 department_id = CASE WHEN ? = 1 THEN ? ELSE department_id END,
                 qr_token = COALESCE(?, qr_token)
             WHERE id = ? AND business_id = ?`
          )
          .run(
            body.tableNumber !== undefined ? String(body.tableNumber).trim() : null,
            body.zone !== undefined ? String(body.zone).trim() : null,
            body.capacity !== undefined ? Math.max(1, Number(body.capacity)) : null,
            body.status ?? null,
            nextDeptId !== undefined ? 1 : 0,
            nextDeptId ?? null,
            nextQrToken,
            id,
            session.businessId
          );
        await recordAuditLog(tx, {
          businessId: session.businessId,
          branchId: String(tbl.branch_id),
          departmentId: nextDeptId ?? (tbl.department_id ? String(tbl.department_id) : null),
          actorUserId: session.userId,
          actorName: session.fullName,
          action: nextQrToken ? 'table_qr_regenerated' : 'table_updated',
          entityType: 'table',
          entityId: id,
          newValue: { tableNumber: body.tableNumber ?? tbl.table_number, zone: body.zone ?? tbl.zone, status: body.status ?? tbl.status },
        });
        return { status: 200 as const, body: { ok: true, qrToken: nextQrToken || tbl.qr_token } };
      }

      if (body.action === 'archive' || body.action === 'restore' || body.action === 'remove_from_department' || body.action === 'reassign_department') {
        requirePermission(session, PERMISSIONS.PRODUCTS_MANAGE_PRICES);
        const targetProd = (await tx
          .prepare(`SELECT id, branch_id FROM products WHERE id = ? AND business_id = ?`)
          .get(id, session.businessId)) as { id: string; branch_id: string } | undefined;
        if (!targetProd) return { status: 404 as const, body: { error: 'Product not found' } };
        await assertBranchAccessOrAlert(session, String(targetProd.branch_id), 'manage product lifecycle', { tx });
        const mgmtRes = await removeArchiveOrReassignProduct(tx, {
          businessId: session.businessId,
          productId: id,
          mode: body.action,
          targetDepartmentId: body.departmentId || body.targetDepartmentId || null,
          targetCategoryId: body.categoryId || body.targetCategoryId || null,
          reason: body.reason ? String(body.reason) : undefined,
          actorUserId: session.userId,
          actorName: session.fullName,
        });
        return { status: 200 as const, body: mgmtRes };
      }

      requirePermission(session, PERMISSIONS.PRODUCTS_MANAGE_PRICES);
      const existing = (await tx
        .prepare(`SELECT * FROM products WHERE id = ? AND business_id = ?`)
        .get(id, session.businessId)) as Record<string, unknown> | undefined;
      if (!existing) {
        return { status: 404 as const, body: { error: 'Product not found' } };
      }
      await assertBranchAccessOrAlert(session, String(existing.branch_id), 'update product or stock', { tx });

      await tx
        .prepare(
          `UPDATE products SET
             name = COALESCE(?, name),
             barcode = COALESCE(?, barcode),
             expiry_date = COALESCE(?, expiry_date),
             location_label = COALESCE(?, location_label),
             supplier_id = CASE WHEN ? = 1 THEN ? ELSE supplier_id END,
             is_fractional = COALESCE(?, is_fractional),
             bottle_volume_ml = COALESCE(?, bottle_volume_ml),
             serving_size_ml = COALESCE(?, serving_size_ml),
             purchase_price = COALESCE(?, purchase_price),
             selling_price = COALESCE(?, selling_price),
             min_stock_level = COALESCE(?, min_stock_level),
             is_available = COALESCE(?, is_available),
             is_active = COALESCE(?, is_active),
             custodian_user_id = COALESCE(?, custodian_user_id),
             updated_at = datetime('now')
           WHERE id = ? AND business_id = ?`
        )
        .run(
          body.name ?? null,
          body.barcode !== undefined ? String(body.barcode).trim() : null,
          body.expiryDate !== undefined ? String(body.expiryDate).trim() : null,
          body.locationLabel !== undefined ? String(body.locationLabel).trim() : null,
          body.supplierId !== undefined ? 1 : 0,
          body.supplierId ? String(body.supplierId) : null,
          body.isFractional !== undefined ? (body.isFractional ? 1 : 0) : null,
          body.bottleVolumeMl !== undefined ? Number(body.bottleVolumeMl) : null,
          body.servingSizeMl !== undefined ? Number(body.servingSizeMl) : null,
          body.purchasePrice ?? null,
          body.sellingPrice ?? null,
          body.minStockLevel ?? null,
          body.isAvailable !== undefined ? (body.isAvailable ? 1 : 0) : null,
          body.isActive !== undefined ? (body.isActive ? 1 : 0) : null,
          body.custodianUserId !== undefined ? body.custodianUserId : null,
          id,
          session.businessId
        );

      if (body.stockAdjustmentDelta && Number(body.stockAdjustmentDelta) !== 0) {
        await recordStockMovement(tx, {
          businessId: session.businessId,
          branchId: String(existing.branch_id),
          departmentId: String(existing.department_id),
          productId: id,
          movementType: (body.movementType || 'adjusted') as 'adjusted' | 'received' | 'damaged' | 'expired',
          quantityDelta: Number(body.stockAdjustmentDelta),
          reason: String(body.reason || 'Management stock correction'),
          performedByUserId: session.userId,
          performedByName: session.fullName,
          approvedByUserId: session.userId,
        });
      }

      await recordAuditLog(tx, {
        businessId: session.businessId,
        branchId: String(existing.branch_id),
        departmentId: String(existing.department_id),
        actorUserId: session.userId,
        actorName: session.fullName,
        action: 'product_updated',
        entityType: 'product',
        entityId: id,
        previousValue: {
          purchasePrice: existing.purchase_price,
          sellingPrice: existing.selling_price,
          currentQty: existing.current_qty,
          isActive: existing.is_active,
        },
        newValue: body,
      });

      return { status: 200 as const, body: { ok: true } };
    });

    return NextResponse.json(outcome.body, { status: outcome.status });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    const { searchParams } = new URL(req.url);
    const id = String(searchParams.get('id') || '').trim();
    const mode = String(searchParams.get('mode') || 'remove_from_department') as
      | 'remove_from_department'
      | 'archive'
      | 'delete';
    const reason = String(searchParams.get('reason') || '').trim();

    if (!id) {
      return NextResponse.json({ error: 'Product ID is required' }, { status: 400 });
    }

    const result = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      assertNotCeoOperationalWrite(session, 'remove, archive, or delete products');
      requirePermission(session, PERMISSIONS.PRODUCTS_MANAGE_PRICES);

      const prod = (await tx
        .prepare(`SELECT id, branch_id FROM products WHERE id = ? AND business_id = ? LIMIT 1`)
        .get(id, session.businessId)) as { id: string; branch_id: string } | undefined;
      if (!prod) {
        return { status: 404 as const, body: { error: 'Product not found for this business' } };
      }
      await assertBranchAccessOrAlert(session, prod.branch_id, 'remove product from menu/inventory', { tx });

      const outcome = await removeArchiveOrReassignProduct(tx, {
        businessId: session.businessId,
        productId: id,
        mode: mode === 'delete' || mode === 'archive' ? mode : 'remove_from_department',
        reason,
        actorUserId: session.userId,
        actorName: session.fullName,
      });
      return { status: 200 as const, body: outcome };
    });

    return NextResponse.json(result.body, { status: result.status });
  } catch (err) {
    return handleApiError(err);
  }
}
