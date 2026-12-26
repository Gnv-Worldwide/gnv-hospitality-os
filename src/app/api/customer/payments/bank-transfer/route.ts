import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId, withPlatformAdminTransaction, withTenantTransaction } from '@/lib/db/client';
import { requireSession } from '@/lib/auth/session';
import { withPlatformReadOrWrite } from '@/lib/auth/pg-auth-rpc';
import { createNotification, notifyManagement, recordAuditLog } from '@/lib/domain/audit';
import { emitBusinessEvent } from '@/lib/events/bus';
import { isBusinessPaymentMethodEnabled, resolveDestinationBankAccount } from '@/lib/payments/business-config';
import { DomainError, generateRef, handleApiError, parseBoundedJson, roundMoney, safeJsonParse } from '@/lib/utils/format';

async function logRejectedTransferSubmission(params: {
  businessId: string;
  branchId?: string | null;
  actorUserId: string;
  actorName: string;
  action: string;
  entityId: string;
  details: Record<string, unknown>;
}): Promise<void> {
  await withTenantTransaction(params.businessId, (tx) =>
    recordAuditLog(tx, {
      businessId: params.businessId,
      branchId: params.branchId || null,
      actorUserId: params.actorUserId,
      actorName: params.actorName,
      action: params.action,
      entityType: 'bank_transfer_submission',
      entityId: params.entityId,
      newValue: params.details,
    })
  ).catch(() => {});
}

export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req);
    if (!session.customerId) {
      return NextResponse.json({ error: 'Customer session required' }, { status: 403 });
    }

    const body = await parseBoundedJson<Record<string, any>>(req, 16 * 1024);
    const orderId = body.orderId ? String(body.orderId).trim() : null;
    const reservationId = body.reservationId ? String(body.reservationId).trim() : null;
    const transferReference = String(body.transferReference || '').trim();
    const normalizedRef = transferReference.toUpperCase();
    const senderName = String(body.senderName || session.fullName).trim();
    const evidenceNote = String(body.evidenceNote || '').trim();
    const clientTxId = body.clientTxId ? String(body.clientTxId).trim().slice(0, 80) : null;

    if ((!orderId && !reservationId) || !transferReference) {
      return NextResponse.json({ error: 'orderId or reservationId and transferReference are required' }, { status: 400 });
    }
    if (orderId && reservationId) {
      return NextResponse.json({ error: 'Specify either orderId or reservationId, not both.' }, { status: 400 });
    }

    const db = await getDb();
    let businessId = '';
    let branchId = '';
    let folioId = '';
    let outstandingAmount = 0;
    let purpose: 'main' | 'accommodation' = 'main';

    const targetLookup = await withPlatformReadOrWrite(db, session.userId, async (exec) => {
      if (orderId) {
        const ord = (await exec.prepare(`SELECT * FROM orders WHERE id = ?`).get(orderId)) as
          | Record<string, unknown>
          | undefined;
        return { kind: 'order' as const, row: ord };
      }
      const resv = (await exec.prepare(`SELECT * FROM reservations WHERE id = ?`).get(reservationId)) as
        | Record<string, unknown>
        | undefined;
      return { kind: 'reservation' as const, row: resv };
    });

    if (orderId) {
      const ord = targetLookup.row;
      if (!ord) return NextResponse.json({ error: 'Order not found' }, { status: 404 });
      if (String(ord.customer_id || '') !== session.customerId) {
        await logRejectedTransferSubmission({
          businessId: String(ord.business_id),
          branchId: String(ord.branch_id),
          actorUserId: session.userId,
          actorName: session.fullName,
          action: 'bank_transfer_unauthorized_order_rejected',
          entityId: orderId,
          details: { transferReference, attemptedCustomerId: session.customerId },
        });
        return NextResponse.json({ error: 'You are not authorized to submit payment for this order.' }, { status: 403 });
      }
      if (ord.payment_status === 'paid') {
        return NextResponse.json({ error: 'This order is already marked PAID' }, { status: 409 });
      }
      businessId = String(ord.business_id);
      branchId = String(ord.branch_id);
      folioId = String(ord.folio_id || '');
      outstandingAmount = roundMoney(Math.max(0, Number(ord.total_amount) - Number(ord.amount_paid || 0)));
    } else if (reservationId) {
      const resv = targetLookup.row;
      if (!resv) return NextResponse.json({ error: 'Booking not found' }, { status: 404 });
      if (String(resv.customer_id || '') !== session.customerId) {
        await logRejectedTransferSubmission({
          businessId: String(resv.business_id),
          branchId: String(resv.branch_id),
          actorUserId: session.userId,
          actorName: session.fullName,
          action: 'bank_transfer_unauthorized_booking_rejected',
          entityId: reservationId,
          details: { transferReference, attemptedCustomerId: session.customerId },
        });
        return NextResponse.json({ error: 'You are not authorized to submit payment for this booking.' }, { status: 403 });
      }
      if (Number(resv.balance_due) <= 0.01) {
        return NextResponse.json({ error: 'This booking is already paid in full' }, { status: 409 });
      }
      businessId = String(resv.business_id);
      branchId = String(resv.branch_id);
      folioId = String(resv.folio_id || '');
      outstandingAmount = roundMoney(Math.max(0, Number(resv.balance_due)));
      purpose = 'accommodation';
    }

    if (body.businessId && String(body.businessId).trim() !== businessId) {
      await logRejectedTransferSubmission({
        businessId,
        branchId,
        actorUserId: session.userId,
        actorName: session.fullName,
        action: 'bank_transfer_cross_business_mismatch_rejected',
        entityId: orderId || reservationId || transferReference,
        details: { claimedBusinessId: String(body.businessId), actualBusinessId: businessId, transferReference },
      });
      return NextResponse.json(
        { error: 'Order or reservation does not belong to the specified business.' },
        { status: 403 }
      );
    }

    if (folioId) {
      const folioRow = (await withTenantTransaction(businessId, (tx) =>
        tx
          .prepare(`SELECT id, business_id, branch_id, balance_due FROM customer_folios WHERE id = ?`)
          .get(folioId)
      )) as
        | { id: string; business_id: string; branch_id: string; balance_due: number }
        | undefined;
      if (!folioRow || String(folioRow.business_id) !== businessId || String(folioRow.branch_id) !== branchId) {
        await logRejectedTransferSubmission({
          businessId,
          branchId,
          actorUserId: session.userId,
          actorName: session.fullName,
          action: 'bank_transfer_folio_tenant_mismatch_rejected',
          entityId: folioId,
          details: { orderId, reservationId, transferReference },
        });
        return NextResponse.json({ error: 'Customer folio tenant mismatch.' }, { status: 403 });
      }
      outstandingAmount = roundMoney(Math.min(outstandingAmount, Math.max(0, Number(folioRow.balance_due || 0))));
    }

    if (outstandingAmount <= 0.01) {
      return NextResponse.json({ error: 'No remaining balance is due on this record.' }, { status: 409 });
    }

    // Validate amount against outstanding balance when explicitly provided
    let expectedAmount = outstandingAmount;
    if (body.amount !== undefined && body.amount !== null && body.amount !== '') {
      const submittedAmount = roundMoney(Number(body.amount));
      if (!Number.isFinite(submittedAmount) || submittedAmount <= 0 || submittedAmount > outstandingAmount + 0.01) {
        await logRejectedTransferSubmission({
          businessId,
          branchId,
          actorUserId: session.userId,
          actorName: session.fullName,
          action: 'bank_transfer_excessive_amount_rejected',
          entityId: orderId || reservationId || transferReference,
          details: { submittedAmount, outstandingAmount, transferReference },
        });
        return NextResponse.json(
          { error: 'Submitted transfer amount must be greater than zero and cannot exceed the outstanding balance.' },
          { status: 400 }
        );
      }
      expectedAmount = submittedAmount;
    }

    const bankPreflight = await withTenantTransaction(businessId, async (tx) => {
      const enabled = await isBusinessPaymentMethodEnabled(tx, businessId, 'bank_transfer');
      const reqBId = body.bankAccountId ? String(body.bankAccountId).trim() : null;
      const lookedUp = reqBId
        ? ((await tx.prepare(`SELECT * FROM business_bank_accounts WHERE id = ?`).get(reqBId)) as
            | Record<string, unknown>
            | undefined)
        : undefined;
      const resolvedDest = !reqBId ? await resolveDestinationBankAccount(tx, businessId, purpose, branchId) : undefined;
      return { enabled, reqBId, lookedUp, resolvedDest };
    });

    if (!bankPreflight.enabled) {
      return NextResponse.json({ error: 'Bank transfer is not enabled by this business.' }, { status: 400 });
    }

    const reqBankId = bankPreflight.reqBId;
    let bankAccount: Record<string, unknown> | undefined;
    if (reqBankId) {
      const lookedUpBank = bankPreflight.lookedUp;
      if (!lookedUpBank) {
        const crossBizBank = (await withPlatformReadOrWrite(db, session.userId, (exec) =>
          exec.prepare(`SELECT id, business_id FROM business_bank_accounts WHERE id = ? LIMIT 1`).get(reqBankId)
        )) as { id: string; business_id: string } | undefined;
        await logRejectedTransferSubmission({
          businessId,
          branchId,
          actorUserId: session.userId,
          actorName: session.fullName,
          action: crossBizBank ? 'bank_transfer_cross_business_bank_rejected' : 'bank_transfer_missing_bank_account_rejected',
          entityId: reqBankId,
          details: crossBizBank
            ? { bankBusinessId: crossBizBank.business_id, orderId, reservationId, transferReference }
            : { orderId, reservationId, transferReference },
        });
        if (crossBizBank && String(crossBizBank.business_id) !== businessId) {
          return NextResponse.json(
            { error: 'Selected bank account does not belong to this business.' },
            { status: 403 }
          );
        }
        return NextResponse.json({ error: 'Selected bank account was not found.' }, { status: 404 });
      }
      if (String(lookedUpBank.business_id) !== businessId) {
        await logRejectedTransferSubmission({
          businessId,
          branchId,
          actorUserId: session.userId,
          actorName: session.fullName,
          action: 'bank_transfer_cross_business_bank_rejected',
          entityId: reqBankId,
          details: { bankBusinessId: lookedUpBank.business_id, orderId, reservationId, transferReference },
        });
        return NextResponse.json(
          { error: 'Selected bank account does not belong to this business.' },
          { status: 403 }
        );
      }
      if (Number(lookedUpBank.is_active) !== 1) {
        await logRejectedTransferSubmission({
          businessId,
          branchId,
          actorUserId: session.userId,
          actorName: session.fullName,
          action: 'bank_transfer_inactive_bank_rejected',
          entityId: reqBankId,
          details: { orderId, reservationId, transferReference },
        });
        return NextResponse.json({ error: 'Selected receiving bank account is inactive.' }, { status: 400 });
      }
      if (lookedUpBank.branch_id && String(lookedUpBank.branch_id) !== branchId) {
        await logRejectedTransferSubmission({
          businessId,
          branchId,
          actorUserId: session.userId,
          actorName: session.fullName,
          action: 'bank_transfer_cross_branch_bank_rejected',
          entityId: reqBankId,
          details: { bankBranchId: lookedUpBank.branch_id, recordBranchId: branchId, transferReference },
        });
        return NextResponse.json(
          { error: 'Selected bank account is restricted to another branch.' },
          { status: 403 }
        );
      }
      bankAccount = lookedUpBank;
    } else {
      bankAccount = bankPreflight.resolvedDest;
    }

    if (!bankAccount) {
      return NextResponse.json(
        { error: 'This business has not configured an active receiving bank account for this branch.' },
        { status: 400 }
      );
    }

    const syncKey = clientTxId ? `trf-sub-${clientTxId}` : null;
    const submissionId = newId('bts');
    const submissionRef = generateRef('TRF');

    let rejectionToAudit: { action: string; entityId: string; details: Record<string, unknown>; error: string; status: number } | null = null;

    const txOutcome = await withTenantTransaction(businessId, async (tx) => {
      if (syncKey) {
        const existingSync = (await tx
          .prepare(`SELECT server_entity_id, response_json FROM sync_receipts WHERE business_id = ? AND client_tx_id = ?`)
          .get(businessId, syncKey)) as { server_entity_id: string; response_json: string } | undefined;
        if (existingSync) {
          const prev = safeJsonParse<Record<string, unknown>>(existingSync.response_json, {});
          if (prev.targetEntityId && prev.targetEntityId !== (orderId || reservationId)) {
            rejectionToAudit = {
              action: 'bank_transfer_idempotency_collision_rejected',
              entityId: existingSync.server_entity_id,
              details: { clientTxId, target: orderId || reservationId, prevTarget: prev.targetEntityId },
              error: 'Idempotency key belongs to another order or booking.',
              status: 409,
            };
            return null;
          }
          return { deduplicated: true as const, payload: prev };
        }
      }

      // Lock the target order/reservation inside the tenant transaction to serialize concurrent submissions
      const lockSuffix = tx.dialect === 'postgres' ? ' FOR UPDATE' : '';
      if (orderId) {
        const ordLocked = (await tx
          .prepare(`SELECT payment_status, total_amount, amount_paid FROM orders WHERE id = ? AND business_id = ?${lockSuffix}`)
          .get(orderId, businessId)) as { payment_status: string; total_amount: number; amount_paid: number } | undefined;
        if (!ordLocked || ordLocked.payment_status === 'paid') {
          rejectionToAudit = {
            action: 'bank_transfer_already_paid_rejected',
            entityId: orderId,
            details: { transferReference },
            error: 'This order is already paid or unavailable.',
            status: 409,
          };
          return null;
        }
      } else if (reservationId) {
        const resvLocked = (await tx
          .prepare(`SELECT balance_due FROM reservations WHERE id = ? AND business_id = ?${lockSuffix}`)
          .get(reservationId, businessId)) as { balance_due: number } | undefined;
        if (!resvLocked || Number(resvLocked.balance_due) <= 0.01) {
          rejectionToAudit = {
            action: 'bank_transfer_already_paid_rejected',
            entityId: reservationId,
            details: { transferReference },
            error: 'This booking is already paid in full.',
            status: 409,
          };
          return null;
        }
      }

      // Prevent duplicate/replayed transfer reference across business OR duplicate active pending submission on the same target
      const duplicateRef = (await tx
        .prepare(
          `SELECT id, submission_ref, status FROM bank_transfer_submissions
           WHERE business_id = ? AND UPPER(TRIM(transfer_reference)) = ?
             AND status IN ('awaiting_verification', 'verified_paid')
           LIMIT 1`
        )
        .get(businessId, normalizedRef)) as { id: string; submission_ref: string; status: string } | undefined;
      if (duplicateRef) {
        rejectionToAudit = {
          action: 'bank_transfer_duplicate_ref_rejected',
          entityId: duplicateRef.id,
          details: { transferReference, existingSubmissionRef: duplicateRef.submission_ref, status: duplicateRef.status },
          error: 'Duplicate or replayed bank transfer reference has already been submitted.',
          status: 409,
        };
        return null;
      }

      const settledPayRef = (await tx
        .prepare(
          `SELECT id FROM payments
           WHERE business_id = ? AND UPPER(TRIM(provider_ref)) = ? AND status = 'completed'
           LIMIT 1`
        )
        .get(businessId, normalizedRef)) as { id: string } | undefined;
      if (settledPayRef) {
        rejectionToAudit = {
          action: 'bank_transfer_replayed_payment_ref_rejected',
          entityId: settledPayRef.id,
          details: { transferReference, orderId, reservationId },
          error: 'This bank transfer reference has already been settled.',
          status: 409,
        };
        return null;
      }

      const activeForRecord = (await tx
        .prepare(
          orderId
            ? `SELECT id, submission_ref FROM bank_transfer_submissions WHERE business_id = ? AND order_id = ? AND status = 'awaiting_verification' LIMIT 1`
            : `SELECT id, submission_ref FROM bank_transfer_submissions WHERE business_id = ? AND reservation_id = ? AND status = 'awaiting_verification' LIMIT 1`
        )
        .get(businessId, orderId || reservationId)) as { id: string; submission_ref: string } | undefined;
      if (activeForRecord) {
        rejectionToAudit = {
          action: 'bank_transfer_duplicate_pending_rejected',
          entityId: activeForRecord.id,
          details: { transferReference, existingSubmissionRef: activeForRecord.submission_ref, orderId, reservationId },
          error: `A bank transfer verification (${activeForRecord.submission_ref}) is already awaiting accountant review for this record.`,
          status: 409,
        };
        return null;
      }

      await tx
        .prepare(
          `INSERT INTO bank_transfer_submissions
           (id, submission_ref, business_id, branch_id, bank_account_id, folio_id, order_id, reservation_id, customer_id, customer_name,
            expected_amount, transfer_reference, sender_name, evidence_note, status, verification_mode)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'awaiting_verification', 'manual')`
        )
        .run(
          submissionId,
          submissionRef,
          businessId,
          branchId,
          String(bankAccount!.id),
          folioId || null,
          orderId,
          reservationId,
          session.customerId,
          session.fullName,
          expectedAmount,
          transferReference,
          senderName,
          evidenceNote
        );

      if (orderId) {
        await tx
          .prepare(`UPDATE orders SET payment_choice = 'bank_transfer', updated_at = datetime('now') WHERE id = ? AND business_id = ?`)
          .run(orderId, businessId);
      }

      await notifyManagement(tx, businessId, {
        category: 'bank_transfer_pending',
        title: `Bank Transfer Awaiting Verification (${submissionRef})`,
        message: `${session.fullName} submitted transfer proof (${transferReference}) of ${expectedAmount} to ${bankAccount!.bank_name}.`,
        linkUrl: '/accountant',
      });

      await createNotification(tx, {
        businessId,
        recipientUserId: session.userId,
        recipientRole: 'customer',
        category: 'bank_transfer_submitted',
        title: `Transfer Proof Submitted: ${submissionRef}`,
        message: `Your transfer reference ${transferReference} has been sent to the Accountant for verification.`,
        linkUrl: orderId ? '/customer?tab=orders' : '/customer?tab=bookings',
      });

      await recordAuditLog(tx, {
        businessId,
        branchId,
        actorUserId: session.userId,
        actorName: session.fullName,
        action: 'bank_transfer_confirmation_submitted',
        entityType: 'bank_transfer_submission',
        entityId: submissionId,
        newValue: { submissionRef, transferReference, expectedAmount, bankAccountId: bankAccount!.id },
      });

      const responsePayload = {
        submissionId,
        submissionRef,
        status: 'awaiting_verification',
        paid: false,
        targetEntityId: orderId || reservationId,
        bankAccount: {
          bankName: bankAccount!.bank_name,
          accountName: bankAccount!.account_name,
          accountNumber: bankAccount!.account_number,
        },
        message: 'Transfer submitted and awaiting accountant verification against the business bank account.',
      };

      if (syncKey) {
        await tx
          .prepare(
            `INSERT INTO sync_receipts (id, business_id, client_tx_id, entity_type, server_entity_id, status, response_json)
             VALUES (?, ?, ?, 'bank_transfer_submission', ?, 'committed', ?)`
          )
          .run(newId('syn'), businessId, syncKey, submissionId, JSON.stringify(responsePayload));
      }

      return { deduplicated: false as const, payload: responsePayload };
    });

    if (rejectionToAudit) {
      const rej = rejectionToAudit as { action: string; entityId: string; details: Record<string, unknown>; error: string; status: number };
      await logRejectedTransferSubmission({
        businessId,
        branchId,
        actorUserId: session.userId,
        actorName: session.fullName,
        action: rej.action,
        entityId: rej.entityId,
        details: rej.details,
      });
      return NextResponse.json({ error: rej.error }, { status: rej.status });
    }

    if (!txOutcome) {
      throw new DomainError('Unable to record transfer submission.', 500);
    }

    if (txOutcome.deduplicated) {
      return NextResponse.json({ ...txOutcome.payload, deduplicated: true }, { status: 200 });
    }

    emitBusinessEvent({
      type: 'folio_charge',
      businessId,
      branchId,
      reference: submissionRef,
      amount: expectedAmount,
      summary: `Bank transfer proof ${submissionRef} awaiting accountant verification`,
      timestamp: new Date().toISOString(),
    });

    return NextResponse.json(txOutcome.payload, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
