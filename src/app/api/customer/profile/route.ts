import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { requireSession } from '@/lib/auth/session';
import { handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const db = await getDb();
    const user = await db.prepare(`SELECT id, email, phone, full_name, created_at FROM users WHERE id = ?`).get(session.userId);
    const customer = session.customerId
      ? await db.prepare(`SELECT * FROM customers WHERE id = ?`).get(session.customerId)
      : null;
    const addresses = session.customerId
      ? await db
          .prepare(
            `SELECT delivery_address FROM orders
             WHERE customer_id = ? AND delivery_address != ''
             GROUP BY delivery_address
             ORDER BY MAX(created_at) DESC LIMIT 8`
          )
          .all(session.customerId)
      : [];
    const transactions = session.customerId
      ? await db
          .prepare(
            `SELECT p.id, p.payment_ref, p.receipt_number, p.payment_method, p.payment_type, p.amount, p.status, p.provider_ref, p.created_at,
                    b.name AS business_name, b.currency
             FROM payments p
             JOIN businesses b ON b.id = p.business_id
             WHERE (p.order_id IN (SELECT id FROM orders WHERE customer_id = ?)
                    OR p.reservation_id IN (SELECT id FROM reservations WHERE customer_id = ?)
                    OR p.folio_id IN (SELECT id FROM customer_folios WHERE customer_id = ?))
             ORDER BY p.created_at DESC LIMIT 40`
          )
          .all(session.customerId, session.customerId, session.customerId)
      : [];
    return NextResponse.json({ user, customer, addresses, transactions });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const body = await req.json();
    const fullName = String(body.fullName || '').trim();
    const phone = String(body.phone || '').trim();

    if (!fullName) {
      return NextResponse.json({ error: 'Full name is required' }, { status: 400 });
    }

    const db = await getDb();
    await db
      .prepare(`UPDATE users SET full_name = ?, phone = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(fullName, phone, session.userId);
    if (session.customerId) {
      await db
        .prepare(`UPDATE customers SET full_name = ?, phone = ? WHERE id = ?`)
        .run(fullName, phone, session.customerId);
    }

    return NextResponse.json({ ok: true });
  } catch (err) {
    return handleApiError(err);
  }
}
