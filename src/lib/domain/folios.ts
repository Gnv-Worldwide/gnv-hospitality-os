import type { DbClient } from '@/lib/db/client';
import { newId } from '@/lib/db/client';
import { DomainError, generateRef, roundMoney, safeJsonParse } from '@/lib/utils/format';
import { emitBusinessEvent } from '@/lib/events/bus';
import { notifyManagement, recordAuditLog } from './audit';
import { findOpenCashierSessionId } from './cashier';
import { evaluateRefundFrequencyAlert } from './loss-prevention';
import { getOrCreateOpenShift } from './shifts';
import { resolveDestinationBankAccount } from '@/lib/payments/business-config';

export type LocationType =
  | 'hotel_room'
  | 'restaurant_table'
  | 'bar_table'
  | 'lounge_table'
  | 'walk_in'
  | 'takeaway'
  | 'other';

export async function recalculateFolioTotals(
  db: DbClient,
  folioId: string
): Promise<{
  totalCharges: number;
  totalDiscounts: number;
  totalPaid: number;
  totalRefunded: number;
  balanceDue: number;
  status: string;
}> {
  const chargeAgg = (await db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN payment_status != 'reversed' THEN total_amount ELSE 0 END), 0) AS total_charges,
         COALESCE(SUM(CASE WHEN payment_status != 'reversed' THEN discount_amount ELSE 0 END), 0) AS total_discounts,
         COALESCE(SUM(CASE WHEN payment_status != 'reversed' THEN amount_paid ELSE 0 END), 0) AS charges_paid
       FROM folio_charges
       WHERE folio_id = ?`
    )
    .get(folioId)) as { total_charges: number; total_discounts: number; charges_paid: number };

  const payAgg = (await db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN payment_type IN ('payment', 'deposit') AND status = 'completed' THEN amount ELSE 0 END), 0) AS total_paid,
         COALESCE(SUM(CASE WHEN payment_type IN ('refund', 'reversal') AND status = 'completed' THEN ABS(amount) ELSE 0 END), 0) AS total_refunded
       FROM payments
       WHERE folio_id = ?`
    )
    .get(folioId)) as { total_paid: number; total_refunded: number };

  const totalCharges = roundMoney(chargeAgg.total_charges || 0);
  const totalDiscounts = roundMoney(chargeAgg.total_discounts || 0);
  const totalPaidFromPayments = roundMoney(payAgg.total_paid || 0);
  const totalPaid = Math.max(totalPaidFromPayments, roundMoney(chargeAgg.charges_paid || 0));
  const totalRefunded = roundMoney(payAgg.total_refunded || 0);
  const netPaid = roundMoney(Math.max(0, totalPaid - totalRefunded));
  const balanceDue = roundMoney(Math.max(0, totalCharges - totalDiscounts - netPaid));

  const status =
    totalCharges > 0 && balanceDue <= 0.01
      ? 'paid'
      : netPaid > 0 && balanceDue > 0.01
        ? 'partial'
        : 'open';

  await db
    .prepare(
      `UPDATE customer_folios
       SET total_charges = ?, total_discounts = ?, total_paid = ?, total_refunded = ?, balance_due = ?, status = ?, updated_at = datetime('now')
       WHERE id = ?`
    )
    .run(totalCharges, totalDiscounts, netPaid, totalRefunded, balanceDue, status, folioId);

  return { totalCharges, totalDiscounts, totalPaid: netPaid, totalRefunded, balanceDue, status };
}

export async function getOrCreateCustomerFolio(
  db: DbClient,
  params: {
    businessId: string;
    branchId: string;
    folioId?: string | null;
    customerId?: string | null;
    customerName: string;
    customerPhone?: string;
    folioType?: 'room_folio' | 'table_bill' | 'walk_in_bill' | 'takeaway_bill';
    locationType?: LocationType;
    reservationId?: string | null;
    roomId?: string | null;
    tableId?: string | null;
    locationLabel?: string;
    createdByUserId?: string | null;
  }
): Promise<{ id: string; folio_ref: string }> {
  if (params.folioId) {
    const existing = (await db
      .prepare(`SELECT id, folio_ref, branch_id FROM customer_folios WHERE id = ? AND business_id = ?`)
      .get(params.folioId, params.businessId)) as { id: string; folio_ref: string; branch_id: string } | undefined;
    if (existing) {
      if (String(existing.branch_id) !== params.branchId) {
        throw new DomainError('Customer folio belongs to another branch.', 403, 'FORBIDDEN_BRANCH');
      }
      return { id: existing.id, folio_ref: existing.folio_ref };
    }
  }

  if (params.reservationId) {
    const resRow = (await db
      .prepare(`SELECT id, branch_id FROM reservations WHERE id = ? AND business_id = ? LIMIT 1`)
      .get(params.reservationId, params.businessId)) as { id: string; branch_id: string } | undefined;
    if (resRow && String(resRow.branch_id) !== params.branchId) {
      throw new DomainError('Reservation belongs to another branch.', 403, 'FORBIDDEN_BRANCH');
    }
    const resFolio = (await db
      .prepare(
        `SELECT id, folio_ref FROM customer_folios
         WHERE business_id = ? AND branch_id = ? AND reservation_id = ? AND status != 'closed'
         ORDER BY created_at DESC LIMIT 1`
      )
      .get(params.businessId, params.branchId, params.reservationId)) as { id: string; folio_ref: string } | undefined;
    if (resFolio) return resFolio;
  }

  if (params.roomId) {
    const roomRow = (await db
      .prepare(`SELECT id, branch_id FROM rooms WHERE id = ? AND business_id = ? LIMIT 1`)
      .get(params.roomId, params.businessId)) as { id: string; branch_id: string } | undefined;
    if (roomRow && String(roomRow.branch_id) !== params.branchId) {
      throw new DomainError('Room belongs to another branch.', 403, 'FORBIDDEN_BRANCH');
    }
    const roomFolio = (await db
      .prepare(
        `SELECT id, folio_ref FROM customer_folios
         WHERE business_id = ? AND branch_id = ? AND room_id = ? AND status != 'closed'
         ORDER BY created_at DESC LIMIT 1`
      )
      .get(params.businessId, params.branchId, params.roomId)) as { id: string; folio_ref: string } | undefined;
    if (roomFolio) return roomFolio;
  }

  if (params.tableId && params.customerId) {
    const tableRow = (await db
      .prepare(`SELECT id, branch_id FROM tables WHERE id = ? AND business_id = ? LIMIT 1`)
      .get(params.tableId, params.businessId)) as { id: string; branch_id: string } | undefined;
    if (tableRow && String(tableRow.branch_id) !== params.branchId) {
      throw new DomainError('Table belongs to another branch.', 403, 'FORBIDDEN_BRANCH');
    }
    const tableFolio = (await db
      .prepare(
        `SELECT id, folio_ref FROM customer_folios
         WHERE business_id = ? AND branch_id = ? AND table_id = ? AND customer_id = ? AND status IN ('open', 'partial')
         ORDER BY created_at DESC LIMIT 1`
      )
      .get(params.businessId, params.branchId, params.tableId, params.customerId)) as
      | { id: string; folio_ref: string }
      | undefined;
    if (tableFolio) return tableFolio;
  }

  const id = newId('fol');
  const folioRef = generateRef('FOL');
  const folioType =
    params.folioType ||
    (params.roomId || params.reservationId
      ? 'room_folio'
      : params.tableId
        ? 'table_bill'
        : params.locationType === 'takeaway'
          ? 'takeaway_bill'
          : 'walk_in_bill');

  await db
    .prepare(
      `INSERT INTO customer_folios
       (id, folio_ref, business_id, branch_id, customer_id, customer_name, customer_phone, folio_type, location_type, reservation_id, room_id, table_id, location_label, created_by_user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      folioRef,
      params.businessId,
      params.branchId,
      params.customerId ?? null,
      params.customerName || 'Walk-in Guest',
      params.customerPhone ?? '',
      folioType,
      params.locationType || (params.roomId ? 'hotel_room' : params.tableId ? 'restaurant_table' : 'walk_in'),
      params.reservationId ?? null,
      params.roomId ?? null,
      params.tableId ?? null,
      params.locationLabel ?? '',
      params.createdByUserId ?? null
    );

  return { id, folio_ref: folioRef };
}

export async function addChargeToFolio(
  db: DbClient,
  params: {
    businessId: string;
    branchId: string;
    folioId: string;
    departmentId: string;
    departmentName: string;
    sourceType: 'reservation' | 'order' | 'manual_service';
    sourceId: string;
    description: string;
    quantity: number;
    unitPrice: number;
    taxAmount?: number;
    serviceCharge?: number;
    discountAmount?: number;
    totalAmount: number;
    amountPaid?: number;
    locationLabel?: string;
    notes?: string;
    employeeUserId?: string | null;
    employeeName?: string;
    clientTxId?: string | null;
  }
): Promise<{ chargeId: string; chargeRef: string }> {
  const chargeId = newId('chg');
  const chargeRef = generateRef('CHG');
  const totalAmount = roundMoney(params.totalAmount);
  const amountPaid = roundMoney(Math.min(totalAmount, Math.max(0, params.amountPaid ?? 0)));
  const paymentStatus =
    amountPaid + 0.01 >= totalAmount && totalAmount > 0
      ? 'paid'
      : amountPaid > 0
        ? 'partial'
        : 'unpaid';

  await db
    .prepare(
      `INSERT INTO folio_charges
       (id, charge_ref, business_id, branch_id, folio_id, department_id, department_name, source_type, source_id,
        description, quantity, unit_price, tax_amount, service_charge, discount_amount, total_amount, amount_paid, payment_status,
        location_label, notes, employee_user_id, employee_name, client_tx_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      chargeId,
      chargeRef,
      params.businessId,
      params.branchId,
      params.folioId,
      params.departmentId,
      params.departmentName,
      params.sourceType,
      params.sourceId,
      params.description,
      params.quantity,
      roundMoney(params.unitPrice),
      roundMoney(params.taxAmount ?? 0),
      roundMoney(params.serviceCharge ?? 0),
      roundMoney(params.discountAmount ?? 0),
      totalAmount,
      amountPaid,
      paymentStatus,
      params.locationLabel ?? '',
      params.notes ?? '',
      params.employeeUserId ?? null,
      params.employeeName || 'Staff',
      params.clientTxId ?? null
    );

  await recalculateFolioTotals(db, params.folioId);

  emitBusinessEvent({
    type: 'folio_charge',
    businessId: params.businessId,
    branchId: params.branchId,
    departmentName: params.departmentName,
    reference: chargeRef,
    amount: totalAmount,
    summary: `${params.departmentName} charged ${totalAmount} (${params.description}) by ${params.employeeName || 'Staff'}`,
    timestamp: new Date().toISOString(),
  });

  return { chargeId, chargeRef };
}

export async function applyPaymentToFolio(
  db: DbClient,
  params: {
    businessId: string;
    folioId: string;
    payments: Array<{
      method: 'cash' | 'pos_card' | 'bank_transfer' | 'paystack' | 'flutterwave' | 'virtual_account' | 'online';
      amount: number;
      providerRef?: string;
    }>;
    bankAccountId?: string | null;
    folioChargeId?: string | null;
    discountAmount?: number;
    isDiscountAuthorized?: boolean;
    actorUserId?: string | null;
    actorName: string;
    notes?: string;
    clientTxId?: string | null;
  }
): Promise<{
  receiptNumber: string;
  paymentRefs: string[];
  amountCollected: number;
  balanceDue: number;
  status: string;
  deduplicated?: boolean;
}> {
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
      const requestedTotal = roundMoney(params.payments.reduce((acc, p) => acc + Math.max(0, p.amount), 0));
      if (existingSync.server_entity_id !== params.folioId) {
        throw new DomainError(
          'Idempotency key collision: transaction reference already belongs to another folio.',
          409,
          'IDEMPOTENCY_COLLISION'
        );
      }
      if (
        typeof prev.amountCollected === 'number' &&
        Math.abs(Number(prev.amountCollected) - requestedTotal) > 0.01
      ) {
        throw new DomainError(
          'Idempotency key collision: payment amount does not match previously settled transaction.',
          409,
          'IDEMPOTENCY_AMOUNT_MISMATCH'
        );
      }
      return {
        ...(prev as {
          receiptNumber: string;
          paymentRefs: string[];
          amountCollected: number;
          balanceDue: number;
          status: string;
        }),
        deduplicated: true,
      };
    }
  }

  const folio = (await db
    .prepare(
      `SELECT * FROM customer_folios WHERE id = ? AND business_id = ?${db.dialect === 'postgres' ? ' FOR UPDATE' : ''}`
    )
    .get(params.folioId, params.businessId)) as Record<string, unknown> | undefined;

  if (!folio) {
    throw new DomainError('Customer folio not found', 404);
  }

  const discount = roundMoney(Math.max(0, params.discountAmount ?? 0));
  if (discount > 0 && !params.isDiscountAuthorized) {
    throw new DomainError('Management authorization is required to apply a folio discount', 403, 'UNAUTHORIZED_DISCOUNT');
  }

  const totalPayment = roundMoney(params.payments.reduce((acc, p) => acc + Math.max(0, p.amount), 0));
  if (totalPayment <= 0 && discount <= 0) {
    throw new DomainError('Payment amount must be greater than zero', 400);
  }

  const currentBalance = roundMoney(Number(folio.balance_due || 0));
  if (currentBalance <= 0.01) {
    throw new DomainError('This customer bill is already fully PAID. Duplicate collection blocked.', 409, 'ALREADY_PAID');
  }

  let targetCharges: Array<Record<string, unknown>> = [];
  if (params.folioChargeId) {
    const single = (await db
      .prepare(`SELECT * FROM folio_charges WHERE id = ? AND folio_id = ? AND business_id = ?`)
      .get(params.folioChargeId, params.folioId, params.businessId)) as Record<string, unknown> | undefined;
    if (!single) {
      throw new DomainError('Department charge not found on this folio', 404);
    }
    const singleRem = roundMoney(Number(single.total_amount) - Number(single.discount_amount) - Number(single.amount_paid));
    if (singleRem <= 0.01) {
      throw new DomainError(`Charge "${single.description}" is already PAID. Duplicate collection blocked.`, 409, 'CHARGE_ALREADY_PAID');
    }
    if (totalPayment > singleRem + 0.01) {
      throw new DomainError(`Payment (${totalPayment}) exceeds remaining charge balance (${singleRem}).`, 400);
    }
    targetCharges = [single];
  } else {
    if (totalPayment > currentBalance + 0.01) {
      throw new DomainError(
        `Payment (${totalPayment}) exceeds outstanding folio balance (${currentBalance}).`,
        400,
        'OVERPAYMENT_BLOCKED'
      );
    }
    targetCharges = (await db
      .prepare(
        `SELECT * FROM folio_charges
         WHERE folio_id = ? AND business_id = ? AND payment_status IN ('unpaid', 'partial')
         ORDER BY created_at ASC`
      )
      .all(params.folioId, params.businessId)) as Array<Record<string, unknown>>;
  }

  const prof = (await db
    .prepare(`SELECT receipt_prefix FROM business_profiles WHERE business_id = ?`)
    .get(params.businessId)) as { receipt_prefix: string } | undefined;
  const receiptNumber = generateRef(prof?.receipt_prefix || 'RCP');

  const primaryCharge = targetCharges[0];
  const deptId = primaryCharge ? String(primaryCharge.department_id) : null;
  const shift = deptId
    ? await getOrCreateOpenShift(db, {
        businessId: params.businessId,
        branchId: String(folio.branch_id),
        departmentId: deptId,
        openedByUserId: params.actorUserId,
      })
    : null;
  const cashierSessionId = await findOpenCashierSessionId(db, params.businessId, params.actorUserId, deptId);

  const inferredPurpose: 'main' | 'accommodation' | 'restaurant' | 'bar' =
    folio.folio_type === 'room_folio' && primaryCharge?.source_type === 'reservation'
      ? 'accommodation'
      : String(primaryCharge?.department_name || '').toLowerCase().includes('bar')
        ? 'bar'
        : String(primaryCharge?.department_name || '').toLowerCase().includes('kitchen')
          ? 'restaurant'
          : 'main';
  const resolvedDestBank = params.bankAccountId
    ? ((await db
        .prepare(`SELECT id FROM business_bank_accounts WHERE id = ? AND business_id = ?`)
        .get(params.bankAccountId, params.businessId)) as { id: string } | undefined)
    : await resolveDestinationBankAccount(db, params.businessId, inferredPurpose);

  const paymentRefs: string[] = [];
  for (const pay of params.payments) {
    if (pay.amount <= 0) continue;
    const payRef = generateRef('PAY');
    paymentRefs.push(payRef);
    const gatewayUsed =
      pay.method === 'paystack' || pay.method === 'virtual_account'
        ? pay.method
        : pay.method === 'bank_transfer'
          ? 'manual_bank'
          : pay.method === 'pos_card'
            ? 'pos_terminal'
            : 'cash_drawer';
    const amt = roundMoney(pay.amount);

    await db
      .prepare(
        `INSERT INTO payments
         (id, payment_ref, business_id, branch_id, department_id, shift_id, order_id, reservation_id, folio_id, folio_charge_id, receipt_number,
          payment_method, payment_type, amount, platform_fee_amount, net_business_amount, status, reconciliation_status, gateway_used, bank_account_id,
          provider_ref, notes, recorded_by_user_id, recorded_by_name, cashier_session_id, client_tx_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'payment', ?, 0, ?, 'completed', 'successful', ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        newId('pay'),
        payRef,
        params.businessId,
        String(folio.branch_id),
        deptId,
        shift?.id ?? null,
        primaryCharge?.source_type === 'order' ? String(primaryCharge.source_id) : null,
        primaryCharge?.source_type === 'reservation'
          ? String(primaryCharge.source_id)
          : folio.reservation_id
            ? String(folio.reservation_id)
            : null,
        params.folioId,
        params.folioChargeId ?? null,
        receiptNumber,
        pay.method,
        amt,
        amt,
        gatewayUsed,
        resolvedDestBank ? String(resolvedDestBank.id) : '',
        pay.providerRef ?? '',
        params.notes ?? '',
        params.actorUserId ?? null,
        params.actorName,
        cashierSessionId,
        params.clientTxId ?? null
      );
  }

  let remainingToAllocate = roundMoney(totalPayment + discount);
  let remainingDiscount = discount;

  for (const chg of targetCharges) {
    if (remainingToAllocate <= 0.001) break;
    const chgNet = roundMoney(Number(chg.total_amount) - Number(chg.discount_amount));
    const chgRem = roundMoney(Math.max(0, chgNet - Number(chg.amount_paid)));
    if (chgRem <= 0) continue;

    const alloc = roundMoney(Math.min(chgRem, remainingToAllocate));
    const discForChg = roundMoney(Math.min(alloc, remainingDiscount));
    const cashForChg = roundMoney(alloc - discForChg);

    const newChgDisc = roundMoney(Number(chg.discount_amount) + discForChg);
    const newChgPaid = roundMoney(Number(chg.amount_paid) + cashForChg);
    const chgBalanceAfter = roundMoney(Math.max(0, Number(chg.total_amount) - newChgDisc - newChgPaid));
    const chgStatus = chgBalanceAfter <= 0.01 ? 'paid' : newChgPaid > 0 ? 'partial' : 'unpaid';

    await db
      .prepare(
        `UPDATE folio_charges SET discount_amount = ?, amount_paid = ?, payment_status = ?, updated_at = datetime('now') WHERE id = ?`
      )
      .run(newChgDisc, newChgPaid, chgStatus, String(chg.id));

    if (chg.source_type === 'order' && cashForChg > 0) {
      const ord = (await db
        .prepare(`SELECT amount_paid, total_amount FROM orders WHERE id = ?`)
        .get(String(chg.source_id))) as { amount_paid: number; total_amount: number } | undefined;
      if (ord) {
        const nextOrdPaid = roundMoney(Math.min(ord.total_amount, ord.amount_paid + cashForChg));
        const nextOrdStatus = nextOrdPaid + 0.01 >= ord.total_amount ? 'paid' : nextOrdPaid > 0 ? 'partial' : 'unpaid';
        await db
          .prepare(`UPDATE orders SET amount_paid = ?, payment_status = ?, updated_at = datetime('now') WHERE id = ?`)
          .run(nextOrdPaid, nextOrdStatus, String(chg.source_id));
      }
    } else if (chg.source_type === 'reservation' && cashForChg > 0) {
      const res = (await db
        .prepare(`SELECT amount_paid, total_amount FROM reservations WHERE id = ?`)
        .get(String(chg.source_id))) as { amount_paid: number; total_amount: number } | undefined;
      if (res) {
        const nextResPaid = roundMoney(Math.min(res.total_amount, res.amount_paid + cashForChg));
        const nextResBal = roundMoney(Math.max(0, res.total_amount - nextResPaid));
        await db
          .prepare(`UPDATE reservations SET amount_paid = ?, balance_due = ?, updated_at = datetime('now') WHERE id = ?`)
          .run(nextResPaid, nextResBal, String(chg.source_id));
      }
    }

    remainingToAllocate = roundMoney(remainingToAllocate - alloc);
    remainingDiscount = roundMoney(remainingDiscount - discForChg);
  }

  const updatedTotals = await recalculateFolioTotals(db, params.folioId);

  await recordAuditLog(db, {
    businessId: params.businessId,
    branchId: String(folio.branch_id),
    departmentId: deptId,
    actorUserId: params.actorUserId,
    actorName: params.actorName,
    action: 'folio_payment_collected',
    entityType: 'customer_folio',
    entityId: params.folioId,
    previousValue: { balanceDue: currentBalance },
    newValue: {
      receiptNumber,
      paymentRefs,
      amountCollected: totalPayment,
      discount,
      balanceDue: updatedTotals.balanceDue,
    },
  });

  emitBusinessEvent({
    type: 'payment',
    businessId: params.businessId,
    branchId: String(folio.branch_id),
    departmentName: primaryCharge ? String(primaryCharge.department_name) : 'Accountant',
    reference: receiptNumber,
    amount: totalPayment,
    summary: `Payment ${receiptNumber} of ${totalPayment} collected by ${params.actorName} for ${folio.customer_name}`,
    timestamp: new Date().toISOString(),
  });

  const result = {
    receiptNumber,
    paymentRefs,
    amountCollected: totalPayment,
    balanceDue: updatedTotals.balanceDue,
    status: updatedTotals.status,
  };

  if (params.clientTxId) {
    await db
      .prepare(
        `INSERT INTO sync_receipts (id, business_id, client_tx_id, entity_type, server_entity_id, response_json)
         VALUES (?, ?, ?, 'folio_payment', ?, ?)`
      )
      .run(newId('syn'), params.businessId, params.clientTxId, params.folioId, JSON.stringify(result));
  }

  return result;
}

export async function refundFolioPayment(
  db: DbClient,
  params: {
    businessId: string;
    folioId: string;
    folioChargeId?: string | null;
    paymentMethod: 'cash' | 'pos_card' | 'bank_transfer' | 'paystack' | 'flutterwave' | 'online';
    amount: number;
    reason: string;
    providerRef?: string;
    clientTxId?: string | null;
    existingPendingPaymentId?: string | null;
    actorUserId?: string | null;
    actorName: string;
  }
): Promise<{ refundRef: string; balanceDue: number; providerRef: string }> {
  const folio = (await db
    .prepare(
      `SELECT * FROM customer_folios WHERE id = ? AND business_id = ?${db.dialect === 'postgres' ? ' FOR UPDATE' : ''}`
    )
    .get(params.folioId, params.businessId)) as Record<string, unknown> | undefined;
  if (!folio) throw new DomainError('Folio not found', 404);

  const amount = roundMoney(params.amount);
  if (amount <= 0 || !params.reason.trim()) {
    throw new DomainError('Refund amount and reason are required', 400);
  }
  if (amount > Number(folio.total_paid) + 0.01) {
    throw new DomainError('Refund amount cannot exceed total paid on this folio', 400);
  }

  const refundRef = generateRef('RFD');
  const cashierSessionId = params.actorUserId
    ? await findOpenCashierSessionId(db, params.businessId, params.actorUserId)
    : null;

  let deptId: string | null = null;
  let remainingToReverse = amount;

  const syncRefundedSourceRecord = async (
    sourceType: string | null,
    sourceId: string | null,
    reversedAmt: number
  ): Promise<void> => {
    if (!sourceId || reversedAmt <= 0.001) return;
    if (sourceType === 'order') {
      const ord = (await db
        .prepare(`SELECT amount_paid, total_amount FROM orders WHERE id = ? AND business_id = ?`)
        .get(sourceId, params.businessId)) as { amount_paid: number; total_amount: number } | undefined;
      if (ord) {
        const nextOrdPaid = roundMoney(Math.max(0, Number(ord.amount_paid || 0) - reversedAmt));
        const nextOrdStatus =
          nextOrdPaid <= 0.01
            ? 'refunded'
            : nextOrdPaid + 0.01 >= Number(ord.total_amount || 0)
              ? 'paid'
              : 'partial';
        await db
          .prepare(`UPDATE orders SET amount_paid = ?, payment_status = ?, updated_at = datetime('now') WHERE id = ? AND business_id = ?`)
          .run(nextOrdPaid, nextOrdStatus, sourceId, params.businessId);
      }
    } else if (sourceType === 'reservation') {
      const resv = (await db
        .prepare(`SELECT amount_paid, total_amount FROM reservations WHERE id = ? AND business_id = ?`)
        .get(sourceId, params.businessId)) as { amount_paid: number; total_amount: number } | undefined;
      if (resv) {
        const nextResPaid = roundMoney(Math.max(0, Number(resv.amount_paid || 0) - reversedAmt));
        const nextResBal = roundMoney(Math.max(0, Number(resv.total_amount || 0) - nextResPaid));
        await db
          .prepare(`UPDATE reservations SET amount_paid = ?, balance_due = ?, updated_at = datetime('now') WHERE id = ? AND business_id = ?`)
          .run(nextResPaid, nextResBal, sourceId, params.businessId);
      }
    }
  };

  if (params.folioChargeId) {
    const chg = (await db
      .prepare(`SELECT * FROM folio_charges WHERE id = ? AND folio_id = ? AND business_id = ?`)
      .get(params.folioChargeId, params.folioId, params.businessId)) as Record<string, unknown> | undefined;
    if (chg) {
      deptId = String(chg.department_id);
      const reversible = Math.min(amount, Math.max(0, Number(chg.amount_paid || 0)));
      const nextPaid = roundMoney(Math.max(0, Number(chg.amount_paid) - reversible));
      const nextStatus = nextPaid <= 0.01 ? 'refunded' : 'partial';
      await db
        .prepare(`UPDATE folio_charges SET amount_paid = ?, payment_status = ?, updated_at = datetime('now') WHERE id = ?`)
        .run(nextPaid, nextStatus, String(chg.id));
      await syncRefundedSourceRecord(
        chg.source_type ? String(chg.source_type) : null,
        chg.source_id ? String(chg.source_id) : null,
        reversible
      );
      remainingToReverse = roundMoney(Math.max(0, remainingToReverse - reversible));
    }
  } else {
    const paidCharges = (await db
      .prepare(
        `SELECT * FROM folio_charges
         WHERE folio_id = ? AND business_id = ? AND amount_paid > 0 AND payment_status != 'reversed'
         ORDER BY created_at DESC`
      )
      .all(params.folioId, params.businessId)) as Array<Record<string, unknown>>;
    for (const chg of paidCharges) {
      if (remainingToReverse <= 0.001) break;
      if (!deptId && chg.department_id) deptId = String(chg.department_id);
      const reversible = roundMoney(Math.min(remainingToReverse, Number(chg.amount_paid || 0)));
      if (reversible <= 0.001) continue;
      const nextPaid = roundMoney(Math.max(0, Number(chg.amount_paid) - reversible));
      const nextStatus = nextPaid <= 0.01 ? 'refunded' : 'partial';
      await db
        .prepare(`UPDATE folio_charges SET amount_paid = ?, payment_status = ?, updated_at = datetime('now') WHERE id = ?`)
        .run(nextPaid, nextStatus, String(chg.id));
      await syncRefundedSourceRecord(
        chg.source_type ? String(chg.source_type) : null,
        chg.source_id ? String(chg.source_id) : null,
        reversible
      );
      remainingToReverse = roundMoney(Math.max(0, remainingToReverse - reversible));
    }
  }

  const shift = deptId
    ? await getOrCreateOpenShift(db, {
        businessId: params.businessId,
        branchId: String(folio.branch_id),
        departmentId: deptId,
        openedByUserId: params.actorUserId,
      })
    : null;

  if (params.existingPendingPaymentId) {
    const existingPending = (await db
      .prepare(
        `SELECT id, payment_ref, status FROM payments
         WHERE id = ? AND business_id = ? AND folio_id = ? AND payment_type = 'refund'`
      )
      .get(params.existingPendingPaymentId, params.businessId, params.folioId)) as
      | { id: string; payment_ref: string; status: string }
      | undefined;

    if (!existingPending) {
      throw new DomainError('Pending refund record not found for reconciliation.', 404);
    }
    if (existingPending.status === 'completed') {
      throw new DomainError('This pending refund has already been reconciled.', 409, 'DUPLICATE_REFUND');
    }

    const effectiveRefundRef = existingPending.payment_ref || refundRef;
    const updPay = await db
      .prepare(
        `UPDATE payments
         SET status = 'completed', reconciliation_status = 'successful',
             provider_ref = CASE WHEN ? != '' THEN ? ELSE provider_ref END,
             department_id = COALESCE(department_id, ?),
             shift_id = COALESCE(shift_id, ?),
             cashier_session_id = COALESCE(cashier_session_id, ?)
         WHERE id = ? AND business_id = ? AND status = 'pending'`
      )
      .run(
        params.providerRef ?? '',
        params.providerRef ?? '',
        deptId,
        shift?.id ?? null,
        cashierSessionId,
        existingPending.id,
        params.businessId
      );

    if (updPay.changes !== 1) {
      throw new DomainError('Pending refund state changed concurrently.', 409, 'DUPLICATE_REFUND');
    }

    const updated = await recalculateFolioTotals(db, params.folioId);

    if (params.actorUserId) {
      await evaluateRefundFrequencyAlert(db, {
        businessId: params.businessId,
        branchId: String(folio.branch_id),
        departmentId: deptId,
        employeeUserId: params.actorUserId,
        employeeName: params.actorName,
        transactionRef: effectiveRefundRef,
        refundAmount: amount,
      });
    }

    await notifyManagement(db, params.businessId, {
      category: 'refund',
      title: `Folio Refund Reconciled: ${effectiveRefundRef}`,
      message: `${params.actorName} reconciled refund of ${amount} on folio ${folio.folio_ref}. Reason: ${params.reason}`,
      linkUrl: '/manager?tab=loss-prevention',
    });

    await recordAuditLog(db, {
      businessId: params.businessId,
      branchId: String(folio.branch_id),
      departmentId: deptId,
      actorUserId: params.actorUserId,
      actorName: params.actorName,
      action: 'folio_refund_issued',
      entityType: 'customer_folio',
      entityId: params.folioId,
      newValue: {
        refundRef: effectiveRefundRef,
        amount,
        providerRef: params.providerRef || undefined,
        reason: params.reason,
        reconciledPending: true,
      },
    });

    emitBusinessEvent({
      type: 'refund',
      businessId: params.businessId,
      branchId: String(folio.branch_id),
      reference: effectiveRefundRef,
      amount,
      summary: `Refund ${effectiveRefundRef} (${amount}) reconciled by ${params.actorName}`,
      timestamp: new Date().toISOString(),
    });

    return { refundRef: effectiveRefundRef, balanceDue: updated.balanceDue, providerRef: params.providerRef || '' };
  }

  await db
    .prepare(
      `INSERT INTO payments
       (id, payment_ref, business_id, branch_id, department_id, shift_id, folio_id, folio_charge_id, receipt_number,
        payment_method, payment_type, amount, status, provider_ref, notes, recorded_by_user_id, recorded_by_name, cashier_session_id, client_tx_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'refund', ?, 'completed', ?, ?, ?, ?, ?, ?)`
    )
    .run(
      newId('pay'),
      refundRef,
      params.businessId,
      String(folio.branch_id),
      deptId,
      shift?.id ?? null,
      params.folioId,
      params.folioChargeId ?? null,
      refundRef,
      params.paymentMethod,
      amount,
      params.providerRef ?? '',
      params.reason.trim(),
      params.actorUserId ?? null,
      params.actorName,
      cashierSessionId,
      params.clientTxId ?? null
    );

  const updated = await recalculateFolioTotals(db, params.folioId);

  if (params.actorUserId) {
    await evaluateRefundFrequencyAlert(db, {
      businessId: params.businessId,
      branchId: String(folio.branch_id),
      departmentId: deptId,
      employeeUserId: params.actorUserId,
      employeeName: params.actorName,
      transactionRef: refundRef,
      refundAmount: amount,
    });
  }

  await notifyManagement(db, params.businessId, {
    category: 'refund',
    title: `Folio Refund Issued: ${refundRef}`,
    message: `${params.actorName} issued refund of ${amount} on folio ${folio.folio_ref}. Reason: ${params.reason}`,
    linkUrl: '/manager?tab=loss-prevention',
  });

  await recordAuditLog(db, {
    businessId: params.businessId,
    branchId: String(folio.branch_id),
    departmentId: deptId,
    actorUserId: params.actorUserId,
    actorName: params.actorName,
    action: 'folio_refund_issued',
    entityType: 'customer_folio',
    entityId: params.folioId,
    newValue: {
      refundRef,
      amount,
      providerRef: params.providerRef || undefined,
      reason: params.reason,
    },
  });

  emitBusinessEvent({
    type: 'refund',
    businessId: params.businessId,
    branchId: String(folio.branch_id),
    reference: refundRef,
    amount,
    summary: `Refund ${refundRef} (${amount}) processed by ${params.actorName}`,
    timestamp: new Date().toISOString(),
  });

  return { refundRef, balanceDue: updated.balanceDue, providerRef: params.providerRef || '' };
}

export async function getFolioFullDetails(db: DbClient, businessId: string, folioId: string) {
  const folio = (await db
    .prepare(
      `SELECT f.*, br.name AS branch_name, br.address AS branch_address, br.city AS branch_city, br.phone AS branch_phone
       FROM customer_folios f
       JOIN branches br ON br.id = f.branch_id
       WHERE f.id = ? AND f.business_id = ?`
    )
    .get(folioId, businessId)) as Record<string, unknown> | undefined;

  if (!folio) throw new DomainError('Folio not found', 404);

  const business = await db
    .prepare(
      `SELECT b.id, b.name, b.currency, b.tax_rate, b.service_charge_rate,
              bp.logo_url, bp.phone, bp.email, bp.tax_id, bp.receipt_footer, bp.receipt_prefix
       FROM businesses b
       LEFT JOIN business_profiles bp ON bp.business_id = b.id
       WHERE b.id = ?`
    )
    .get(businessId);

  const charges = (await db
    .prepare(
      `SELECT fc.*
       FROM folio_charges fc
       WHERE fc.folio_id = ? AND fc.business_id = ?
       ORDER BY fc.created_at ASC`
    )
    .all(folioId, businessId)) as Array<Record<string, unknown>>;

  const enrichedCharges = await Promise.all(
    charges.map(async (c) => {
      const items =
        c.source_type === 'order'
          ? await db
              .prepare(
                `SELECT oi.id, oi.product_name, oi.quantity, oi.serving_unit, oi.unit_price, oi.line_total, oi.status
                 FROM order_items oi
                 JOIN department_orders dq ON dq.id = oi.department_order_id
                 WHERE oi.order_id = ? AND dq.department_id = ?`
              )
              .all(String(c.source_id), String(c.department_id))
          : [];
      return { ...c, items };
    })
  );

  const payments = await db
    .prepare(
      `SELECT p.*, COALESCE(NULLIF(p.recorded_by_name, ''), u.full_name, 'System') AS collector_name
       FROM payments p
       LEFT JOIN users u ON u.id = p.recorded_by_user_id
       WHERE p.folio_id = ? AND p.business_id = ?
       ORDER BY p.created_at DESC`
    )
    .all(folioId, businessId);

  return { business, folio, charges: enrichedCharges, payments };
}
