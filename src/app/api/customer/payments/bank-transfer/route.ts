import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId, withTransaction } from '@/lib/db/client';
import { requireSession } from '@/lib/auth/session';
import { createNotification, notifyManagement, recordAuditLog } from '@/lib/domain/audit';
import { emitBusinessEvent } from '@/lib/events/bus';
import { isBusinessPaymentMethodEnabled, resolveDestinationBankAccount } from '@/lib/payments/business-config';
import { generateRef, handleApiError } from '@/lib/utils/format';

export async function POST(req: NextRequest) {
  try {
    const session = await requireSession(req);
    if (!session.customerId) {
      return NextResponse.json({ error: 'Customer session required' }, { status: 403 });
    }

    const body = await req.json();
    const orderId = body.orderId ? String(body.orderId) : null;
    const reservationId = body.reservationId ? String(body.reservationId) : null;
    const transferReference = String(body.transferReference || '').trim();
    const senderName = String(body.senderName || session.fullName).trim();
    const evidenceNote = String(body.evidenceNote || '').trim();

    if ((!orderId && !reservationId) || !transferReference) {
      return NextResponse.json({ error: 'orderId or reservationId and transferReference are required' }, { status: 400 });
    }

    const db = await getDb();
    let businessId = '';
    let branchId = '';
    let folioId = '';
    let expectedAmount = 0;
    let purpose: 'main' | 'accommodation' = 'main';

    if (orderId) {
      const ord = (await db
        .prepare(`SELECT * FROM orders WHERE id = ? AND customer_id = ?`)
        .get(orderId, session.customerId)) as Record<string, unknown> | undefined;
      if (!ord) return NextResponse.json({ error: 'Order not found' }, { status: 404 });
      if (ord.payment_status === 'paid') {
        return NextResponse.json({ error: 'This order is already marked PAID' }, { status: 409 });
      }
      businessId = String(ord.business_id);
      branchId = String(ord.branch_id);
      folioId = String(ord.folio_id || '');
      expectedAmount = Math.max(0, Number(ord.total_amount) - Number(ord.amount_paid || 0));
    } else if (reservationId) {
      const resv = (await db
        .prepare(`SELECT * FROM reservations WHERE id = ? AND customer_id = ?`)
        .get(reservationId, session.customerId)) as Record<string, unknown> | undefined;
      if (!resv) return NextResponse.json({ error: 'Booking not found' }, { status: 404 });
      if (Number(resv.balance_due) <= 0.01) {
        return NextResponse.json({ error: 'This booking is already paid in full' }, { status: 409 });
      }
      businessId = String(resv.business_id);
      branchId = String(resv.branch_id);
      folioId = String(resv.folio_id || '');
      expectedAmount = Number(resv.balance_due);
      purpose = 'accommodation';
    }

    if (!(await isBusinessPaymentMethodEnabled(db, businessId, 'bank_transfer'))) {
      return NextResponse.json({ error: 'Bank transfer is not enabled by this business.' }, { status: 400 });
    }

    const reqBankId = body.bankAccountId ? String(body.bankAccountId) : null;
    const bankAccount = reqBankId
      ? ((await db
          .prepare(`SELECT * FROM business_bank_accounts WHERE id = ? AND business_id = ? AND is_active = 1`)
          .get(reqBankId, businessId)) as Record<string, unknown> | undefined)
      : await resolveDestinationBankAccount(db, businessId, purpose);

    if (!bankAccount) {
      return NextResponse.json(
        { error: 'This business has not configured an active receiving bank account.' },
        { status: 400 }
      );
    }

    const submissionId = newId('bts');
    const submissionRef = generateRef('TRF');

    await withTransaction(async (tx) => {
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
          String(bankAccount.id),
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
          .prepare(`UPDATE orders SET payment_choice = 'bank_transfer', updated_at = datetime('now') WHERE id = ?`)
          .run(orderId);
      }

      await notifyManagement(tx, businessId, {
        category: 'bank_transfer_pending',
        title: `Bank Transfer Awaiting Verification (${submissionRef})`,
        message: `${session.fullName} submitted transfer proof (${transferReference}) of ${expectedAmount} to ${bankAccount.bank_name}.`,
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
        newValue: { submissionRef, transferReference, expectedAmount, bankAccountId: bankAccount.id },
      });
    });

    emitBusinessEvent({
      type: 'folio_charge',
      businessId,
      branchId,
      reference: submissionRef,
      amount: expectedAmount,
      summary: `Bank transfer proof ${submissionRef} awaiting accountant verification`,
      timestamp: new Date().toISOString(),
    });

    return NextResponse.json(
      {
        submissionId,
        submissionRef,
        status: 'awaiting_verification',
        paid: false,
        bankAccount: {
          bankName: bankAccount.bank_name,
          accountName: bankAccount.account_name,
          accountNumber: bankAccount.account_number,
        },
        message: 'Transfer submitted and awaiting accountant verification against the business bank account.',
      },
      { status: 201 }
    );
  } catch (err) {
    return handleApiError(err);
  }
}
