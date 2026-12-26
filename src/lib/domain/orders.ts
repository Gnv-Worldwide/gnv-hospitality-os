import type { DbClient } from '@/lib/db/client';
import { newId } from '@/lib/db/client';
import { DomainError, generateRef, roundMoney, safeJsonParse } from '@/lib/utils/format';
import { createNotification, notifyDepartmentStaff, notifyManagement, recordAuditLog } from './audit';
import { deductInventoryForSaleItem, ProductRow } from './inventory';
import { evaluateMenuForBusiness } from '@/lib/menu/scheduler';
import { createLossPreventionAlert, evaluateRefundFrequencyAlert } from './loss-prevention';
import { getOrCreateOpenShift } from './shifts';
import { findOpenCashierSessionId } from './cashier';
import { addChargeToFolio, getOrCreateCustomerFolio, LocationType, recalculateFolioTotals } from './folios';
import { emitBusinessEvent } from '@/lib/events/bus';
import { assertBranchOperational } from './branches';
import { calculateDeliveryQuote, createDeliveryRecordForOrder } from './delivery';

export interface OrderLineInput {
  productId: string;
  quantity: number;
  servingUnit?: string;
  servingVolumeMl?: number;
  isComplimentary?: boolean;
}

export interface PaymentSplitInput {
  method: 'cash' | 'pos_card' | 'bank_transfer' | 'paystack' | 'online';
  amount: number;
  providerRef?: string;
}

export async function createAndRouteOrder(
  db: DbClient,
  params: {
    businessId: string;
    branchId: string;
    folioId?: string | null;
    customerId?: string | null;
    customerUserId?: string | null;
    customerName?: string;
    customerPhone?: string;
    orderType: 'dine_in' | 'takeaway' | 'pickup' | 'delivery' | 'room_service' | 'service' | 'event_group';
    locationType?: LocationType;
    tableId?: string | null;
    roomId?: string | null;
    tableOrRoomLabel?: string;
    deliveryAddress?: string;
    deliveryInstructions?: string;
    deliveryFee?: number;
    deliveryZoneId?: string | null;
    customerLat?: number | null;
    customerLng?: number | null;
    paymentChoice?: string;
    gatewayRef?: string;
    gatewayProvider?: string;
    verifyRoomAccessForCustomer?: boolean;
    specialInstructions?: string;
    items: OrderLineInput[];
    discountAmount?: number;
    payments?: PaymentSplitInput[];
    createdByUserId?: string | null;
    createdByName?: string;
    isCustomerSelfOrder?: boolean;
    clientTxId?: string | null;
    isStaffDiscountAuthorized?: boolean;
  }
): Promise<{
  orderId: string;
  orderRef: string;
  folioId: string;
  folioRef: string;
  subtotal: number;
  taxAmount: number;
  serviceCharge: number;
  deliveryFee: number;
  totalAmount: number;
  amountPaid: number;
  departmentOrders: Array<{ id: string; departmentId: string; departmentName: string; departmentType: string; subtotal: number }>;
  deduplicated?: boolean;
}> {
  if (params.clientTxId) {
    const existingSync = (await db
      .prepare(
        `SELECT server_entity_id, response_json FROM sync_receipts WHERE business_id = ? AND client_tx_id = ?`
      )
      .get(params.businessId, params.clientTxId)) as { server_entity_id: string; response_json: string } | undefined;
    if (existingSync) {
      const parsed = JSON.parse(existingSync.response_json);
      return { ...parsed, deduplicated: true };
    }
  }

  if (!params.items || params.items.length === 0) {
    throw new DomainError('Order must contain at least one item', 400);
  }

  const business = (await db
    .prepare(`SELECT tax_rate, service_charge_rate, supports_delivery, delivery_fee, inventory_deduction_stage, menu_mode FROM businesses WHERE id = ? AND status = 'active'`)
    .get(params.businessId)) as
    | { tax_rate: number; service_charge_rate: number; supports_delivery: number; delivery_fee: number; inventory_deduction_stage?: string; menu_mode?: string }
    | undefined;

  if (!business) {
    throw new DomainError('Business not found or inactive', 404);
  }
  const deductionStage = (business.inventory_deduction_stage || 'received') as
    | 'received'
    | 'accepted'
    | 'preparing'
    | 'completed';

  if (params.orderType === 'delivery') {
    if (business.supports_delivery === 0) {
      throw new DomainError('Delivery service is not enabled for this venue', 400, 'DELIVERY_NOT_SUPPORTED');
    }
    if (!params.deliveryAddress?.trim()) {
      throw new DomainError('Delivery address is required for delivery orders', 400, 'DELIVERY_ADDRESS_REQUIRED');
    }
  }

  const branchOp = await assertBranchOperational(db, params.businessId, params.branchId, 'orders');
  if (params.orderType === 'delivery' && !branchOp.settings.allowDelivery) {
    throw new DomainError('Delivery ordering is currently disabled for this branch.', 403, 'DELIVERY_DISABLED');
  }
  const isCustomerOrder =
    params.isCustomerSelfOrder === true ||
    !params.createdByUserId ||
    (Boolean(params.customerUserId) && params.createdByUserId === params.customerUserId);
  if (isCustomerOrder && !branchOp.settings.allowCustomerOrders) {
    throw new DomainError('Customer self-ordering is currently disabled for this branch.', 403, 'CUSTOMER_ORDERS_DISABLED');
  }

  const allowSharedCustomerCatalogue = isCustomerOrder && String(business.menu_mode || 'shared') === 'shared';
  const activeBranchesRows = allowSharedCustomerCatalogue
    ? ((await db
        .prepare(`SELECT id FROM branches WHERE business_id = ? AND is_active = 1 AND COALESCE(status, 'active') = 'active'`)
        .all(params.businessId)) as Array<{ id: string }>)
    : [];
  const activeBranchIdSet = new Set(activeBranchesRows.map((b) => String(b.id)));

  // Server-side Smart Menu schedule + sold-out enforcement
  const evaluatedMenu = allowSharedCustomerCatalogue && activeBranchesRows.length > 1
    ? await evaluateMenuForBusiness(db, {
        businessId: params.businessId,
        branchIds: Array.from(activeBranchIdSet),
        preferredBranchId: params.branchId,
        includeAllActiveBranches: true,
        includeUnavailable: true,
      })
    : await evaluateMenuForBusiness(db, {
        businessId: params.businessId,
        branchId: params.branchId,
        includeUnavailable: true,
      });
  const evalMap = new Map(evaluatedMenu.allEvaluatedItems.map((e) => [String((e as Record<string, unknown>).id), e]));

  const grouped = new Map<
    string,
    Array<{
      product: ProductRow;
      quantity: number;
      servingUnit: string;
      servingVolumeMl?: number;
      unitPrice: number;
      lineTotal: number;
      isComplimentary: boolean;
    }>
  >();

  const uniqueProductIds = Array.from(new Set(params.items.map((i) => i.productId)));
  const productPlaceholders = uniqueProductIds.map(() => '?').join(',');
  const fetchedProducts = uniqueProductIds.length
    ? ((await db
        .prepare(`SELECT * FROM products WHERE business_id = ? AND is_active = 1 AND id IN (${productPlaceholders})`)
        .all(params.businessId, ...uniqueProductIds)) as ProductRow[])
    : [];
  const productById = new Map<string, ProductRow>(fetchedProducts.map((p) => [p.id, p]));

  let subtotal = 0;

  const targetBranchDepts = allowSharedCustomerCatalogue
    ? ((await db
        .prepare(`SELECT id, type, name FROM departments WHERE business_id = ? AND branch_id = ? AND is_active = 1`)
        .all(params.businessId, params.branchId)) as Array<{ id: string; type: string; name: string }>)
    : [];
  const targetDeptByType = new Map<string, string>();
  const targetDeptByName = new Map<string, string>();
  for (const d of targetBranchDepts) {
    if (!targetDeptByType.has(String(d.type))) {
      targetDeptByType.set(String(d.type), String(d.id));
    }
    const cleanName = String(d.name || '').trim().toLowerCase();
    if (cleanName && !targetDeptByName.has(cleanName)) {
      targetDeptByName.set(cleanName, String(d.id));
    }
  }

  for (const item of params.items) {
    if (item.quantity <= 0) {
      throw new DomainError('Item quantity must be positive', 400);
    }

    const product = productById.get(item.productId);

    if (!product) {
      throw new DomainError(`Product ${item.productId} not found`, 404);
    }
    const isCrossBranchProduct = product.branch_id && String(product.branch_id) !== String(params.branchId);
    if (isCrossBranchProduct) {
      const canShareProduct = allowSharedCustomerCatalogue && activeBranchIdSet.has(String(product.branch_id));
      if (!canShareProduct) {
        throw new DomainError(
          `Product "${product.name}" does not belong to the selected branch`,
          403,
          'FORBIDDEN_BRANCH'
        );
      }
    }
    if (!product.is_available) {
      throw new DomainError(`Product "${product.name}" is currently SOLD OUT`, 409, 'PRODUCT_UNAVAILABLE');
    }

    const evalEntry = evalMap.get(product.id) as { availabilityStatus?: string; availabilityLabel?: string; canOrder?: boolean; selling_price?: number } | undefined;
    if (evalEntry && !evalEntry.canOrder) {
      throw new DomainError(
        `Menu item "${product.name}" is currently ${evalEntry.availabilityLabel || 'NOT AVAILABLE TODAY'}`,
        409,
        evalEntry.availabilityStatus === 'SOLD_OUT' ? 'PRODUCT_SOLD_OUT' : 'PRODUCT_NOT_SCHEDULED_TODAY'
      );
    }

    if (
      product.product_type !== 'service' &&
      product.is_recipe_item !== 1 &&
      product.is_fractional !== 1 &&
      product.current_qty < item.quantity
    ) {
      throw new DomainError(
        `Insufficient stock for "${product.name}". Only ${product.current_qty} ${product.unit} left.`,
        409,
        'INSUFFICIENT_STOCK'
      );
    }

    const servingUnit = item.servingUnit || product.unit;
    let unitPrice = evalEntry?.selling_price ?? product.selling_price;
    if (
      product.is_fractional === 1 &&
      servingUnit === 'bottle' &&
      product.bottle_volume_ml > 0 &&
      product.serving_size_ml > 0
    ) {
      const servingsPerBottle = product.bottle_volume_ml / product.serving_size_ml;
      unitPrice = roundMoney(product.selling_price * servingsPerBottle);
    }

    const isComplimentary = Boolean(item.isComplimentary);
    const lineTotal = isComplimentary ? 0 : roundMoney(unitPrice * item.quantity);
    subtotal = roundMoney(subtotal + lineTotal);

    let routedDeptId = product.department_id;
    if (product.branch_id && String(product.branch_id) !== String(params.branchId) && allowSharedCustomerCatalogue) {
      const srcDept = (await db
        .prepare(`SELECT type, name FROM departments WHERE id = ? AND business_id = ? LIMIT 1`)
        .get(product.department_id, params.businessId)) as { type?: string; name?: string } | undefined;
      const srcNameKey = srcDept?.name ? String(srcDept.name).trim().toLowerCase() : '';
      const mappedByName = srcNameKey ? targetDeptByName.get(srcNameKey) : undefined;
      const mappedByType =
        srcDept?.type && srcDept.type !== 'custom' ? targetDeptByType.get(String(srcDept.type)) : undefined;
      const mappedId = mappedByName || mappedByType;
      if (!mappedId) {
        throw new DomainError(
          `The selected branch does not have an active "${srcDept?.name || srcDept?.type || 'matching'}" department configured to prepare "${product.name}". Please add that department to the branch or switch to a branch that serves this item.`,
          409,
          'BRANCH_DEPARTMENT_MISSING'
        );
      }
      routedDeptId = mappedId;
    }

    const bucket = grouped.get(routedDeptId) ?? [];
    bucket.push({
      product,
      quantity: item.quantity,
      servingUnit,
      servingVolumeMl: item.servingVolumeMl,
      unitPrice,
      lineTotal,
      isComplimentary,
    });
    grouped.set(routedDeptId, bucket);
  }

  const discountAmount = roundMoney(Math.max(0, params.discountAmount ?? 0));
  if (discountAmount > 0 && !params.isStaffDiscountAuthorized) {
    if (params.createdByUserId) {
      await createLossPreventionAlert(db, {
        businessId: params.businessId,
        branchId: params.branchId,
        employeeUserId: params.createdByUserId,
        alertType: 'unauthorized_discount',
        riskLevel: 'high',
        expectedValue: subtotal,
        actualValue: subtotal - discountAmount,
        difference: discountAmount,
        explanation: `Unauthorized discount of ${discountAmount} applied by ${params.createdByName || 'Staff'} on order subtotal ${subtotal}.`,
      });
    }
    throw new DomainError('You are not authorized to apply order discounts', 403, 'UNAUTHORIZED_DISCOUNT');
  }

  const taxableBase = Math.max(0, subtotal - discountAmount);
  const taxAmount = roundMoney(taxableBase * (business.tax_rate / 100));
  const serviceCharge = roundMoney(taxableBase * (business.service_charge_rate / 100));
  let deliveryQuote: Awaited<ReturnType<typeof calculateDeliveryQuote>> | null = null;
  let deliveryFee = 0;
  if (params.orderType === 'delivery') {
    if (params.deliveryFee !== undefined) {
      deliveryFee = roundMoney(Math.max(0, params.deliveryFee));
    } else {
      deliveryQuote = await calculateDeliveryQuote(db, {
        businessId: params.businessId,
        branchId: params.branchId,
        zoneId: params.deliveryZoneId || null,
        orderSubtotal: subtotal,
        customerLat: params.customerLat ?? null,
        customerLng: params.customerLng ?? null,
      });
      if (!deliveryQuote.deliverable) {
        throw new DomainError(deliveryQuote.reason || 'Order does not meet delivery requirements.', 400, 'DELIVERY_NOT_ELIGIBLE');
      }
      deliveryFee = deliveryQuote.customerFee;
    }
  }
  const totalAmount = roundMoney(taxableBase + taxAmount + serviceCharge + deliveryFee);

  const paymentsList = params.payments ?? [];
  const amountPaid = roundMoney(paymentsList.reduce((acc, p) => acc + Math.max(0, p.amount), 0));
  const paymentStatus =
    amountPaid <= 0 ? 'unpaid' : amountPaid + 0.01 >= totalAmount ? 'paid' : 'partial';

  const orderId = newId('ord');
  const orderRef = generateRef('ORD');

  let resolvedPhone = params.customerPhone || '';
  if (!resolvedPhone && params.customerId) {
    const cust = (await db
      .prepare(`SELECT phone FROM customers WHERE id = ?`)
      .get(params.customerId)) as { phone: string } | undefined;
    resolvedPhone = cust?.phone || '';
  }

  let resolvedRoomId = params.roomId ?? null;
  let resolvedFolioId = params.folioId ?? null;
  let resolvedLabel = params.tableOrRoomLabel || '';

  if (params.tableId) {
    const tbl = (await db
      .prepare(`SELECT id, branch_id FROM tables WHERE id = ? AND business_id = ? LIMIT 1`)
      .get(params.tableId, params.businessId)) as { id: string; branch_id: string } | undefined;
    if (!tbl || String(tbl.branch_id) !== params.branchId) {
      throw new DomainError('Selected dining table does not belong to this branch.', 403, 'FORBIDDEN_BRANCH');
    }
  }
  if (resolvedRoomId) {
    const rmCheck = (await db
      .prepare(`SELECT id, branch_id FROM rooms WHERE id = ? AND business_id = ? LIMIT 1`)
      .get(resolvedRoomId, params.businessId)) as { id: string; branch_id: string } | undefined;
    if (!rmCheck || String(rmCheck.branch_id) !== params.branchId) {
      throw new DomainError('Selected room does not belong to this branch.', 403, 'FORBIDDEN_BRANCH');
    }
  }

  if (params.paymentChoice === 'charge_to_room' || (params.orderType === 'room_service' && params.verifyRoomAccessForCustomer)) {
    const roomQueryNum = resolvedLabel.replace(/^Room\s+/i, '').trim();
    const resRow = (await db
      .prepare(
        `SELECT r.id AS reservation_id, r.room_id, r.folio_id, rm.room_number
         FROM reservations r
         JOIN rooms rm ON rm.id = r.room_id
         WHERE r.business_id = ?
           AND r.branch_id = ?
           AND rm.branch_id = ?
           AND r.status IN ('confirmed', 'checked_in')
           AND (? = '' OR r.customer_id = ?)
           AND ((? != '' AND r.room_id = ?) OR (? != '' AND LOWER(rm.room_number) = LOWER(?)))
         ORDER BY CASE WHEN r.status = 'checked_in' THEN 0 ELSE 1 END, r.created_at DESC
         LIMIT 1`
      )
      .get(
        params.businessId,
        params.branchId,
        params.branchId,
        params.customerId || '',
        params.customerId || '',
        resolvedRoomId || '',
        resolvedRoomId || '',
        roomQueryNum,
        roomQueryNum
      )) as { reservation_id: string; room_id: string; folio_id: string | null; room_number: string } | undefined;

    if (!resRow) {
      throw new DomainError(
        'Room account verification failed: an active reservation or checked-in stay for this room is required.',
        403,
        'ROOM_ACCOUNT_NOT_VERIFIED'
      );
    }
    resolvedRoomId = resRow.room_id;
    resolvedFolioId = resRow.folio_id || resolvedFolioId;
    resolvedLabel = resolvedLabel || `Room ${resRow.room_number}`;
  }

  const folio = await getOrCreateCustomerFolio(db, {
    businessId: params.businessId,
    branchId: params.branchId,
    folioId: resolvedFolioId,
    customerId: params.customerId,
    customerName: params.customerName || 'Guest',
    customerPhone: resolvedPhone,
    folioType: resolvedRoomId ? 'room_folio' : params.tableId ? 'table_bill' : 'walk_in_bill',
    locationType:
      params.locationType ||
      (resolvedRoomId ? 'hotel_room' : params.tableId ? 'restaurant_table' : params.orderType === 'takeaway' ? 'takeaway' : 'walk_in'),
    roomId: resolvedRoomId,
    tableId: params.tableId,
    locationLabel: resolvedLabel,
    createdByUserId: params.createdByUserId,
  });

  await db
    .prepare(
      `INSERT INTO orders
       (id, order_ref, business_id, branch_id, customer_id, customer_name, order_type, table_id, room_id, table_or_room_label,
        special_instructions, subtotal, discount_amount, tax_amount, service_charge, delivery_fee, delivery_address, delivery_instructions,
        delivery_zone_id, customer_lat, customer_lng,
        total_amount, amount_paid, payment_status, payment_choice, gateway_ref, gateway_provider, status, folio_id, client_tx_id, created_by_user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?, ?)`
    )
    .run(
      orderId,
      orderRef,
      params.businessId,
      params.branchId,
      params.customerId ?? null,
      params.customerName || 'Guest',
      params.orderType,
      params.tableId ?? null,
      resolvedRoomId,
      resolvedLabel,
      params.specialInstructions ?? '',
      subtotal,
      discountAmount,
      taxAmount,
      serviceCharge,
      deliveryFee,
      params.deliveryAddress ?? '',
      params.deliveryInstructions ?? '',
      deliveryQuote?.zoneId ?? params.deliveryZoneId ?? null,
      params.customerLat ?? null,
      params.customerLng ?? null,
      totalAmount,
      amountPaid,
      paymentStatus,
      params.paymentChoice ?? '',
      params.gatewayRef ?? '',
      params.gatewayProvider ?? '',
      folio.id,
      params.clientTxId ?? null,
      params.createdByUserId ?? null
    );

  if (params.orderType === 'delivery') {
    const isCodOrUnpaid = params.paymentChoice === 'pay_on_delivery' || (paymentStatus !== 'paid' && !params.gatewayRef);
    await createDeliveryRecordForOrder(db, {
      businessId: params.businessId,
      branchId: params.branchId,
      orderId,
      customerId: params.customerId ?? null,
      zoneId: deliveryQuote?.zoneId ?? params.deliveryZoneId ?? null,
      deliveryAddress: params.deliveryAddress || '',
      deliveryLat: params.customerLat ?? null,
      deliveryLng: params.customerLng ?? null,
      deliveryInstructions: params.deliveryInstructions || '',
      deliveryFee,
      deliveryFeeBearer: deliveryQuote?.feeBearer,
      cashExpected: isCodOrUnpaid ? Math.max(0, roundMoney(totalAmount - amountPaid)) : 0,
      estimatedDeliveryMinutes: deliveryQuote?.estimatedDeliveryMinutes ?? 40,
    });
  }

  const deptOrderSummaries: Array<{
    id: string;
    departmentId: string;
    departmentName: string;
    departmentType: string;
    subtotal: number;
  }> = [];

  const deptIds = Array.from(grouped.keys());
  const deptPlaceholders = deptIds.map(() => '?').join(',');
  const fetchedDepts = deptIds.length
    ? ((await db
        .prepare(`SELECT id, name, type, response_sla_minutes, default_prep_minutes FROM departments WHERE business_id = ? AND id IN (${deptPlaceholders})`)
        .all(params.businessId, ...deptIds)) as Array<{ id: string; name: string; type: string; response_sla_minutes?: number; default_prep_minutes?: number }>)
    : [];
  const deptById = new Map(fetchedDepts.map((d) => [d.id, d]));

  for (const [departmentId, lines] of grouped.entries()) {
    const dept = deptById.get(departmentId);

    if (!dept) {
      throw new DomainError(`Department ${departmentId} not found`, 404);
    }

    const shift = await getOrCreateOpenShift(db, {
      businessId: params.businessId,
      branchId: params.branchId,
      departmentId,
      openedByUserId: params.createdByUserId,
    });

    const deptOrderId = newId('dord');
    const deptSubtotal = roundMoney(lines.reduce((acc, l) => acc + l.lineTotal, 0));
    const slaMins = Math.max(1, Number(dept.response_sla_minutes ?? 5));
    const responseDeadlineIso = new Date(Date.now() + slaMins * 60_000).toISOString();

    await db
      .prepare(
        `INSERT INTO department_orders (id, order_id, business_id, branch_id, department_id, shift_id, status, subtotal, response_deadline_at)
         VALUES (?, ?, ?, ?, ?, ?, 'received', ?, ?)`
      )
      .run(deptOrderId, orderId, params.businessId, params.branchId, departmentId, shift.id, deptSubtotal, responseDeadlineIso);

    for (const line of lines) {
      let unitCost = Number(line.product.purchase_price || 0);
      let lineCost = roundMoney(unitCost * line.quantity);
      let deductedFlag = 0;

      if (deductionStage === 'received') {
        const deducted = await deductInventoryForSaleItem(db, {
          businessId: params.businessId,
          branchId: String(line.product.branch_id || params.branchId),
          departmentId: String(line.product.department_id || departmentId),
          product: line.product,
          quantity: line.quantity,
          servingUnit: line.servingUnit,
          servingVolumeMl: line.servingVolumeMl,
          shiftId: shift.id,
          orderId,
          performedByUserId: params.createdByUserId,
          performedByName: params.createdByName,
          clientTxId: params.clientTxId,
        });
        unitCost = deducted.unitCost;
        lineCost = deducted.lineCost;
        deductedFlag = 1;
      }

      await db
        .prepare(
          `INSERT INTO order_items
           (id, order_id, department_order_id, product_id, product_name, quantity, serving_unit, unit_price, unit_cost, line_total, line_cost, status, is_complimentary, inventory_deducted)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?)`
        )
        .run(
          newId('oi'),
          orderId,
          deptOrderId,
          line.product.id,
          line.product.name,
          line.quantity,
          line.servingUnit,
          line.unitPrice,
          unitCost,
          line.lineTotal,
          lineCost,
          line.isComplimentary ? 1 : 0,
          deductedFlag
        );
    }

    const ratio = subtotal > 0 ? deptSubtotal / subtotal : 1 / grouped.size;
    const deptTax = roundMoney(taxAmount * ratio);
    const deptService = roundMoney(serviceCharge * ratio);
    const deptDelivery = roundMoney(deliveryFee * ratio);
    const deptDiscount = roundMoney(discountAmount * ratio);
    const deptGrossTotal = roundMoney(Math.max(0, deptSubtotal - deptDiscount + deptTax + deptService + deptDelivery));
    const deptPaid = roundMoney(amountPaid * ratio);

    await addChargeToFolio(db, {
      businessId: params.businessId,
      branchId: params.branchId,
      folioId: folio.id,
      departmentId,
      departmentName: dept.name,
      sourceType: 'order',
      sourceId: orderId,
      description: `${lines.map((l) => `${l.quantity}x ${l.product.name}`).join(', ')}${deptDelivery > 0 ? ' (+ Delivery)' : ''}`,
      quantity: lines.reduce((acc, l) => acc + l.quantity, 0),
      unitPrice: roundMoney(deptSubtotal / Math.max(1, lines.reduce((acc, l) => acc + l.quantity, 0))),
      taxAmount: deptTax,
      serviceCharge: roundMoney(deptService + deptDelivery),
      discountAmount: deptDiscount,
      totalAmount: deptGrossTotal + deptDiscount,
      amountPaid: deptPaid,
      locationLabel: resolvedLabel || params.orderType.replace('_', ' '),
      notes: params.specialInstructions || params.deliveryAddress || '',
      employeeUserId: params.createdByUserId,
      employeeName: params.createdByName || params.customerName || 'Staff',
      clientTxId: params.clientTxId,
    });

    deptOrderSummaries.push({
      id: deptOrderId,
      departmentId,
      departmentName: dept.name,
      departmentType: dept.type,
      subtotal: deptSubtotal,
    });

    await notifyDepartmentStaff(db, params.businessId, departmentId, {
      category: 'new_order',
      title: `New ${dept.name} Order: ${orderRef}`,
      message: `${lines.length} item(s) (${params.orderType.replace('_', ' ')}${params.tableOrRoomLabel ? ` • ${params.tableOrRoomLabel}` : ''}).`,
      linkUrl: '/staff',
    });

    emitBusinessEvent({
      type: 'order_status',
      businessId: params.businessId,
      branchId: params.branchId,
      departmentId,
      departmentName: dept.name,
      customerId: params.customerId ?? undefined,
      reference: orderRef,
      amount: deptGrossTotal,
      summary: `New ${dept.name} order ${orderRef} (${lines.length} item(s))`,
      timestamp: new Date().toISOString(),
    });
  }

  if (paymentsList.length > 0 && deptOrderSummaries.length > 0) {
    const primaryDeptId = deptOrderSummaries[0].departmentId;
    const primaryShift = await getOrCreateOpenShift(db, {
      businessId: params.businessId,
      branchId: params.branchId,
      departmentId: primaryDeptId,
    });

    const cashierSessionId = await findOpenCashierSessionId(db, params.businessId, params.createdByUserId, primaryDeptId);
    const receiptNum = generateRef('RCP');
    for (const pay of paymentsList) {
      if (pay.amount <= 0) continue;
      await db
        .prepare(
          `INSERT INTO payments
           (id, payment_ref, business_id, branch_id, department_id, shift_id, order_id, folio_id, receipt_number, payment_method, payment_type, amount, status, provider_ref, recorded_by_user_id, recorded_by_name, cashier_session_id, client_tx_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'payment', ?, 'completed', ?, ?, ?, ?, ?)`
        )
        .run(
          newId('pay'),
          generateRef('PAY'),
          params.businessId,
          params.branchId,
          primaryDeptId,
          primaryShift.id,
          orderId,
          folio.id,
          receiptNum,
          pay.method,
          roundMoney(pay.amount),
          pay.providerRef ?? '',
          params.createdByUserId ?? null,
          params.createdByName || params.customerName || 'Staff',
          cashierSessionId,
          params.clientTxId ?? null
        );
    }
    await recalculateFolioTotals(db, folio.id);
    emitBusinessEvent({
      type: 'payment',
      businessId: params.businessId,
      branchId: params.branchId,
      departmentName: deptOrderSummaries[0].departmentName,
      reference: receiptNum,
      amount: amountPaid,
      summary: `Payment ${receiptNum} (${amountPaid}) recorded on order ${orderRef}`,
      timestamp: new Date().toISOString(),
    });
  }

  if (params.customerUserId) {
    await createNotification(db, {
      businessId: params.businessId,
      recipientUserId: params.customerUserId,
      recipientRole: 'customer',
      category: 'order_confirmed',
      title: `Order ${orderRef} Received`,
      message: `Your order has been routed to ${deptOrderSummaries.map((d) => d.departmentName).join(', ')}. Total: ${totalAmount}.`,
      linkUrl: '/customer?tab=orders',
    });
  }

  await recordAuditLog(db, {
    businessId: params.businessId,
    branchId: params.branchId,
    actorUserId: params.createdByUserId,
    actorName: params.createdByName || params.customerName || 'Customer',
    action: 'order_created',
    entityType: 'order',
    entityId: orderId,
    newValue: { orderRef, totalAmount, departments: deptOrderSummaries.map((d) => d.departmentName) },
  });

  const result = {
    orderId,
    orderRef,
    folioId: folio.id,
    folioRef: folio.folio_ref,
    subtotal,
    taxAmount,
    serviceCharge,
    deliveryFee,
    totalAmount,
    amountPaid,
    departmentOrders: deptOrderSummaries,
  };

  if (params.clientTxId) {
    await db
      .prepare(
        `INSERT INTO sync_receipts (id, business_id, client_tx_id, entity_type, server_entity_id, response_json)
         VALUES (?, ?, ?, 'order', ?, ?)`
      )
      .run(newId('syn'), params.businessId, params.clientTxId, orderId, JSON.stringify(result));
  }

  return result;
}

export async function updateDepartmentOrderStatus(
  db: DbClient,
  params: {
    businessId: string;
    departmentOrderId: string;
    newStatus: 'received' | 'accepted' | 'preparing' | 'ready' | 'out_for_delivery' | 'served' | 'completed' | 'cancelled';
    actorUserId: string;
    actorName: string;
    reason?: string;
  }
): Promise<{ masterStatus: string; orderId: string }> {
  const deptOrder = (await db
    .prepare(
      `SELECT dq.*, o.order_ref, o.payment_status, o.amount_paid, o.customer_id, c.user_id AS customer_user_id, d.name AS dept_name
       FROM department_orders dq
       JOIN orders o ON o.id = dq.order_id
       JOIN departments d ON d.id = dq.department_id
       LEFT JOIN customers c ON c.id = o.customer_id
       WHERE dq.id = ? AND dq.business_id = ?`
    )
    .get(params.departmentOrderId, params.businessId)) as Record<string, unknown> | undefined;

  if (!deptOrder) {
    throw new DomainError('Department order not found', 404);
  }

  const prevStatus = String(deptOrder.status);
  if (prevStatus === 'cancelled') {
    throw new DomainError('Cancelled orders cannot be modified', 409);
  }

  const dbStatus = params.newStatus === 'out_for_delivery' ? 'ready' : params.newStatus;
  const stageNowIso = new Date().toISOString();

  await db
    .prepare(
      `UPDATE department_orders
       SET status = ?,
           handled_by_user_id = ?,
           prep_started_at = CASE WHEN ? = 'preparing' AND prep_started_at IS NULL THEN ? ELSE prep_started_at END,
           prep_completed_at = CASE WHEN ? IN ('ready','served','completed') AND prep_completed_at IS NULL THEN ? ELSE prep_completed_at END,
           updated_at = datetime('now')
       WHERE id = ?`
    )
    .run(dbStatus, params.actorUserId, dbStatus, stageNowIso, dbStatus, stageNowIso, params.departmentOrderId);

  await db
    .prepare(`UPDATE order_items SET status = ? WHERE department_order_id = ?`)
    .run(dbStatus, params.departmentOrderId);

  // Configured inventory deduction stage enforcement (strictly single-use via inventory_deducted = 0)
  if (params.newStatus !== 'cancelled') {
    const bizPolicy = (await db
      .prepare(`SELECT inventory_deduction_stage FROM businesses WHERE id = ?`)
      .get(params.businessId)) as { inventory_deduction_stage?: string } | undefined;
    const configuredStage = bizPolicy?.inventory_deduction_stage || 'received';
    const stageRanks: Record<string, number> = {
      received: 0,
      accepted: 1,
      preparing: 2,
      ready: 3,
      served: 4,
      completed: 5,
    };
    const currentRank = stageRanks[dbStatus] ?? 0;
    const targetRank = stageRanks[configuredStage] ?? 0;

    if (currentRank >= targetRank) {
      const pendingItems = (await db
        .prepare(`SELECT * FROM order_items WHERE department_order_id = ? AND inventory_deducted = 0`)
        .all(params.departmentOrderId)) as Array<Record<string, unknown>>;

      for (const oi of pendingItems) {
        const product = (await db
          .prepare(`SELECT * FROM products WHERE id = ? AND business_id = ?`)
          .get(String(oi.product_id), params.businessId)) as ProductRow | undefined;
        if (!product) continue;

        const deducted = await deductInventoryForSaleItem(db, {
          businessId: params.businessId,
          branchId: String(product.branch_id || deptOrder.branch_id),
          departmentId: String(product.department_id || deptOrder.department_id),
          product,
          quantity: Number(oi.quantity),
          servingUnit: String(oi.serving_unit || product.unit),
          shiftId: deptOrder.shift_id ? String(deptOrder.shift_id) : undefined,
          orderId: String(deptOrder.order_id),
          performedByUserId: params.actorUserId,
          performedByName: params.actorName,
        });

        await db
          .prepare(`UPDATE order_items SET unit_cost = ?, line_cost = ?, inventory_deducted = 1 WHERE id = ? AND inventory_deducted = 0`)
          .run(deducted.unitCost, deducted.lineCost, String(oi.id));
      }
    }
  }

  if (params.newStatus === 'cancelled') {
    if (!params.reason?.trim()) {
      throw new DomainError('A cancellation reason is required', 400, 'REASON_REQUIRED');
    }
    if (['preparing', 'ready', 'served', 'completed'].includes(prevStatus)) {
      throw new DomainError(
        `Order is already "${prevStatus}". Prepared or served charges cannot be cancelled directly — submit a Management Sale Reversal approval request.`,
        409,
        'REVERSAL_APPROVAL_REQUIRED'
      );
    }
    if (Number(deptOrder.amount_paid) <= 0) {
      await db
        .prepare(
          `UPDATE folio_charges SET payment_status = 'reversed', notes = COALESCE(notes, '') || ?, updated_at = datetime('now')
           WHERE source_type = 'order' AND source_id = ? AND department_id = ? AND payment_status = 'unpaid'`
        )
        .run(` [Cancelled: ${params.reason}]`, String(deptOrder.order_id), String(deptOrder.department_id));

      const ordRow = (await db
        .prepare(`SELECT folio_id FROM orders WHERE id = ?`)
        .get(String(deptOrder.order_id))) as { folio_id: string | null } | undefined;
      if (ordRow?.folio_id) {
        await recalculateFolioTotals(db, ordRow.folio_id);
      }
    }
  }

  if (params.newStatus === 'cancelled' && Number(deptOrder.amount_paid) > 0) {
    await createLossPreventionAlert(db, {
      businessId: params.businessId,
      branchId: String(deptOrder.branch_id),
      departmentId: String(deptOrder.department_id),
      employeeUserId: params.actorUserId,
      alertType: 'cancelled_after_payment',
      riskLevel: 'high',
      transactionRef: String(deptOrder.order_ref),
      expectedValue: Number(deptOrder.amount_paid),
      actualValue: 0,
      difference: Number(deptOrder.amount_paid),
      explanation: `Order ${deptOrder.order_ref} (${deptOrder.dept_name}) was cancelled by ${params.actorName} after payment of ${deptOrder.amount_paid} had been recorded. Reason: ${params.reason || 'Not specified'}.`,
    });
  }

  const siblingStatuses = (await db
    .prepare(`SELECT status FROM department_orders WHERE order_id = ?`)
    .all(String(deptOrder.order_id))) as Array<{ status: string }>;

  const statusOrder = ['received', 'accepted', 'preparing', 'ready', 'served', 'completed'];
  let masterStatus = params.newStatus;
  if (siblingStatuses.every((s) => s.status === 'cancelled')) {
    masterStatus = 'cancelled';
  } else {
    const activeStatuses = siblingStatuses.filter((s) => s.status !== 'cancelled');
    let minIdx = statusOrder.length - 1;
    for (const s of activeStatuses) {
      const idx = statusOrder.indexOf(s.status);
      if (idx !== -1 && idx < minIdx) minIdx = idx;
    }
    masterStatus = statusOrder[minIdx] as typeof params.newStatus;
  }

  const nextStage =
    params.newStatus === 'out_for_delivery'
      ? 'out_for_delivery'
      : ['served', 'completed', 'cancelled'].includes(params.newStatus)
        ? ''
        : null;

  if (nextStage !== null) {
    await db
      .prepare(`UPDATE orders SET status = ?, fulfillment_stage = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(masterStatus, nextStage, String(deptOrder.order_id));
  } else {
    await db
      .prepare(`UPDATE orders SET status = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(masterStatus, String(deptOrder.order_id));
  }

  if (masterStatus === 'ready') {
    await db
      .prepare(
        `UPDATE deliveries
         SET status = CASE WHEN status = 'awaiting_prep' THEN 'awaiting_rider' ELSE status END,
             updated_at = ?
         WHERE order_id = ? AND business_id = ?`
      )
      .run(new Date().toISOString(), String(deptOrder.order_id), params.businessId);
  }

  if (deptOrder.customer_user_id) {
    await createNotification(db, {
      businessId: params.businessId,
      recipientUserId: String(deptOrder.customer_user_id),
      recipientRole: 'customer',
      category: 'order_status',
      title: `Order ${deptOrder.order_ref} Update`,
      message: `${deptOrder.dept_name} status changed to "${params.newStatus.toUpperCase()}".`,
      linkUrl: '/customer?tab=orders',
    });
  }

  emitBusinessEvent({
    type: 'order_status',
    businessId: params.businessId,
    branchId: String(deptOrder.branch_id),
    departmentId: String(deptOrder.department_id),
    departmentName: String(deptOrder.dept_name),
    customerId: deptOrder.customer_id ? String(deptOrder.customer_id) : undefined,
    reference: String(deptOrder.order_ref),
    summary: `Order ${deptOrder.order_ref} (${deptOrder.dept_name}) updated to ${params.newStatus}`,
    timestamp: new Date().toISOString(),
  });

  await recordAuditLog(db, {
    businessId: params.businessId,
    branchId: String(deptOrder.branch_id),
    departmentId: String(deptOrder.department_id),
    actorUserId: params.actorUserId,
    actorName: params.actorName,
    action: 'department_order_status_updated',
    entityType: 'department_order',
    entityId: params.departmentOrderId,
    previousValue: { status: prevStatus },
    newValue: { status: params.newStatus, reason: params.reason || '' },
  });

  return { masterStatus, orderId: String(deptOrder.order_id) };
}

export async function processOrderPaymentOrRefund(
  db: DbClient,
  params: {
    businessId: string;
    orderId: string;
    departmentId: string;
    paymentMethod: 'cash' | 'pos_card' | 'bank_transfer' | 'paystack' | 'online';
    paymentType: 'payment' | 'refund';
    amount: number;
    actorUserId: string;
    actorName: string;
    notes?: string;
    clientTxId?: string | null;
  }
): Promise<{ paymentRef: string; newAmountPaid: number; paymentStatus: string; deduplicated?: boolean }> {
  const reqAmount = roundMoney(params.amount);
  if (!Number.isFinite(reqAmount) || reqAmount <= 0) {
    throw new DomainError('Amount must be greater than zero', 400);
  }
  if (params.paymentType === 'refund' && (params.paymentMethod === 'paystack' || params.paymentMethod === 'online')) {
    throw new DomainError(
      'Online Paystack refunds must be executed through the Folio Refund endpoint so gateway state stays reconciled.',
      400,
      'ONLINE_REFUND_USE_FOLIO_API'
    );
  }

  if (params.clientTxId) {
    const existingSync = (await db
      .prepare(
        `SELECT server_entity_id, entity_type, response_json
         FROM sync_receipts
         WHERE business_id = ? AND client_tx_id = ?`
      )
      .get(params.businessId, params.clientTxId)) as
      | { server_entity_id: string; entity_type: string; response_json: string }
      | undefined;
    if (existingSync) {
      const prev = safeJsonParse<Record<string, unknown>>(existingSync.response_json, {});
      if (existingSync.server_entity_id !== params.orderId) {
        throw new DomainError(
          'Idempotency key collision: transaction already recorded for another order.',
          409,
          'IDEMPOTENCY_COLLISION'
        );
      }
      if (
        typeof prev.requestedAmount === 'number' &&
        Math.abs(Number(prev.requestedAmount) - reqAmount) > 0.01
      ) {
        throw new DomainError(
          'Idempotency key collision: payment amount mismatch for existing transaction.',
          409,
          'IDEMPOTENCY_AMOUNT_MISMATCH'
        );
      }
      return {
        paymentRef: String(prev.paymentRef || ''),
        newAmountPaid: Number(prev.newAmountPaid || 0),
        paymentStatus: String(prev.paymentStatus || 'paid'),
        deduplicated: true,
      };
    }
  }

  const lockSuffix = db.dialect === 'postgres' ? ' FOR UPDATE' : '';
  const order = (await db
    .prepare(`SELECT * FROM orders WHERE id = ? AND business_id = ?${lockSuffix}`)
    .get(params.orderId, params.businessId)) as Record<string, unknown> | undefined;

  if (!order) {
    throw new DomainError('Order not found', 404);
  }
  const orderStatus = String(order.status || '');
  if (params.paymentType === 'payment' && (orderStatus === 'cancelled' || orderStatus === 'rejected')) {
    throw new DomainError(`Cannot collect payment on a ${orderStatus} order.`, 409, 'ORDER_NOT_PAYABLE');
  }

  const totalAmount = roundMoney(Number(order.total_amount || 0));
  const currentPaid = roundMoney(Number(order.amount_paid || 0));
  const remainingBalance = roundMoney(Math.max(0, totalAmount - currentPaid));

  if (params.paymentType === 'payment') {
    if (String(order.payment_status) === 'paid' || remainingBalance <= 0.01) {
      throw new DomainError(
        'This order is already fully PAID. Duplicate collection blocked.',
        409,
        'ALREADY_PAID'
      );
    }
    if (reqAmount > remainingBalance + 0.01) {
      throw new DomainError(
        `Payment (${reqAmount}) exceeds outstanding order balance (${remainingBalance}).`,
        400,
        'OVERPAYMENT_BLOCKED'
      );
    }
  } else {
    if (reqAmount > currentPaid + 0.01) {
      throw new DomainError(
        `Refund (${reqAmount}) cannot exceed total paid on this order (${currentPaid}).`,
        400,
        'REFUND_EXCEEDS_PAID'
      );
    }
  }

  const shift = await getOrCreateOpenShift(db, {
    businessId: params.businessId,
    branchId: String(order.branch_id),
    departmentId: params.departmentId,
    openedByUserId: params.actorUserId,
  });

  const paymentRef = generateRef(params.paymentType === 'refund' ? 'RFD' : 'PAY');
  const signedAmount = params.paymentType === 'refund' ? -reqAmount : reqAmount;
  const cashierSessionId = await findOpenCashierSessionId(db, params.businessId, params.actorUserId, params.departmentId);
  const orderFolioId = order.folio_id ? String(order.folio_id) : null;
  const receiptNum = generateRef('RCP');

  const newAmountPaid = roundMoney(Math.max(0, currentPaid + signedAmount));
  const paymentStatus =
    params.paymentType === 'refund' && newAmountPaid <= 0.01
      ? 'refunded'
      : newAmountPaid + 0.01 >= totalAmount
        ? 'paid'
        : newAmountPaid > 0
          ? 'partial'
          : 'unpaid';

  // Conditional atomic update guards against concurrent settlement/refund races across both SQLite & PostgreSQL
  const updRes = await db
    .prepare(
      `UPDATE orders
       SET amount_paid = ?, payment_status = ?, updated_at = datetime('now')
       WHERE id = ? AND business_id = ? AND ABS(COALESCE(amount_paid, 0) - ?) < 0.01`
    )
    .run(newAmountPaid, paymentStatus, params.orderId, params.businessId, currentPaid);

  if (Number(updRes.changes || 0) === 0) {
    throw new DomainError('Concurrent order payment conflict detected; please refresh and retry.', 409, 'CONCURRENT_PAYMENT_CONFLICT');
  }

  await db
    .prepare(
      `INSERT INTO payments
       (id, payment_ref, business_id, branch_id, department_id, shift_id, order_id, folio_id, receipt_number, payment_method, payment_type, amount, status, notes, recorded_by_user_id, recorded_by_name, cashier_session_id, client_tx_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?)`
    )
    .run(
      newId('pay'),
      paymentRef,
      params.businessId,
      String(order.branch_id),
      params.departmentId,
      shift.id,
      params.orderId,
      orderFolioId,
      receiptNum,
      params.paymentMethod,
      params.paymentType,
      Math.abs(signedAmount),
      params.notes ?? '',
      params.actorUserId,
      params.actorName,
      cashierSessionId,
      params.clientTxId ?? null
    );

  if (orderFolioId) {
    const chgs = (await db
      .prepare(`SELECT id, total_amount, discount_amount, amount_paid FROM folio_charges WHERE folio_id = ? AND source_type = 'order' AND source_id = ?`)
      .all(orderFolioId, params.orderId)) as Array<{ id: string; total_amount: number; discount_amount: number; amount_paid: number }>;
    let rem = signedAmount;
    for (const c of chgs) {
      if (Math.abs(rem) < 0.01) break;
      const cap = rem > 0 ? Math.max(0, c.total_amount - c.discount_amount - c.amount_paid) : c.amount_paid;
      const delta = rem > 0 ? Math.min(cap, rem) : -Math.min(cap, Math.abs(rem));
      const np = roundMoney(Math.max(0, c.amount_paid + delta));
      const ns = params.paymentType === 'refund' && np <= 0 ? 'refunded' : np + 0.01 >= c.total_amount - c.discount_amount ? 'paid' : np > 0 ? 'partial' : 'unpaid';
      await db
        .prepare(`UPDATE folio_charges SET amount_paid = ?, payment_status = ?, updated_at = datetime('now') WHERE id = ?`)
        .run(np, ns, c.id);
      rem = roundMoney(rem - delta);
    }
    await recalculateFolioTotals(db, orderFolioId);
  }

  emitBusinessEvent({
    type: params.paymentType === 'refund' ? 'refund' : 'payment',
    businessId: params.businessId,
    branchId: String(order.branch_id),
    reference: paymentRef,
    amount: Math.abs(signedAmount),
    summary: `${params.paymentType === 'refund' ? 'Refund' : 'Payment'} ${paymentRef} (${Math.abs(signedAmount)}) on ${order.order_ref} by ${params.actorName}`,
    timestamp: new Date().toISOString(),
  });

  if (params.paymentType === 'refund') {
    await evaluateRefundFrequencyAlert(db, {
      businessId: params.businessId,
      branchId: String(order.branch_id),
      departmentId: params.departmentId,
      employeeUserId: params.actorUserId,
      employeeName: params.actorName,
      transactionRef: paymentRef,
      refundAmount: params.amount,
    });
    await notifyManagement(db, params.businessId, {
      category: 'refund',
      title: `Refund Issued: ${paymentRef}`,
      message: `${params.actorName} refunded ${params.amount} on order ${order.order_ref}.`,
      linkUrl: '/manager?tab=sales',
    });
  }

  await recordAuditLog(db, {
    businessId: params.businessId,
    branchId: String(order.branch_id),
    departmentId: params.departmentId,
    actorUserId: params.actorUserId,
    actorName: params.actorName,
    action: params.paymentType === 'refund' ? 'order_refund_issued' : 'order_payment_recorded',
    entityType: 'order',
    entityId: params.orderId,
    previousValue: { amountPaid: order.amount_paid, paymentStatus: order.payment_status },
    newValue: { amountPaid: newAmountPaid, paymentStatus, paymentRef },
  });

  if (params.clientTxId) {
    await db
      .prepare(
        `INSERT INTO sync_receipts (id, business_id, client_tx_id, entity_type, server_entity_id, response_json)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        newId('syn'),
        params.businessId,
        params.clientTxId,
        params.paymentType === 'refund' ? 'order_refund' : 'order_payment',
        params.orderId,
        JSON.stringify({ paymentRef, newAmountPaid, paymentStatus, requestedAmount: reqAmount })
      );
  }

  return { paymentRef, newAmountPaid, paymentStatus };
}
