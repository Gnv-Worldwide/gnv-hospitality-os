import type { DbClient } from '@/lib/db/client';
import { newId } from '@/lib/db/client';
import { DomainError, roundMoney } from '@/lib/utils/format';
import { notifyManagement, recordAuditLog } from './audit';
import {
  createLossPreventionAlert,
  evaluateRepeatedDamageAlert,
  evaluateRecurringShortageAlert,
} from './loss-prevention';

export type MovementType =
  | 'received'
  | 'transfer_in'
  | 'transfer_out'
  | 'sold'
  | 'consumed'
  | 'damaged'
  | 'expired'
  | 'returned'
  | 'adjusted'
  | 'wastage'
  | 'physical_count';

export interface ProductRow {
  id: string;
  business_id: string;
  branch_id: string;
  department_id: string;
  name: string;
  sku: string;
  product_type: string;
  unit: string;
  purchase_price: number;
  selling_price: number;
  opening_qty: number;
  current_qty: number;
  min_stock_level: number;
  is_recipe_item: number;
  is_fractional: number;
  bottle_volume_ml: number;
  serving_size_ml: number;
  open_bottle_remaining_ml: number;
  is_available: number;
  is_active: number;
}

const MASS_TO_G: Record<string, number> = {
  g: 1,
  gram: 1,
  grams: 1,
  kg: 1000,
  kilogram: 1000,
  kilograms: 1000,
};

const VOL_TO_ML: Record<string, number> = {
  ml: 1,
  millilitre: 1,
  millilitres: 1,
  l: 1000,
  litre: 1000,
  litres: 1000,
  liter: 1000,
  liters: 1000,
};

export function convertUnit(quantity: number, fromUnit: string, toUnit: string): number {
  const from = fromUnit.trim().toLowerCase();
  const to = toUnit.trim().toLowerCase();
  if (from === to) return quantity;

  if (from in MASS_TO_G && to in MASS_TO_G) {
    return (quantity * MASS_TO_G[from]) / MASS_TO_G[to];
  }
  if (from in VOL_TO_ML && to in VOL_TO_ML) {
    return (quantity * VOL_TO_ML[from]) / VOL_TO_ML[to];
  }
  return quantity;
}

export async function recordStockMovement(
  db: DbClient,
  params: {
    businessId: string;
    branchId: string;
    departmentId: string;
    productId: string;
    shiftId?: string | null;
    movementType: MovementType;
    quantityDelta: number;
    reason: string;
    referenceType?: string;
    referenceId?: string;
    performedByUserId?: string | null;
    performedByName?: string;
    approvedByUserId?: string | null;
    clientTxId?: string | null;
    allowNegative?: boolean;
  }
): Promise<{ movementId: string; previousQty: number; newQty: number; product: ProductRow }> {
  const lockClause = db.dialect === 'postgres' ? ' FOR UPDATE' : '';
  const product = (await db
    .prepare(`SELECT * FROM products WHERE id = ? AND business_id = ?${lockClause}`)
    .get(params.productId, params.businessId)) as ProductRow | undefined;

  if (!product) {
    throw new DomainError('Product not found in business inventory', 404, 'PRODUCT_NOT_FOUND');
  }

  const previousQty = Number(product.current_qty);
  const newQty = Number((previousQty + params.quantityDelta).toFixed(4));

  if (!params.allowNegative && newQty < -0.0001) {
    throw new DomainError(
      `Insufficient stock for ${product.name}. Available: ${previousQty} ${product.unit}`,
      409,
      'INSUFFICIENT_STOCK'
    );
  }

  const movementId = newId('stk');
  await db
    .prepare(
      `INSERT INTO stock_movements
       (id, business_id, branch_id, department_id, product_id, shift_id, movement_type, quantity_delta, previous_qty, new_qty, unit_cost, reference_type, reference_id, reason, approved_by_user_id, performed_by_user_id, client_tx_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      movementId,
      params.businessId,
      params.branchId,
      params.departmentId,
      params.productId,
      params.shiftId ?? null,
      params.movementType,
      params.quantityDelta,
      previousQty,
      Math.max(0, newQty),
      product.purchase_price,
      params.referenceType ?? '',
      params.referenceId ?? '',
      params.reason,
      params.approvedByUserId ?? null,
      params.performedByUserId ?? null,
      params.clientTxId ?? null
    );

  const clampedQty = Math.max(0, newQty);
  await db
    .prepare(`UPDATE products SET current_qty = ?, updated_at = datetime('now') WHERE id = ?`)
    .run(clampedQty, product.id);

  if (clampedQty <= product.min_stock_level && params.quantityDelta < 0) {
    await notifyManagement(db, params.businessId, {
      category: 'low_stock',
      title: `Low Stock Alert: ${product.name}`,
      message: `${product.name} (${product.sku}) has dropped to ${clampedQty} ${product.unit} (minimum level: ${product.min_stock_level}).`,
      linkUrl: '/manager?tab=inventory',
      includeInventoryOfficers: true,
    });
  }

  if (
    (params.movementType === 'damaged' || params.movementType === 'wastage') &&
    params.performedByUserId
  ) {
    await evaluateRepeatedDamageAlert(db, {
      businessId: params.businessId,
      branchId: params.branchId,
      departmentId: params.departmentId,
      employeeUserId: params.performedByUserId,
      employeeName: params.performedByName || 'Staff Member',
    });
  }

  return { movementId, previousQty, newQty: clampedQty, product };
}

export async function deductInventoryForSaleItem(
  db: DbClient,
  params: {
    businessId: string;
    branchId: string;
    departmentId: string;
    product: ProductRow;
    quantity: number;
    servingUnit?: string;
    servingVolumeMl?: number;
    shiftId?: string | null;
    orderId: string;
    performedByUserId?: string | null;
    performedByName?: string;
    clientTxId?: string | null;
  }
): Promise<{ unitCost: number; lineCost: number }> {
  const { product, quantity } = params;

  // Case 1: Recipe-based food item -> deduct each ingredient
  if (product.is_recipe_item === 1) {
    const ingredients = (await db
      .prepare(
        `SELECT r.ingredient_product_id, r.quantity_required, r.unit,
                p.unit AS stock_unit, p.name AS ingredient_name, p.purchase_price,
                p.branch_id AS ingredient_branch_id, p.department_id AS ingredient_department_id
         FROM recipes r
         JOIN products p ON p.id = r.ingredient_product_id
         WHERE r.product_id = ? AND r.business_id = ?`
      )
      .all(product.id, params.businessId)) as Array<{
      ingredient_product_id: string;
      quantity_required: number;
      unit: string;
      stock_unit: string;
      ingredient_name: string;
      purchase_price: number;
      ingredient_branch_id?: string | null;
      ingredient_department_id?: string | null;
    }>;

    if (ingredients.length > 0) {
      let totalIngredientCost = 0;
      for (const ing of ingredients) {
        const neededInStockUnit = convertUnit(ing.quantity_required * quantity, ing.unit, ing.stock_unit);
        const res = await recordStockMovement(db, {
          businessId: params.businessId,
          branchId: String(ing.ingredient_branch_id || product.branch_id || params.branchId),
          departmentId: String(ing.ingredient_department_id || product.department_id || params.departmentId),
          productId: ing.ingredient_product_id,
          shiftId: params.shiftId,
          movementType: 'consumed',
          quantityDelta: -Number(neededInStockUnit.toFixed(4)),
          reason: `Recipe consumption for ${quantity}x ${product.name}`,
          referenceType: 'order',
          referenceId: params.orderId,
          performedByUserId: params.performedByUserId,
          performedByName: params.performedByName,
          clientTxId: params.clientTxId,
        });
        totalIngredientCost += neededInStockUnit * res.product.purchase_price;
      }
      const lineCost = roundMoney(totalIngredientCost);
      return {
        unitCost: roundMoney(lineCost / Math.max(1, quantity)),
        lineCost,
      };
    }
  }

  // Case 2: Fractional beverage (bottles opened and sold by glasses/shots)
  if (
    product.is_fractional === 1 &&
    product.bottle_volume_ml > 0 &&
    params.servingUnit !== 'bottle'
  ) {
    // Re-read with row lock under PostgreSQL to serialize concurrent pours from the same open bottle
    const lockedFractional =
      db.dialect === 'postgres'
        ? ((await db
            .prepare(`SELECT * FROM products WHERE id = ? AND business_id = ? FOR UPDATE`)
            .get(product.id, params.businessId)) as ProductRow | undefined) || product
        : product;

    const servingMl = params.servingVolumeMl || lockedFractional.serving_size_ml || 50;
    const totalMlNeeded = quantity * servingMl;
    let openRemaining = Number(lockedFractional.open_bottle_remaining_ml || 0);
    let closedBottlesNeeded = 0;

    if (openRemaining < totalMlNeeded) {
      const deficit = totalMlNeeded - openRemaining;
      closedBottlesNeeded = Math.ceil(deficit / lockedFractional.bottle_volume_ml);
      openRemaining += closedBottlesNeeded * lockedFractional.bottle_volume_ml;
    }

    const newOpenRemaining = Number((openRemaining - totalMlNeeded).toFixed(2));

    if (closedBottlesNeeded > 0) {
      await recordStockMovement(db, {
        businessId: params.businessId,
        branchId: params.branchId,
        departmentId: params.departmentId,
        productId: lockedFractional.id,
        shiftId: params.shiftId,
        movementType: 'sold',
        quantityDelta: -closedBottlesNeeded,
        reason: `Opened ${closedBottlesNeeded} bottle(s) for ${quantity} ${params.servingUnit || 'serving'}(s) (${totalMlNeeded} mL) of ${lockedFractional.name}`,
        referenceType: 'order',
        referenceId: params.orderId,
        performedByUserId: params.performedByUserId,
        performedByName: params.performedByName,
        clientTxId: params.clientTxId,
      });
    } else {
      await db
        .prepare(
          `INSERT INTO stock_movements
           (id, business_id, branch_id, department_id, product_id, shift_id, movement_type, quantity_delta, previous_qty, new_qty, unit_cost, reference_type, reference_id, reason, performed_by_user_id, client_tx_id)
           VALUES (?, ?, ?, ?, ?, ?, 'sold', 0, ?, ?, ?, 'order', ?, ?, ?, ?)`
        )
        .run(
          newId('stk'),
          params.businessId,
          params.branchId,
          params.departmentId,
          lockedFractional.id,
          params.shiftId ?? null,
          lockedFractional.current_qty,
          lockedFractional.current_qty,
          roundMoney((servingMl / lockedFractional.bottle_volume_ml) * lockedFractional.purchase_price),
          params.orderId,
          `Poured ${quantity}x ${params.servingUnit || 'serving'} (${totalMlNeeded} mL) from open bottle of ${lockedFractional.name}; ${newOpenRemaining} mL remaining`,
          params.performedByUserId ?? null,
          params.clientTxId ?? null
        );
    }

    await db
      .prepare(`UPDATE products SET open_bottle_remaining_ml = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(newOpenRemaining, lockedFractional.id);

    const fractionalLineCost = roundMoney((totalMlNeeded / lockedFractional.bottle_volume_ml) * lockedFractional.purchase_price);
    return {
      unitCost: roundMoney(fractionalLineCost / Math.max(1, quantity)),
      lineCost: fractionalLineCost,
    };
  }

  // Case 3: Standard unit / whole bottle / service
  if (product.product_type === 'service') {
    const lineCost = roundMoney(quantity * product.purchase_price);
    return { unitCost: product.purchase_price, lineCost };
  }

  await recordStockMovement(db, {
    businessId: params.businessId,
    branchId: params.branchId,
    departmentId: params.departmentId,
    productId: product.id,
    shiftId: params.shiftId,
    movementType: 'sold',
    quantityDelta: -quantity,
    reason: `Sale order ${params.orderId}`,
    referenceType: 'order',
    referenceId: params.orderId,
    performedByUserId: params.performedByUserId,
    performedByName: params.performedByName,
    clientTxId: params.clientTxId,
  });

  const lineCost = roundMoney(quantity * product.purchase_price);
  return { unitCost: product.purchase_price, lineCost };
}

export async function transferStockBetweenDepartments(
  db: DbClient,
  params: {
    businessId: string;
    sourceProductId: string;
    targetDepartmentId: string;
    quantity: number;
    reason: string;
    approvedByUserId: string;
    actorName: string;
  }
): Promise<{ sourceProductId: string; targetProductId: string }> {
  if (params.quantity <= 0) {
    throw new DomainError('Transfer quantity must be greater than zero', 400);
  }

  const source = (await db
    .prepare(`SELECT * FROM products WHERE id = ? AND business_id = ?`)
    .get(params.sourceProductId, params.businessId)) as ProductRow | undefined;

  if (!source) {
    throw new DomainError('Source product not found', 404);
  }

  const targetDept = (await db
    .prepare(`SELECT id, branch_id, name FROM departments WHERE id = ? AND business_id = ?`)
    .get(params.targetDepartmentId, params.businessId)) as
    | { id: string; branch_id: string; name: string }
    | undefined;

  if (!targetDept) {
    throw new DomainError('Target department not found', 404);
  }

  await recordStockMovement(db, {
    businessId: params.businessId,
    branchId: source.branch_id,
    departmentId: source.department_id,
    productId: source.id,
    movementType: 'transfer_out',
    quantityDelta: -params.quantity,
    reason: `Transferred to ${targetDept.name}: ${params.reason}`,
    referenceType: 'transfer',
    referenceId: targetDept.id,
    performedByUserId: params.approvedByUserId,
    performedByName: params.actorName,
    approvedByUserId: params.approvedByUserId,
  });

  let targetProduct = (await db
    .prepare(
      `SELECT * FROM products WHERE business_id = ? AND department_id = ? AND LOWER(name) = LOWER(?) AND unit = ?`
    )
    .get(params.businessId, targetDept.id, source.name, source.unit)) as ProductRow | undefined;

  if (!targetProduct) {
    const newProdId = newId('prd');
    const newSku = `${source.sku}-${targetDept.name.slice(0, 3).toUpperCase()}-${Math.floor(100 + Math.random() * 900)}`;
    await db
      .prepare(
        `INSERT INTO products
         (id, business_id, branch_id, department_id, name, sku, barcode, product_type, unit, purchase_price, selling_price, opening_qty, current_qty, min_stock_level, is_available, is_active)
         VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, 0, 0, ?, 1, 1)`
      )
      .run(
        newProdId,
        params.businessId,
        targetDept.branch_id,
        targetDept.id,
        source.name,
        newSku,
        source.product_type,
        source.unit,
        source.purchase_price,
        source.selling_price,
        source.min_stock_level
      );
    targetProduct = (await db.prepare(`SELECT * FROM products WHERE id = ?`).get(newProdId)) as unknown as ProductRow;
  }

  await recordStockMovement(db, {
    businessId: params.businessId,
    branchId: targetDept.branch_id,
    departmentId: targetDept.id,
    productId: targetProduct.id,
    movementType: 'transfer_in',
    quantityDelta: params.quantity,
    reason: `Transferred from dept ${source.department_id}: ${params.reason}`,
    referenceType: 'transfer',
    referenceId: source.id,
    performedByUserId: params.approvedByUserId,
    performedByName: params.actorName,
    approvedByUserId: params.approvedByUserId,
  });

  await recordAuditLog(db, {
    businessId: params.businessId,
    branchId: source.branch_id,
    departmentId: source.department_id,
    actorUserId: params.approvedByUserId,
    actorName: params.actorName,
    action: 'stock_transfer',
    entityType: 'product',
    entityId: source.id,
    previousValue: { sourceQty: source.current_qty },
    newValue: { transferredQty: params.quantity, targetDepartmentId: targetDept.id },
  });

  return { sourceProductId: source.id, targetProductId: targetProduct.id };
}

export async function resolveProductCustodian(
  db: DbClient,
  businessId: string,
  productId: string,
  departmentId: string
): Promise<{ userId: string | null; name: string }> {
  const row = (await db
    .prepare(
      `SELECT p.custodian_user_id AS prod_cust, d.custodian_user_id AS dept_cust,
              u1.full_name AS prod_cust_name, u2.full_name AS dept_cust_name
       FROM products p
       JOIN departments d ON d.id = p.department_id
       LEFT JOIN users u1 ON u1.id = p.custodian_user_id
       LEFT JOIN users u2 ON u2.id = d.custodian_user_id
       WHERE p.id = ? AND p.business_id = ?`
    )
    .get(productId, businessId)) as
    | { prod_cust: string | null; dept_cust: string | null; prod_cust_name: string | null; dept_cust_name: string | null }
    | undefined;

  if (row?.prod_cust && row.prod_cust_name) {
    return { userId: row.prod_cust, name: row.prod_cust_name };
  }
  if (row?.dept_cust && row.dept_cust_name) {
    return { userId: row.dept_cust, name: row.dept_cust_name };
  }

  const fallback = (await db
    .prepare(
      `SELECT u.id, u.full_name FROM employees e
       JOIN users u ON u.id = e.user_id
       WHERE e.business_id = ? AND e.department_id = ? AND e.status = 'active'
       ORDER BY CASE e.role WHEN 'storekeeper' THEN 1 WHEN 'inventory_officer' THEN 2 WHEN 'supervisor' THEN 3 ELSE 4 END
       LIMIT 1`
    )
    .get(businessId, departmentId)) as { id: string; full_name: string } | undefined;

  return fallback ? { userId: fallback.id, name: fallback.full_name } : { userId: null, name: 'Unassigned Custodian' };
}

export async function recordPhysicalStockCount(
  db: DbClient,
  params: {
    businessId: string;
    productId: string;
    countedQty: number;
    shiftId?: string | null;
    countedByUserId?: string | null;
    countedByName: string;
    notes?: string;
    applyAdjustment?: boolean;
  }
): Promise<{
  auditId: string;
  expectedQty: number;
  countedQty: number;
  varianceQty: number;
  varianceValue: number;
  custodianUserId: string | null;
  custodianName: string;
  flagged: boolean;
}> {
  const product = (await db
    .prepare(
      `SELECT p.*, d.name AS department_name
       FROM products p
       JOIN departments d ON d.id = p.department_id
       WHERE p.id = ? AND p.business_id = ?`
    )
    .get(params.productId, params.businessId)) as (ProductRow & { department_name: string }) | undefined;

  if (!product) {
    throw new DomainError('Product not found in business inventory', 404);
  }
  if (params.countedQty < 0 || Number.isNaN(params.countedQty)) {
    throw new DomainError('Counted quantity must be 0 or greater', 400);
  }

  const expectedQty = Number(product.current_qty);
  const countedQty = Number(params.countedQty);
  const varianceQty = Number((countedQty - expectedQty).toFixed(4));
  const varianceValue = Number((varianceQty * Number(product.purchase_price || 0)).toFixed(2));
  const custodian = await resolveProductCustodian(db, params.businessId, product.id, product.department_id);
  const flagged = Math.abs(varianceQty) > 0.0001;

  const auditId = newId('sca');
  await db
    .prepare(
      `INSERT INTO stock_count_audits
       (id, business_id, branch_id, department_id, product_id, shift_id, expected_qty, counted_qty, variance_qty, variance_value,
        custodian_user_id, custodian_name, counted_by_user_id, counted_by_name, investigation_status, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      auditId,
      params.businessId,
      product.branch_id,
      product.department_id,
      product.id,
      params.shiftId ?? null,
      expectedQty,
      countedQty,
      varianceQty,
      varianceValue,
      custodian.userId,
      custodian.name,
      params.countedByUserId ?? null,
      params.countedByName,
      flagged ? 'flagged' : 'ok',
      params.notes ?? ''
    );

  if (flagged) {
    if (params.applyAdjustment !== false) {
      await recordStockMovement(db, {
        businessId: params.businessId,
        branchId: product.branch_id,
        departmentId: product.department_id,
        productId: product.id,
        shiftId: params.shiftId,
        movementType: 'physical_count',
        quantityDelta: varianceQty,
        reason: `Physical stock count variance (${varianceQty > 0 ? '+' : ''}${varianceQty} ${product.unit}) • Custodian: ${custodian.name}`,
        referenceType: 'stock_count_audit',
        referenceId: auditId,
        performedByUserId: params.countedByUserId,
        performedByName: params.countedByName,
      });
    }

    const shortageUnits = varianceQty < 0 ? Math.abs(varianceQty) : 0;
    const descLabel =
      varianceQty < 0
        ? `${shortageUnits}-${product.unit} shortage detected`
        : `${varianceQty}-${product.unit} surplus detected`;

    await createLossPreventionAlert(db, {
      businessId: params.businessId,
      branchId: product.branch_id,
      departmentId: product.department_id,
      employeeUserId: custodian.userId ?? params.countedByUserId ?? null,
      alertType: 'stock_variance',
      riskLevel: varianceQty < 0 ? (shortageUnits >= 5 ? 'critical' : 'high') : 'medium',
      transactionRef: auditId,
      expectedValue: expectedQty,
      actualValue: countedQty,
      difference: varianceQty,
      explanation: `${descLabel} on ${product.name} in ${product.department_name} (expected ${expectedQty} ${product.unit}, physical count ${countedQty} ${product.unit}). Stock custodian: ${custodian.name}. Flagged for investigation.`,
    });

    await evaluateRecurringShortageAlert(db, {
      businessId: params.businessId,
      branchId: product.branch_id,
      departmentId: product.department_id,
      departmentName: product.department_name,
    });
  }

  return {
    auditId,
    expectedQty,
    countedQty,
    varianceQty,
    varianceValue,
    custodianUserId: custodian.userId,
    custodianName: custodian.name,
    flagged,
  };
}
