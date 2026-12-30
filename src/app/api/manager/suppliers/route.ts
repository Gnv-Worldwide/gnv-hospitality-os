import { NextRequest, NextResponse } from 'next/server';
import { newId, withTenantTransaction } from '@/lib/db/client';
import {
  assertNotCeoOperationalWrite,
  requireManagementSession,
  requirePermission,
  requireSession,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    const suppliers = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      return tx
        .prepare(`SELECT * FROM suppliers WHERE business_id = ? ORDER BY name ASC`)
        .all(session.businessId);
    });
    return NextResponse.json({ suppliers });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    requirePermission(session, PERMISSIONS.INVENTORY_RECEIVE);

    const body = await parseBoundedJson<Record<string, any>>(req, 16 * 1024);
    const name = String(body.name || '').trim();
    if (!name) {
      return NextResponse.json({ error: 'Supplier name is required' }, { status: 400 });
    }

    const id = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      assertNotCeoOperationalWrite(session, 'create supplier records');
      const nextId = newId('sup');
      await tx
        .prepare(
          `INSERT INTO suppliers (id, business_id, name, contact_person, phone, email, address) VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          nextId,
          session.businessId,
          name,
          String(body.contactPerson || ''),
          String(body.phone || ''),
          String(body.email || ''),
          String(body.address || '')
        );
      return nextId;
    });

    return NextResponse.json({ id, name }, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
