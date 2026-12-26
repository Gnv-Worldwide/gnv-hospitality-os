import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId, withTenantTransaction } from '@/lib/db/client';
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
import { getPlatformDomainConfig } from '@/lib/domain/qr';
import { recordStockMovement } from '@/lib/domain/inventory';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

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
           ORDER BY p.is_active DESC, d.name ASC, p.name ASC`
        )
        .all(session.businessId, ...fP.args);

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

      const rooms = await tx
        .prepare(
          `SELECT rm.*, rc.name AS category_name, b.name AS branch_name
           FROM rooms rm
           JOIN room_categories rc ON rc.id = rm.category_id
           JOIN branches b ON b.id = rm.branch_id
           WHERE rm.business_id = ? ${fRm.clause}
           ORDER BY rm.room_number ASC`
        )
        .all(session.businessId, ...fRm.args);

      const tables = await tx
        .prepare(
          `SELECT t.*, b.name AS branch_name FROM tables t JOIN branches b ON b.id = t.branch_id
           WHERE t.business_id = ? ${fT.clause}`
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
        await tx
          .prepare(
            `INSERT INTO room_categories (id, business_id, branch_id, name, description, base_price, max_occupancy, amenities_json, image_url)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            id,
            session.businessId,
            targetBranchId,
            String(body.name),
            String(body.description || ''),
            Number(body.basePrice || 0),
            Number(body.maxOccupancy || 2),
            JSON.stringify(body.amenities || []),
            String(body.imageUrl || '')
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
          .prepare(`SELECT id, branch_id FROM room_categories WHERE id = ? AND business_id = ? LIMIT 1`)
          .get(categoryId, session.businessId)) as { id: string; branch_id: string } | undefined;
        if (!cat) {
          return { status: 404 as const, body: { error: 'Room category not found for this business' } };
        }
        if (String(cat.branch_id) !== targetBranchId) {
          return { status: 400 as const, body: { error: 'Selected room category belongs to another branch' } };
        }
        const id = newId('rm');
        const qrToken = `qr_rm_${crypto.randomUUID().slice(0, 12)}`;
        await tx
          .prepare(
            `INSERT INTO rooms (id, business_id, branch_id, category_id, room_number, floor, price_per_night, description, images_json, qr_token, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            id,
            session.businessId,
            targetBranchId,
            categoryId,
            String(body.roomNumber),
            String(body.floor || '1'),
            Number(body.pricePerNight || 0),
            String(body.description || ''),
            JSON.stringify(body.images || []),
            qrToken,
            String(body.status || 'available')
          );
        await recordAuditLog(tx, {
          businessId: session.businessId,
          branchId: targetBranchId,
          actorUserId: session.userId,
          actorName: session.fullName,
          action: 'room_created',
          entityType: 'room',
          entityId: id,
          newValue: { roomNumber: body.roomNumber, pricePerNight: body.pricePerNight, qrToken },
        });
        return { status: 201 as const, body: { id, qrToken } };
      }

      if (kind === 'table') {
        requirePermission(session, PERMISSIONS.DEPARTMENTS_MANAGE);
        const targetBranchId = String(body.branchId || session.branchId || '');
        await assertBranchAccessOrAlert(session, targetBranchId, 'create dining table', { tx });
        await assertBranchOperational(tx, session.businessId, targetBranchId, 'table creation', {
          allowTemporarilyClosed: true,
        });
        const id = newId('tbl');
        const qrToken = `qr_tbl_${crypto.randomUUID().slice(0, 12)}`;
        await tx
          .prepare(
            `INSERT INTO tables (id, business_id, branch_id, table_number, zone, capacity, qr_token) VALUES (?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            id,
            session.businessId,
            targetBranchId,
            String(body.tableNumber),
            String(body.zone || 'Main Hall'),
            Number(body.capacity || 4),
            qrToken
          );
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
      if (body.kind === 'room') {
        requirePermission(session, PERMISSIONS.ROOMS_MANAGE);
        const room = (await tx
          .prepare(`SELECT * FROM rooms WHERE id = ? AND business_id = ?`)
          .get(id, session.businessId)) as Record<string, unknown> | undefined;
        if (!room) return { status: 404 as const, body: { error: 'Room not found' } };
        await assertBranchAccessOrAlert(session, String(room.branch_id), 'update room', { tx });
        await tx
          .prepare(
            `UPDATE rooms SET price_per_night = COALESCE(?, price_per_night), status = COALESCE(?, status), description = COALESCE(?, description)
             WHERE id = ? AND business_id = ?`
          )
          .run(body.pricePerNight ?? null, body.status ?? null, body.description ?? null, id, session.businessId);
        return { status: 200 as const, body: { ok: true } };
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
