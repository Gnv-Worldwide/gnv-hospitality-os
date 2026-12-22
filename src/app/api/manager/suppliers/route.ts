import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId } from '@/lib/db/client';
import { requireManagementSession, requirePermission, requireSession } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);
    const suppliers = await db
      .prepare(`SELECT * FROM suppliers WHERE business_id = ? ORDER BY name ASC`)
      .all(session.businessId);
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

    const body = await req.json();
    const name = String(body.name || '').trim();
    if (!name) {
      return NextResponse.json({ error: 'Supplier name is required' }, { status: 400 });
    }

    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);
    const id = newId('sup');
    await db
      .prepare(
        `INSERT INTO suppliers (id, business_id, name, contact_person, phone, email, address) VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        session.businessId,
        name,
        String(body.contactPerson || ''),
        String(body.phone || ''),
        String(body.email || ''),
        String(body.address || '')
      );

    return NextResponse.json({ id, name }, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
