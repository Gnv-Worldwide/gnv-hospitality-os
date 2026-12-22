import { NextRequest, NextResponse } from 'next/server';
import { getDb, withTransaction } from '@/lib/db/client';
import { requireAccountantSession, requirePermission, requireSession } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { applyPaymentToFolio } from '@/lib/domain/folios';
import { createNotification, recordAuditLog } from '@/lib/domain/audit';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError } from '@/lib/utils/format';

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireAccountantSession(rawSession);
    requirePermission(session, PERMISSIONS.POS_PAYMENTS_COLLECT);

    const body = await req.json();
    const submissionId = String(body.submissionId || '');
    const action = body.action === 'reject' ? 'reject' : 'approve';
    const reviewNotes = String(body.reviewNotes || '').trim();

    if (!submissionId) {
      return NextResponse.json({ error: 'submissionId is required' }, { status: 400 });
    }

    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);
    const sub = (await db
      .prepare(`SELECT * FROM bank_transfer_submissions WHERE id = ? AND business_id = ?`)
      .get(submissionId, session.businessId)) as Record<string, unknown> | undefined;

    if (!sub) {
      return NextResponse.json({ error: 'Bank transfer submission not found for this business' }, { status: 404 });
    }
    if (sub.status !== 'awaiting_verification') {
      return NextResponse.json({ error: `Transfer submission is already ${sub.status}` }, { status: 409 });
    }

    const result = await withTransaction(async (tx) => {
      if (action === 'reject') {
        await tx
          .prepare(
            `UPDATE bank_transfer_submissions
             SET status = 'rejected', reviewed_by_user_id = ?, reviewed_by_name = ?, review_notes = ?, reviewed_at = datetime('now')
             WHERE id = ? AND business_id = ? AND status = 'awaiting_verification'`
          )
          .run(
            session.userId,
            session.fullName,
            reviewNotes || 'Transfer could not be verified on bank statement.',
            submissionId,
            session.businessId
          );

        if (sub.customer_id) {
          const cust = (await tx.prepare(`SELECT user_id FROM customers WHERE id = ? AND business_id = ?`).get(String(sub.customer_id), session.businessId)) as
            | { user_id: string | null }
            | undefined;
          if (cust?.user_id) {
            await createNotification(tx, {
              businessId: session.businessId,
              recipientUserId: cust.user_id,
              recipientRole: 'customer',
              category: 'bank_transfer_rejected',
              title: `Transfer Verification Failed: ${sub.submission_ref}`,
              message: reviewNotes || 'Your bank transfer could not be confirmed by our accountant. Please contact support.',
              linkUrl: '/customer?tab=orders',
            });
          }
        }

        await recordAuditLog(tx, {
          businessId: session.businessId,
          branchId: String(sub.branch_id),
          actorUserId: session.userId,
          actorName: session.fullName,
          action: 'bank_transfer_rejected',
          entityType: 'bank_transfer_submission',
          entityId: submissionId,
          newValue: { submissionRef: sub.submission_ref, reason: reviewNotes },
        });

        return { status: 'rejected', paid: false };
      }

      const folioId = String(sub.folio_id || '');
      let receiptNumber = '';
      if (folioId) {
        const applied = await applyPaymentToFolio(tx, {
          businessId: session.businessId,
          folioId,
          bankAccountId: sub.bank_account_id ? String(sub.bank_account_id) : null,
          payments: [
            {
              method: 'bank_transfer',
              amount: Number(sub.expected_amount || 0),
              providerRef: String(sub.transfer_reference),
            },
          ],
          actorUserId: session.userId,
          actorName: session.fullName,
          notes: `Verified bank transfer (${sub.submission_ref} / ${sub.transfer_reference})`,
          clientTxId: `trf-${submissionId}`,
        });
        receiptNumber = applied.receiptNumber;
      }

      await tx
        .prepare(
          `UPDATE bank_transfer_submissions
           SET status = 'verified_paid', reviewed_by_user_id = ?, reviewed_by_name = ?, review_notes = ?, reviewed_at = datetime('now')
           WHERE id = ? AND business_id = ? AND status = 'awaiting_verification'`
        )
        .run(
          session.userId,
          session.fullName,
          reviewNotes || 'Verified against business bank statement.',
          submissionId,
          session.businessId
        );

      if (sub.customer_id) {
        const cust = (await tx.prepare(`SELECT user_id FROM customers WHERE id = ? AND business_id = ?`).get(String(sub.customer_id), session.businessId)) as
          | { user_id: string | null }
          | undefined;
        if (cust?.user_id) {
          await createNotification(tx, {
            businessId: session.businessId,
            recipientUserId: cust.user_id,
            recipientRole: 'customer',
            category: 'payment_confirmed',
            title: `Bank Transfer Verified: ${sub.submission_ref}`,
            message: `Your transfer of ${sub.expected_amount} has been confirmed (Receipt ${receiptNumber || sub.submission_ref}).`,
            linkUrl: sub.order_id ? '/customer?tab=orders' : '/customer?tab=bookings',
          });
        }
      }

      await recordAuditLog(tx, {
        businessId: session.businessId,
        branchId: String(sub.branch_id),
        actorUserId: session.userId,
        actorName: session.fullName,
        action: 'bank_transfer_verified',
        entityType: 'bank_transfer_submission',
        entityId: submissionId,
        newValue: { submissionRef: sub.submission_ref, receiptNumber, amount: sub.expected_amount },
      });

      return { status: 'verified_paid', paid: true, receiptNumber };
    });

    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    return handleApiError(err);
  }
}
