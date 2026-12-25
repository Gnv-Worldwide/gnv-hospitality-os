import { NextRequest, NextResponse } from 'next/server';
import { getDb, withPlatformAdminTransaction } from '@/lib/db/client';
import { PLATFORM_PERMISSIONS, requirePlatformPermission } from '@/lib/auth/platform-rbac';
import { requireSession } from '@/lib/auth/session';
import { savePlatformGatewayConfig, updatePlatformBankConfig } from '@/lib/saas/subscriptions';
import { adminRefundSubscriptionPayment, adminReviewSubscriptionTransfer } from '@/lib/saas/super-admin';
import { handleApiError } from '@/lib/utils/format';

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const db = await getDb();
    const { session: admin } = await requirePlatformPermission(
      rawSession,
      PLATFORM_PERMISSIONS.BILLING_MANAGE,
      { db }
    );
    const body = await req.json();
    const action = String(body.action || '');

    if (action === 'review_transfer') {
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
      const res = await adminRefundSubscriptionPayment(db, {
        paymentId: String(body.paymentId || ''),
        reason: String(body.reason || ''),
        actorUserId: admin.userId,
        actorName: admin.fullName,
      });
      return NextResponse.json(res);
    }

    if (action === 'update_platform_bank') {
      const runBank = (exec: typeof db) =>
        updatePlatformBankConfig(
          exec,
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
        );
      const next =
        db.dialect === 'postgres' ? await withPlatformAdminTransaction(admin.userId, runBank) : await runBank(db);
      return NextResponse.json({ ok: true, platformBank: next });
    }

    if (action === 'update_platform_gateway') {
      if (body.provider === 'flutterwave') {
        return NextResponse.json(
          { error: 'Flutterwave has been removed. Only Paystack is supported for GNV subscriptions.' },
          { status: 400 }
        );
      }
      const provider = 'paystack' as const;
      const mode = body.mode === 'live' ? 'live' : 'test';
      const runGw = (exec: typeof db) =>
        savePlatformGatewayConfig(exec, {
          provider,
          mode,
          publicKey: String(body.publicKey || ''),
          secretKey: body.secretKey ? String(body.secretKey) : undefined,
          webhookSecret: body.webhookSecret ? String(body.webhookSecret) : undefined,
          actorUserId: admin.userId,
          actorName: admin.fullName,
        });
      const validation =
        db.dialect === 'postgres' ? await withPlatformAdminTransaction(admin.userId, runGw) : await runGw(db);
      return NextResponse.json({ ok: true, validation });
    }

    return NextResponse.json({ error: 'Unsupported Super Admin payment action' }, { status: 400 });
  } catch (err) {
    return handleApiError(err);
  }
}
