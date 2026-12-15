import { NextRequest, NextResponse } from 'next/server';
import { getDb, withTransaction } from '@/lib/db/client';
import {
  assertDepartmentAccessOrAlert,
  hasPermission,
  requirePermission,
  requireSession,
  requireTenantStaffSession,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { createAndRouteOrder } from '@/lib/domain/orders';
import { registerPropertyCustomer } from '@/lib/domain/customers';
import { LocationType } from '@/lib/domain/folios';
import { createReservation } from '@/lib/domain/reservations';
import { recordStockMovement } from '@/lib/domain/inventory';
import { getOrCreateOpenShift } from '@/lib/domain/shifts';
import { SAAS_FEATURES } from '@/lib/saas/plans';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { DomainError, handleApiError } from '@/lib/utils/format';

export interface OfflineQueueItem {
  clientTxId: string;
  type: 'pos_order' | 'customer_bill' | 'walk_in_reservation' | 'stock_wastage';
  createdAt: string;
  payload: Record<string, unknown>;
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);

    const body = await req.json();
    const items = (body.items || []) as OfflineQueueItem[];
    if (!Array.isArray(items) || items.length === 0) {
      return NextResponse.json({ results: [] });
    }

    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId, { feature: SAAS_FEATURES.OFFLINE_MODE });
    const results: Array<{
      clientTxId: string;
      status: 'committed' | 'deduplicated' | 'conflict' | 'rejected';
      serverEntityId?: string;
      reference?: string;
      error?: string;
    }> = [];

    for (const item of items) {
      if (!item.clientTxId) {
        results.push({ clientTxId: 'missing', status: 'rejected', error: 'clientTxId required' });
        continue;
      }

      const existing = (await db
        .prepare(`SELECT server_entity_id, response_json FROM sync_receipts WHERE business_id = ? AND client_tx_id = ?`)
        .get(session.businessId, item.clientTxId)) as { server_entity_id: string; response_json: string } | undefined;

      if (existing) {
        results.push({
          clientTxId: item.clientTxId,
          status: 'deduplicated',
          serverEntityId: existing.server_entity_id,
        });
        continue;
      }

      try {
        if (item.type === 'pos_order' || item.type === 'customer_bill') {
          requirePermission(session, item.type === 'customer_bill' ? PERMISSIONS.BILLING_ADD_CHARGE : PERMISSIONS.POS_ORDERS_MANAGE);
          const payload = item.payload;
          const branchId = String(payload.branchId || session.branchId || '');
          const discountAmount = Number(payload.discountAmount || 0);
          const isDiscountAuth = hasPermission(session, PERMISSIONS.POS_DISCOUNT_APPLY);
          const wantsPay =
            (item.type === 'pos_order' || Boolean(payload.collectPaymentNow)) &&
            Array.isArray(payload.payments) &&
            payload.payments.length > 0;
          if (item.type === 'customer_bill' && wantsPay) {
            requirePermission(session, PERMISSIONS.POS_PAYMENTS_COLLECT);
          }

          const res = await withTransaction(async (tx) => {
            let customerId = payload.customerId ? String(payload.customerId) : null;
            let customerName = String(payload.customerName || 'Offline Walk-in');
            const customerPhone = String(payload.customerPhone || '');
            if (!customerId && customerPhone && customerName) {
              const reg = await registerPropertyCustomer(tx, {
                businessId: session.businessId,
                branchId,
                fullName: customerName,
                phone: customerPhone,
                actorUserId: session.userId,
                actorName: session.fullName,
              });
              customerId = String(reg.customer.id);
              customerName = String(reg.customer.full_name);
            }
            return createAndRouteOrder(tx, {
              businessId: session.businessId,
              branchId,
              folioId: payload.folioId ? String(payload.folioId) : null,
              customerId,
              customerName,
              customerPhone,
              orderType: (payload.orderType as 'dine_in' | 'takeaway' | 'delivery' | 'room_service' | 'service') || 'dine_in',
              locationType: (payload.locationType as LocationType) || 'walk_in',
              roomId: payload.roomId ? String(payload.roomId) : null,
              tableId: payload.tableId ? String(payload.tableId) : null,
              tableOrRoomLabel: String(payload.tableOrRoomLabel || ''),
              specialInstructions: `[Offline @ ${item.createdAt}] ${String(payload.specialInstructions || '')}`.trim(),
              items: (payload.items as Array<{ productId: string; quantity: number; servingUnit?: string }>) || [],
              discountAmount,
              payments: wantsPay ? (payload.payments as Array<{ method: 'cash' | 'pos_card' | 'bank_transfer'; amount: number }>) : [],
              createdByUserId: session.userId,
              createdByName: session.fullName,
              clientTxId: item.clientTxId,
              isStaffDiscountAuthorized: isDiscountAuth,
            });
          });

          results.push({
            clientTxId: item.clientTxId,
            status: res.deduplicated ? 'deduplicated' : 'committed',
            serverEntityId: res.orderId,
            reference: res.orderRef,
          });
        } else if (item.type === 'walk_in_reservation') {
          requirePermission(session, PERMISSIONS.RESERVATIONS_MANAGE);
          const p = item.payload;
          const res = await withTransaction((tx) =>
            createReservation(tx, {
              businessId: session.businessId,
              branchId: String(p.branchId || session.branchId || ''),
              roomId: String(p.roomId || ''),
              guestName: String(p.guestName || ''),
              guestPhone: String(p.guestPhone || ''),
              guestEmail: String(p.guestEmail || ''),
              checkInDate: String(p.checkInDate || ''),
              checkOutDate: String(p.checkOutDate || ''),
              depositAmount: Number(p.depositAmount || 0),
              paymentMethod: (p.paymentMethod as 'cash' | 'pos_card' | 'bank_transfer') || 'cash',
              source: 'offline_sync',
              immediateCheckIn: Boolean(p.immediateCheckIn),
              createdByUserId: session.userId,
              createdByName: session.fullName,
              clientTxId: item.clientTxId,
              notes: `[Offline @ ${item.createdAt}] ${String(p.notes || '')}`.trim(),
            })
          );

          results.push({
            clientTxId: item.clientTxId,
            status: res.deduplicated ? 'deduplicated' : 'committed',
            serverEntityId: res.reservationId,
            reference: res.bookingRef,
          });
        } else if (item.type === 'stock_wastage') {
          requirePermission(session, PERMISSIONS.INVENTORY_WASTAGE);
          const p = item.payload;
          const product = (await db
            .prepare(`SELECT id, branch_id, department_id FROM products WHERE id = ? AND business_id = ?`)
            .get(String(p.productId || ''), session.businessId)) as
            | { id: string; branch_id: string; department_id: string }
            | undefined;

          if (!product) {
            throw new DomainError('Product not found for offline stock entry', 404);
          }
          await assertDepartmentAccessOrAlert(session, product.department_id, 'offline stock wastage sync');

          const movRes = await withTransaction(async (tx) => {
            const shift = await getOrCreateOpenShift(tx, {
              businessId: session.businessId,
              branchId: product.branch_id,
              departmentId: product.department_id,
              openedByUserId: session.userId,
            });
            const m = await recordStockMovement(tx, {
              businessId: session.businessId,
              branchId: product.branch_id,
              departmentId: product.department_id,
              productId: product.id,
              shiftId: shift.id,
              movementType: (p.movementType as 'wastage' | 'damaged') || 'wastage',
              quantityDelta: -Math.abs(Number(p.quantity || 0)),
              reason: `[Offline @ ${item.createdAt}] ${String(p.reason || 'Offline wastage')}`,
              performedByUserId: session.userId,
              performedByName: session.fullName,
              clientTxId: item.clientTxId,
            });

            await tx
              .prepare(
                `INSERT INTO sync_receipts (id, business_id, client_tx_id, entity_type, server_entity_id, response_json)
                 VALUES (?, ?, ?, 'stock_movement', ?, ?)`
              )
              .run(
                `syn_${crypto.randomUUID()}`,
                session.businessId,
                item.clientTxId,
                m.movementId,
                JSON.stringify({ movementId: m.movementId })
              );
            return m;
          });

          results.push({
            clientTxId: item.clientTxId,
            status: 'committed',
            serverEntityId: movRes.movementId,
          });
        } else {
          results.push({
            clientTxId: item.clientTxId,
            status: 'rejected',
            error: `Unsupported or online-only operation: ${item.type}`,
          });
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Sync failed';
        const isConflict = err instanceof DomainError && (err.status === 409 || err.code === 'INSUFFICIENT_STOCK' || err.code === 'ROOM_ALREADY_BOOKED');
        results.push({
          clientTxId: item.clientTxId,
          status: isConflict ? 'conflict' : 'rejected',
          error: message,
        });
      }
    }

    return NextResponse.json({ results });
  } catch (err) {
    return handleApiError(err);
  }
}
