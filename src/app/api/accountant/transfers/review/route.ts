import { NextRequest, NextResponse } from 'next/server';
import { getDb, withTenantTransaction } from '@/lib/db/client';
import { requireAccountantSession, requirePermission, requireSession } from '@/lib/auth/session';
import { AuthError } from '@/lib/auth/errors';
import { isCentralAccountingAuthority, PERMISSIONS } from '@/lib/auth/permissions';
import { applyPaymentToFolio } from '@/lib/domain/folios';
import { createNotification, recordAuditLog } from '@/lib/domain/audit';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { DomainError, handleApiError } from '@/lib/utils/format';

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireAccountantSession(rawSession);
    requirePermission(session, PERMISSIONS.POS_PAYMENTS_COLLECT);

    const body = await req.json();
    const submissionId = String(body.submissionId || '').trim();
    const rawAction = body.action === undefined || body.action === null ? 'approve' : String(body.action);
    if (rawAction !== 'approve' && rawAction !== 'reject') {
      return NextResponse.json({ error: 'Invalid review action. Must be approve or reject.' }, { status: 400 });
    }
    const action: 'approve' | 'reject' = rawAction;
    const reviewNotes = String(body.reviewNotes || '').trim();

    if (!submissionId) {
      return NextResponse.json({ error: 'submissionId is required' }, { status: 400 });
    }

    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);
    const centralAccess = isCentralAccountingAuthority(session);

    const result = await withTenantTransaction(session.businessId, async (tx) => {
      const sub = (await tx
        .prepare(
          `SELECT * FROM bank_transfer_submissions WHERE id = ? AND business_id = ?${tx.dialect === 'postgres' ? ' FOR UPDATE' : ''}`
        )
        .get(submissionId, session.businessId)) as Record<string, unknown> | undefined;

      if (!sub) {
        throw new DomainError('Bank transfer submission not found for this business', 404);
      }

      if (!centralAccess) {
        if (!session.branchId || session.branchId !== String(sub.branch_id)) {
          throw new AuthError(
            'Cross-branch bank transfer verification is prohibited for branch-scoped roles.',
            403,
            'FORBIDDEN_BRANCH'
          );
        }
      }

      if (sub.status !== 'awaiting_verification') {
        throw new DomainError(`Transfer submission is already ${sub.status}`, 409, 'DUPLICATE_TRANSFER_REVIEW');
      }

      const folioId = String(sub.folio_id || '').trim();
      const subBranchId = String(sub.branch_id || '');
      if (folioId) {
        const folio = (await tx
          .prepare(`SELECT id, business_id, branch_id FROM customer_folios WHERE id = ? AND business_id = ?`)
          .get(folioId, session.businessId)) as { id: string; business_id: string; branch_id: string } | undefined;
        if (!folio || String(folio.branch_id) !== subBranchId) {
          throw new AuthError('Linked customer folio does not belong to this business and branch.', 403, 'FORBIDDEN_TENANT');
        }
      }

      if (sub.bank_account_id) {
        const bankAcc = (await tx
          .prepare(`SELECT id, branch_id FROM business_bank_accounts WHERE id = ? AND business_id = ?`)
          .get(String(sub.bank_account_id), session.businessId)) as
          | { id: string; branch_id: string | null }
          | undefined;
        if (!bankAcc || (bankAcc.branch_id && String(bankAcc.branch_id) !== subBranchId)) {
          throw new AuthError('Receiving bank account does not belong to this business branch.', 403, 'FORBIDDEN_TENANT');
        }
      }

      if (sub.order_id) {
        const ord = (await tx
          .prepare(`SELECT id, branch_id FROM orders WHERE id = ? AND business_id = ?`)
          .get(String(sub.order_id), session.businessId)) as { id: string; branch_id: string } | undefined;
        if (!ord || String(ord.branch_id) !== subBranchId) {
          throw new AuthError('Linked order does not belong to this business and branch.', 403, 'FORBIDDEN_TENANT');
        }
      }

      if (sub.reservation_id) {
        const resv = (await tx
          .prepare(`SELECT id, branch_id FROM reservations WHERE id = ? AND business_id = ?`)
          .get(String(sub.reservation_id), session.businessId)) as { id: string; branch_id: string } | undefined;
        if (!resv || String(resv.branch_id) !== subBranchId) {
          throw new AuthError('Linked reservation does not belong to this business and branch.', 403, 'FORBIDDEN_TENANT');
        }
      }

      const targetStatus = action === 'reject' ? 'rejected' : 'verified_paid';
      const effectiveNotes =
        action === 'reject'
          ? reviewNotes || 'Transfer could not be verified on bank statement.'
          : reviewNotes || 'Verified against business bank statement.';

      // Atomically claim the transition before any payment/notification side effects; rolls back on error.
      const claimRes = await tx
        .prepare(
          `UPDATE bank_transfer_submissions
           SET status = ?, reviewed_by_user_id = ?, reviewed_by_name = ?, review_notes = ?, reviewed_at = datetime('now')
           WHERE id = ? AND business_id = ? AND status = 'awaiting_verification'`
        )
        .run(targetStatus, session.userId, session.fullName, effectiveNotes, submissionId, session.businessId);

      if (claimRes.changes !== 1) {
        throw new DomainError(
          'Transfer submission has already been reviewed by another request.',
          409,
          'DUPLICATE_TRANSFER_REVIEW'
        );
      }

      if (action === 'reject') {
        if (sub.customer_id) {
          const cust = (await tx
            .prepare(`SELECT user_id FROM customers WHERE id = ? AND business_id = ?`)
            .get(String(sub.customer_id), session.businessId)) as { user_id: string | null } | undefined;
          if (cust?.user_id) {
            await createNotification(tx, {
              businessId: session.businessId,
              recipientUserId: cust.user_id,
              recipientRole: 'customer',
              category: 'bank_transfer_rejected',
              title: `Transfer Verification Failed: ${sub.submission_ref}`,
              message:
                reviewNotes || 'Your bank transfer could not be confirmed by our accountant. Please contact support.',
              linkUrl: '/customer?tab=orders',
            });
          }
        }

        await recordAuditLog(tx, {
          businessId: session.businessId,
          branchId: subBranchId,
          actorUserId: session.userId,
          actorName: session.fullName,
          action: 'bank_transfer_rejected',
          entityType: 'bank_transfer_submission',
          entityId: submissionId,
          newValue: { submissionRef: sub.submission_ref, reason: reviewNotes },
        });

        return { status: 'rejected', paid: false };
      }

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

      if (sub.customer_id) {
        const cust = (await tx
          .prepare(`SELECT user_id FROM customers WHERE id = ? AND business_id = ?`)
          .get(String(sub.customer_id), session.businessId)) as { user_id: string | null } | undefined;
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
        branchId: subBranchId,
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
