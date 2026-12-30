import { NextRequest, NextResponse } from 'next/server';
import { withTenantTransaction } from '@/lib/db/client';
import { assertNotCeoOperationalWrite, requirePermission, requireSession, requireTenantStaffSession } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import {
  findExistingCustomerByPhoneForBusiness,
  getCustomerHistoryForBusiness,
  normalizePhone,
} from '@/lib/domain/customers';
import { recordAuditLog } from '@/lib/domain/audit';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    requirePermission(session, PERMISSIONS.CUSTOMERS_VIEW);

    const { id } = await context.params;
    const history = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      return getCustomerHistoryForBusiness(tx, {
        businessId: session.businessId,
        customerId: id,
        actorUserId: session.userId,
        actorName: session.fullName,
      });
    });
    return NextResponse.json(history);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    requirePermission(session, PERMISSIONS.CUSTOMERS_MANAGE);

    const { id } = await context.params;
    const body = await parseBoundedJson<Record<string, any>>(req, 32 * 1024);

    const result = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      assertNotCeoOperationalWrite(session, 'update customer profile');

      const history = await getCustomerHistoryForBusiness(tx, {
        businessId: session.businessId,
        customerId: id,
        actorUserId: session.userId,
        actorName: session.fullName,
      });

      if (body.phone) {
        const conflict = await findExistingCustomerByPhoneForBusiness(tx, session.businessId, String(body.phone));
        if (conflict && String(conflict.id) !== id) {
          return { status: 409 as const, body: { error: 'Another customer profile already uses this phone number.' } };
        }
      }

      await tx
        .prepare(
          `UPDATE customers SET
             full_name = COALESCE(?, full_name),
             email = COALESCE(?, email),
             phone = COALESCE(?, phone),
             phone_normalized = COALESCE(?, phone_normalized),
             address = COALESCE(?, address),
             date_of_birth = COALESCE(?, date_of_birth),
             preferences_json = COALESCE(?, preferences_json),
             consent_marketing = COALESCE(?, consent_marketing),
             updated_at = datetime('now')
           WHERE id = ? AND business_id = ?`
        )
        .run(
          body.fullName ?? null,
          body.email ?? null,
          body.phone ?? null,
          body.phone ? normalizePhone(String(body.phone)) : null,
          body.address ?? null,
          body.dateOfBirth ?? null,
          body.preferences ? JSON.stringify(body.preferences) : null,
          body.consentMarketing !== undefined ? (body.consentMarketing ? 1 : 0) : null,
          id,
          session.businessId
        );

      await recordAuditLog(tx, {
        businessId: session.businessId,
        branchId: session.branchId,
        actorUserId: session.userId,
        actorName: session.fullName,
        action: 'customer_profile_updated',
        entityType: 'customer',
        entityId: id,
        previousValue: {
          fullName: history.customer.full_name,
          phone: history.customer.phone,
          email: history.customer.email,
        },
        newValue: body,
      });

      return { status: 200 as const, body: { ok: true } };
    });

    return NextResponse.json(result.body, { status: result.status });
  } catch (err) {
    return handleApiError(err);
  }
}
