import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { requirePlatformAdminSession, requireSession } from '@/lib/auth/session';
import { updatePlatformBankConfig } from '@/lib/saas/subscriptions';
import { adminRefundSubscriptionPayment, adminReviewSubscriptionTransfer } from '@/lib/saas/super-admin';
import { handleApiError } from '@/lib/utils/format';

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const admin = requirePlatformAdminSession(rawSession, { requireSuperAdmin: true });
    const body = await req.json();
    const action = String(body.action || '');
    const db = await getDb();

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
      const next = await updatePlatformBankConfig(
        db,
        {
          companyName: body.companyName,
          bankName: body.bankName,
          accountName: body.accountName,
          accountNumber: body.accountNumber,
          instructions: body.instructions,
          supportEmail: body.supportEmail,
          supportPhone: body.supportPhone,
          defaultGraceDays: body.defaultGraceDays,
        },
        admin.userId,
        admin.fullName
      );
      return NextResponse.json({ ok: true, platformBank: next });
    }

    return NextResponse.json({ error: 'Unsupported Super Admin payment action' }, { status: 400 });
  } catch (err) {
    return handleApiError(err);
  }
}
