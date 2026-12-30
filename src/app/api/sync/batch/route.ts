import { NextRequest, NextResponse } from 'next/server';
import { getDb, withTenantTransaction } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  assertDepartmentAccessOrAlert,
  assertNotCeoOperationalWrite,
  assertSameBusinessOrAlert,
  hasPermission,
  requirePermission,
  requireSession,
  requireTenantStaffSession,
} from '@/lib/auth/session';
import { assertBranchOperational } from '@/lib/domain/branches';
import {
  isCentralAccountingAuthority,
  isCompanyWideManagementRole,
  PERMISSIONS,
} from '@/lib/auth/permissions';
import { createAndRouteOrder } from '@/lib/domain/orders';
import { registerPropertyCustomer } from '@/lib/domain/customers';
import { LocationType } from '@/lib/domain/folios';
import { createReservation } from '@/lib/domain/reservations';
import {
  getBusinessGuestRegistrationConfig,
  saveGuestRegistrationForReservation,
  validateGuestRegistrationInput,
} from '@/lib/domain/guest-registration';
import { recordStockMovement } from '@/lib/domain/inventory';
import { getOrCreateOpenShift } from '@/lib/domain/shifts';
import { SAAS_FEATURES } from '@/lib/saas/plans';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { DomainError, handleApiError, parseBoundedJson } from '@/lib/utils/format';

export interface OfflineQueueItem {
  clientTxId: string;
  type: 'pos_order' | 'customer_bill' | 'walk_in_reservation' | 'stock_wastage';
  createdAt: string;
  payload: Record<string, unknown>;
}

const REQUIRES_ONLINE_VERIFICATION_METHODS = new Set(['bank_transfer', 'paystack', 'online']);

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);

    const body = await parseBoundedJson<Record<string, any>>(req, 256 * 1024);
    const items = (body.items || []) as OfflineQueueItem[];
    if (!Array.isArray(items) || items.length === 0) {
      return NextResponse.json({ results: [] });
    }

    await withTenantTransaction(session.businessId, (tx) =>
      assertSubscriptionAccess(tx, session.businessId, { feature: SAAS_FEATURES.OFFLINE_MODE })
    );
    assertNotCeoOperationalWrite(session, 'execute offline POS or stock sync batches');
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

      const existing = (await withTenantTransaction(session.businessId, (tx) =>
        tx
          .prepare(`SELECT server_entity_id, response_json FROM sync_receipts WHERE business_id = ? AND client_tx_id = ?`)
          .get(session.businessId, item.clientTxId)
      )) as { server_entity_id: string; response_json: string } | undefined;

      if (existing) {
        results.push({
          clientTxId: item.clientTxId,
          status: 'deduplicated',
          serverEntityId: existing.server_entity_id,
        });
        continue;
      }

      const isCompanyWide =
        isCompanyWideManagementRole(session) || isCentralAccountingAuthority(session);

      const validateSyncBranch = async (candidateBranchId: string) => {
        if (!candidateBranchId) {
          throw new DomainError('A valid branch is required for offline sync.', 400);
        }
        await withTenantTransaction(session.businessId, async (tx) => {
          const br = (await tx
            .prepare(`SELECT id, business_id, is_active, status FROM branches WHERE id = ?`)
            .get(candidateBranchId)) as { id: string; business_id: string; is_active: number; status?: string } | undefined;
          if (!br) {
            throw new DomainError('Branch not found for offline sync.', 404);
          }
          await assertSameBusinessOrAlert(session, String(br.business_id), `offline sync ${item.type} branch`);
          await assertBranchAccessOrAlert(session, candidateBranchId, `offline sync ${item.type}`, {
            allowCentralAccounting: isCompanyWide,
            tx,
          });
          await assertBranchOperational(tx, session.businessId, candidateBranchId, `offline sync ${item.type}`);
        });
      };

      try {
        if (item.type === 'pos_order' || item.type === 'customer_bill') {
          requirePermission(session, item.type === 'customer_bill' ? PERMISSIONS.BILLING_ADD_CHARGE : PERMISSIONS.POS_ORDERS_MANAGE);
          const payload = item.payload;
          const branchId = String(payload.branchId || session.branchId || '');
          await validateSyncBranch(branchId);
          if (payload.folioId) {
            const folioRow = (await withTenantTransaction(session.businessId, (tx) =>
              tx
                .prepare(`SELECT id, business_id, branch_id FROM customer_folios WHERE id = ?`)
                .get(String(payload.folioId))
            )) as { id: string; business_id: string; branch_id: string } | undefined;
            if (!folioRow) throw new DomainError('Folio not found for offline sync.', 404);
            await assertSameBusinessOrAlert(session, String(folioRow.business_id), 'offline sync folio');
            if (String(folioRow.branch_id) !== branchId) {
              throw new DomainError('Target folio belongs to another branch.', 403, 'FORBIDDEN_BRANCH');
            }
          }
          const discountAmount = Number(payload.discountAmount || 0);
          const isDiscountAuth = hasPermission(session, PERMISSIONS.POS_DISCOUNT_APPLY);
          const rawPayments = Array.isArray(payload.payments)
            ? (payload.payments as Array<{ method: 'cash' | 'pos_card' | 'bank_transfer' | 'paystack' | 'online'; amount: number }>)
            : [];
          // Financial safeguard: never mark offline bank transfers or gateway payments as settled without online verification
          const settledPayments = rawPayments.filter((p) => !REQUIRES_ONLINE_VERIFICATION_METHODS.has(p.method));
          const unverifiedOfflinePayments = rawPayments.filter((p) => REQUIRES_ONLINE_VERIFICATION_METHODS.has(p.method));
          const wantsPay =
            (item.type === 'pos_order' || Boolean(payload.collectPaymentNow)) &&
            settledPayments.length > 0;
          if (item.type === 'customer_bill' && (wantsPay || unverifiedOfflinePayments.length > 0)) {
            requirePermission(session, PERMISSIONS.POS_PAYMENTS_COLLECT);
          }

          const res = await withTenantTransaction(session.businessId, async (tx) => {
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
            const createdOrder = await createAndRouteOrder(tx, {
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
              specialInstructions: `${unverifiedOfflinePayments.length > 0 ? '[Offline transfer/gateway entry PENDING VERIFICATION] ' : ''}[Offline @ ${item.createdAt}] ${String(payload.specialInstructions || '')}`.trim(),
              items: (payload.items as Array<{ productId: string; quantity: number; servingUnit?: string }>) || [],
              discountAmount,
              payments: wantsPay ? (settledPayments as Array<{ method: 'cash' | 'pos_card' | 'bank_transfer'; amount: number }>) : [],
              createdByUserId: session.userId,
              createdByName: session.fullName,
              clientTxId: item.clientTxId,
              isStaffDiscountAuthorized: isDiscountAuth,
            });

            if (unverifiedOfflinePayments.length > 0 && createdOrder.departmentOrders[0]) {
              const firstDeptId = createdOrder.departmentOrders[0].departmentId;
              const shift = await getOrCreateOpenShift(tx, {
                businessId: session.businessId,
                branchId,
                departmentId: firstDeptId,
                openedByUserId: session.userId,
              });
              for (const uPay of unverifiedOfflinePayments) {
                await tx
                  .prepare(
                    `INSERT INTO payments
                     (id, payment_ref, business_id, branch_id, department_id, shift_id, order_id, folio_id, payment_method, payment_type, amount, status, reconciliation_status, notes, recorded_by_user_id, recorded_by_name)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'payment', ?, 'pending', 'awaiting_verification', ?, ?, ?)`
                  )
                  .run(
                    `pay_${crypto.randomUUID()}`,
                    `PEND-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
                    session.businessId,
                    branchId,
                    firstDeptId,
                    shift.id,
                    createdOrder.orderId,
                    createdOrder.folioId,
                    uPay.method,
                    Number(uPay.amount || 0),
                    `Offline payment entry (${uPay.method}) awaiting accountant online verification`,
                    session.userId,
                    session.fullName
                  );
              }
            }
            return createdOrder;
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
          const resBranchId = String(p.branchId || session.branchId || '');
          await validateSyncBranch(resBranchId);
          const rawMethod = String(p.paymentMethod || 'cash');
          const resDeposit = REQUIRES_ONLINE_VERIFICATION_METHODS.has(rawMethod) ? 0 : Number(p.depositAmount || 0);
          const res = await withTenantTransaction(session.businessId, async (tx) => {
            const created = await createReservation(tx, {
              businessId: session.businessId,
              branchId: resBranchId,
              roomId: String(p.roomId || ''),
              guestName: String(p.guestName || ''),
              guestPhone: String(p.guestPhone || ''),
              guestEmail: String(p.guestEmail || ''),
              checkInDate: String(p.checkInDate || ''),
              checkOutDate: String(p.checkOutDate || ''),
              depositAmount: resDeposit,
              paymentMethod: (rawMethod as 'cash' | 'pos_card' | 'bank_transfer') || 'cash',
              source: 'offline_sync',
              immediateCheckIn: Boolean(p.immediateCheckIn),
              createdByUserId: session.userId,
              createdByName: session.fullName,
              clientTxId: item.clientTxId,
              notes: `${REQUIRES_ONLINE_VERIFICATION_METHODS.has(rawMethod) && Number(p.depositAmount || 0) > 0 ? `[Offline ${rawMethod} deposit ${p.depositAmount} pending online verification] ` : ''}[Offline @ ${item.createdAt}] ${String(p.notes || '')}`.trim(),
            });

            if (!created.deduplicated && p.guestName && p.guestPhone) {
              const regConfig = await getBusinessGuestRegistrationConfig(tx, session.businessId);
              const val = validateGuestRegistrationInput(
                regConfig,
                {
                  fullName: String(p.guestName || ''),
                  phone: String(p.guestPhone || ''),
                  email: p.guestEmail ? String(p.guestEmail) : '',
                },
                Boolean(p.immediateCheckIn) ? 'checkin' : 'booking',
                { checkInDate: String(p.checkInDate || '') }
              );
              if (val.valid) {
                await saveGuestRegistrationForReservation(tx, {
                  businessId: session.businessId,
                  branchId: String(p.branchId || session.branchId || ''),
                  reservationId: created.reservationId,
                  checkOutDate: String(p.checkOutDate || ''),
                  retentionDays: regConfig.idRetentionDays,
                  guest: val.data,
                  verifiedAtCheckIn: Boolean(p.immediateCheckIn),
                  actorUserId: session.userId,
                  actorName: session.fullName,
                });
              }
            }
            return created;
          });

          results.push({
            clientTxId: item.clientTxId,
            status: res.deduplicated ? 'deduplicated' : 'committed',
            serverEntityId: res.reservationId,
            reference: res.bookingRef,
          });
        } else if (item.type === 'stock_wastage') {
          requirePermission(session, PERMISSIONS.INVENTORY_WASTAGE);
          const p = item.payload;
          const product = (await withTenantTransaction(session.businessId, (tx) =>
            tx
              .prepare(`SELECT id, business_id, branch_id, department_id FROM products WHERE id = ?`)
              .get(String(p.productId || ''))
          )) as
            | { id: string; business_id: string; branch_id: string; department_id: string }
            | undefined;

          if (!product) {
            throw new DomainError('Product not found for offline stock entry', 404);
          }
          await assertSameBusinessOrAlert(session, String(product.business_id), 'offline stock wastage product');
          await withTenantTransaction(session.businessId, async (tx) => {
            await assertBranchAccessOrAlert(session, String(product.branch_id), 'offline stock wastage adjustment', {
              allowCentralAccounting: isCompanyWide,
              tx,
            });
            await assertBranchOperational(tx, session.businessId, String(product.branch_id), 'offline stock adjustment');
          });
          await assertDepartmentAccessOrAlert(session, product.department_id, 'offline stock wastage sync');

          const movRes = await withTenantTransaction(session.businessId, async (tx) => {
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
