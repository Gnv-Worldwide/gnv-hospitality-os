import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import {
  assertBusinessInSpecialistScope,
  PLATFORM_PERMISSIONS,
  runWithPlatformAdminContext,
} from '@/lib/auth/platform-rbac';
import { requireSession } from '@/lib/auth/session';
import { assertGatewayActiveOrThrow } from '@/lib/payments/gateway-control';
import { savePlatformGatewayConfig, updatePlatformBankConfig } from '@/lib/saas/subscriptions';
import { adminRefundSubscriptionPayment, adminReviewSubscriptionTransfer } from '@/lib/saas/super-admin';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const body = await parseBoundedJson<Record<string, any>>(req, 16 * 1024);
    const action = String(body.action || '');
    const db = await getDb();

    if (action === 'review_transfer') {
      const admin = await runWithPlatformAdminContext(
        rawSession,
        PLATFORM_PERMISSIONS.BILLING_MANAGE,
        async ({ session, authority, tx }) => {
          const paymentRow = (await tx
            .prepare(`SELECT business_id FROM subscription_payments WHERE id = ? LIMIT 1`)
            .get(String(body.paymentId || ''))) as { business_id: string } | undefined;
          if (paymentRow) {
            assertBusinessInSpecialistScope(authority, paymentRow.business_id, 'review transfers for this business');
          }
          return session;
        }
      );
      const res = await adminReviewSubscriptionTransfer(db, {
        paymentId: String(body.paymentId || ''),
        decision: body.decision === 'reject' ? 'reject' : 'approve',
        notes: String(body.notes || ''),
        actorUserId: admin.userId,
        actorName: admin.fullName,
      });
      return NextResponse.json(res);
    }

    if (action === 'refund_payment') {
      const admin = await runWithPlatformAdminContext(
        rawSession,
        PLATFORM_PERMISSIONS.BILLING_MANAGE,
        async ({ session, authority, tx }) => {
          const paymentRow = (await tx
            .prepare(`SELECT business_id FROM subscription_payments WHERE id = ? LIMIT 1`)
            .get(String(body.paymentId || ''))) as { business_id: string } | undefined;
          if (paymentRow) {
            assertBusinessInSpecialistScope(authority, paymentRow.business_id, 'refund payments for this business');
          }
          return session;
        }
      );
      const res = await adminRefundSubscriptionPayment(db, {
        paymentId: String(body.paymentId || ''),
        reason: String(body.reason || ''),
        executionMode: body.executionMode === 'manual_adjustment' ? 'manual_adjustment' : body.executionMode === 'gateway' ? 'gateway' : undefined,
        actorUserId: admin.userId,
        actorName: admin.fullName,
      });
      return NextResponse.json(res);
    }

    if (action === 'update_platform_bank') {
      const next = await runWithPlatformAdminContext(
        rawSession,
        PLATFORM_PERMISSIONS.BILLING_MANAGE,
        ({ session: admin, tx }) =>
          updatePlatformBankConfig(
            tx,
            {
              companyName: body.companyName,
              bankName: body.bankName,
              accountName: body.accountName,
              accountNumber: body.accountNumber,
              swiftCode: body.swiftCode,
              instructions: body.instructions,
              supportEmail: body.supportEmail,
              supportPhone: body.supportPhone,
              defaultGraceDays: body.defaultGraceDays,
            },
            admin.userId,
            admin.fullName
          )
      );
      return NextResponse.json({ ok: true, platformBank: next });
    }

    if (action === 'update_platform_gateway') {
      const provider = body.provider === 'flutterwave' ? 'flutterwave' : 'paystack';
      await assertGatewayActiveOrThrow(db, provider, {
        channel: 'super_admin_platform_gateway',
        actorUserId: rawSession.userId,
        actorName: rawSession.fullName,
      });
      const mode = body.mode === 'live' ? 'live' : 'test';
      const validation = await runWithPlatformAdminContext(
        rawSession,
        PLATFORM_PERMISSIONS.BILLING_MANAGE,
        ({ session: admin, tx }) =>
          savePlatformGatewayConfig(tx, {
            provider,
            mode,
            publicKey: String(body.publicKey || ''),
            secretKey: body.secretKey ? String(body.secretKey) : undefined,
            webhookSecret: body.webhookSecret ? String(body.webhookSecret) : undefined,
            actorUserId: admin.userId,
            actorName: admin.fullName,
          })
      );
      return NextResponse.json({ ok: true, validation });
    }

    await runWithPlatformAdminContext(rawSession, PLATFORM_PERMISSIONS.BILLING_MANAGE, async () => null);
    return NextResponse.json({ error: 'Unsupported Super Admin payment action' }, { status: 400 });
  } catch (err) {
    return handleApiError(err);
  }
}
