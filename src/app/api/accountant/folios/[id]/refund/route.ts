import { NextRequest, NextResponse } from 'next/server';
import { withTransaction } from '@/lib/db/client';
import { requirePermission, requireSession, requireTenantStaffSession } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { refundFolioPayment } from '@/lib/domain/folios';
import { handleApiError } from '@/lib/utils/format';

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    requirePermission(session, PERMISSIONS.POS_REFUND_ISSUE);

    const { id } = await context.params;
    const body = await req.json();

    const result = await withTransaction((tx) =>
      refundFolioPayment(tx, {
        businessId: session.businessId,
        folioId: id,
        folioChargeId: body.folioChargeId || null,
        paymentMethod: body.paymentMethod || 'cash',
        amount: Number(body.amount || 0),
        reason: String(body.reason || ''),
        actorUserId: session.userId,
        actorName: session.fullName,
      })
    );

    return NextResponse.json(result, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
