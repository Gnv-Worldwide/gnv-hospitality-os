import { NextRequest, NextResponse } from 'next/server';
import { withTenantTransaction } from '@/lib/db/client';
import { assertNotCeoOperationalWrite, requirePermission, requireSession, requireTenantStaffSession } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import {
  findExistingCustomerByPhoneForBusiness,
  findTenantCustomers,
  getCustomerHistoryForBusiness,
  registerPropertyCustomer,
} from '@/lib/domain/customers';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    requirePermission(session, PERMISSIONS.CUSTOMERS_VIEW);

    const { searchParams } = new URL(req.url);
    const phone = (searchParams.get('phone') || '').trim();
    const q = (searchParams.get('q') || phone).trim();

    const payload = await withTenantTransaction(session.businessId, async (tx) => {
      const matches = await findTenantCustomers(tx, session.businessId, q);

      let exactMatch = null;
      let history = null;
      if (phone) {
        const found = await findExistingCustomerByPhoneForBusiness(tx, session.businessId, phone);
        if (found) {
          exactMatch = found;
          history = await getCustomerHistoryForBusiness(tx, {
            businessId: session.businessId,
            customerId: String(found.id),
            actorUserId: session.userId,
            actorName: session.fullName,
          });
        }
      }

      return { matches, exactMatch, history };
    });

    return NextResponse.json(payload);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    requirePermission(session, PERMISSIONS.CUSTOMERS_MANAGE);

    const body = await parseBoundedJson<Record<string, unknown>>(req, 16 * 1024);
    const result = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      assertNotCeoOperationalWrite(session, 'register customer');
      return registerPropertyCustomer(tx, {
        businessId: session.businessId,
        branchId: session.branchId,
        fullName: String(body.fullName || ''),
        phone: String(body.phone || ''),
        email: String(body.email || ''),
        address: String(body.address || ''),
        dateOfBirth: String(body.dateOfBirth || ''),
        preferences: (body.preferences as Record<string, unknown>) || {},
        consentMarketing: Boolean(body.consentMarketing),
        actorUserId: session.userId,
        actorName: session.fullName,
      });
    });

    return NextResponse.json(result, { status: result.alreadyExisted ? 200 : 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
