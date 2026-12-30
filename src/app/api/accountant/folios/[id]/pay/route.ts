import { NextRequest, NextResponse } from 'next/server';
import { getDb, withTenantTransaction } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  assertNotCeoOperationalWrite,
  assertSameBusinessOrAlert,
  hasPermission,
  requireAccountantSession,
  requirePermission,
  requireSession,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { applyPaymentToFolio } from '@/lib/domain/folios';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const rawSession = await requireSession(req);
    const session = requireAccountantSession(rawSession);
    requirePermission(session, PERMISSIONS.POS_PAYMENTS_COLLECT);

    const { id } = await context.params;
    const body = await parseBoundedJson<Record<string, any>>(req, 16 * 1024);
    const isDiscountAuth = hasPermission(session, PERMISSIONS.POS_DISCOUNT_APPLY);

    const outcome = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      assertNotCeoOperationalWrite(session, 'collect folio payment');

      const folio = (await tx
        .prepare(`SELECT id, business_id, branch_id FROM customer_folios WHERE id = ?`)
        .get(id)) as { id: string; business_id: string; branch_id: string } | undefined;
      if (!folio) {
        return { status: 404 as const, body: { error: 'Customer folio not found' } };
      }
      await assertSameBusinessOrAlert(session, folio.business_id, 'collect folio payment');
      await assertBranchAccessOrAlert(session, String(folio.branch_id), 'collect folio payment', {
        allowCentralAccounting: true,
        tx,
      });

      const res = await applyPaymentToFolio(tx, {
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
      });
      return { status: 201 as const, body: res };
    });

    return NextResponse.json(outcome.body, { status: outcome.status });
  } catch (err) {
    return handleApiError(err);
  }
}
