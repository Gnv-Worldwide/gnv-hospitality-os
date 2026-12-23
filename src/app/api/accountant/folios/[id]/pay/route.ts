import { NextRequest, NextResponse } from 'next/server';
import { getDb, withTenantTransaction } from '@/lib/db/client';
import {
  assertSameBusinessOrAlert,
  hasPermission,
  requireAccountantSession,
  requirePermission,
  requireSession,
} from '@/lib/auth/session';
import { isCentralAccountingAuthority, PERMISSIONS } from '@/lib/auth/permissions';
import { applyPaymentToFolio } from '@/lib/domain/folios';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError } from '@/lib/utils/format';

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const rawSession = await requireSession(req);
    const session = requireAccountantSession(rawSession);
    requirePermission(session, PERMISSIONS.POS_PAYMENTS_COLLECT);

    const { id } = await context.params;
    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);

    const folio = (await db
      .prepare(`SELECT id, business_id, branch_id FROM customer_folios WHERE id = ?`)
      .get(id)) as { id: string; business_id: string; branch_id: string } | undefined;
    if (!folio) {
      return NextResponse.json({ error: 'Customer folio not found' }, { status: 404 });
    }
    await assertSameBusinessOrAlert(session, folio.business_id, 'collect folio payment');

    if (!isCentralAccountingAuthority(session)) {
      if (!session.branchId || session.branchId !== String(folio.branch_id)) {
        return NextResponse.json(
          { error: 'Cross-branch folio settlement is prohibited for branch-scoped roles.' },
          { status: 403 }
        );
      }
    }

    const body = await req.json();
    const isDiscountAuth = hasPermission(session, PERMISSIONS.POS_DISCOUNT_APPLY);

    const result = await withTenantTransaction(session.businessId, (tx) =>
      applyPaymentToFolio(tx, {
        businessId: session.businessId,
        folioId: id,
        payments: body.payments || [],
        folioChargeId: body.folioChargeId || null,
        discountAmount: Number(body.discountAmount || 0),
        isDiscountAuthorized: isDiscountAuth,
        actorUserId: session.userId,
        actorName: session.fullName,
        notes: String(body.notes || ''),
        clientTxId: body.clientTxId || null,
      })
    );

    return NextResponse.json(result, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
