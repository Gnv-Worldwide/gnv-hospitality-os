import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { requireSession } from '@/lib/auth/session';
import { validateAndNormalizePhone } from '@/lib/domain/customers';
import { handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const db = await getDb();
    const user = await db.prepare(`SELECT id, email, phone, full_name, created_at FROM users WHERE id = ?`).get(session.userId);
    const customer = session.customerId
      ? await db
          .prepare(
            `SELECT id, customer_ref, user_id, business_id, full_name, email, phone, phone_normalized,
                    address, city, state_region, country, nationality, date_of_birth, gender,
                    consent_marketing, privacy_consent_at, loyalty_points, created_at
             FROM customers WHERE id = ?`
          )
          .get(session.customerId)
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
    const rawPhone = String(body.phone || '').trim();

    if (!fullName) {
      return NextResponse.json({ error: 'Full name is required' }, { status: 400 });
    }

    let phoneNormalized = '';
    if (rawPhone) {
      const check = validateAndNormalizePhone(rawPhone);
      if (!check.valid) {
        return NextResponse.json({ error: check.error }, { status: 400 });
      }
      phoneNormalized = check.normalized;
    }

    const db = await getDb();
    await db
      .prepare(`UPDATE users SET full_name = ?, phone = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(fullName, phoneNormalized || rawPhone, session.userId);
    if (session.customerId) {
      await db
        .prepare(
          `UPDATE customers SET
             full_name = ?,
             phone = ?,
             phone_normalized = COALESCE(NULLIF(?, ''), phone_normalized),
             address = COALESCE(?, address),
             city = COALESCE(?, city),
             state_region = COALESCE(?, state_region),
             country = COALESCE(?, country),
             nationality = COALESCE(?, nationality),
             date_of_birth = COALESCE(?, date_of_birth),
             gender = COALESCE(?, gender),
             updated_at = datetime('now')
           WHERE id = ?`
        )
        .run(
          fullName,
          phoneNormalized || rawPhone,
          phoneNormalized,
          body.address !== undefined ? String(body.address).trim() : null,
          body.city !== undefined ? String(body.city).trim() : null,
          body.stateRegion !== undefined ? String(body.stateRegion).trim() : null,
          body.country !== undefined ? String(body.country).trim() : null,
          body.nationality !== undefined ? String(body.nationality).trim() : null,
          body.dateOfBirth !== undefined ? String(body.dateOfBirth).trim() : null,
          body.gender !== undefined ? String(body.gender).trim() : null,
          session.customerId
        );
    }

    return NextResponse.json({ ok: true });
  } catch (err) {
    return handleApiError(err);
  }
}
