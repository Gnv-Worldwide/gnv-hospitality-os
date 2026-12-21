import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId, withTransaction } from '@/lib/db/client';
import { hashPassword } from '@/lib/auth/crypto';
import { createUserSession, SESSION_COOKIE_NAME, sessionCookieOptions } from '@/lib/auth/session';
import { normalizePhone } from '@/lib/domain/customers';
import { isPlaceholderPublicSignupEmail } from '@/lib/auth/identity-validation';
import { checkRequestRateLimit } from '@/lib/utils/rate-limit';
import { handleApiError } from '@/lib/utils/format';

export async function POST(req: NextRequest) {
  try {
    const ip = req.headers.get('x-forwarded-for')?.split(',').at(-1)?.trim() || 'unknown';
    if (!(await checkRequestRateLimit(req, 'customer-register', 20, 60_000)).allowed) {
      return NextResponse.json({ error: 'Too many requests' }, { status: 429 });
    }

    const body = await req.json();
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    const fullName = String(body.fullName || '').trim();
    const phone = String(body.phone || '').trim();

    if (!email || !password || password.length < 6 || !fullName) {
      return NextResponse.json(
        { error: 'Full name, valid email, and password (min 6 characters) are required.' },
        { status: 400 }
      );
    }
    if (
      (process.env.NODE_ENV === 'production' || process.env.VERCEL_ENV === 'production') &&
      isPlaceholderPublicSignupEmail(email)
    ) {
      return NextResponse.json({ error: 'Please use a valid email address.' }, { status: 400 });
    }

    const db = await getDb();
    const existing = await db.prepare(`SELECT id FROM users WHERE email = ?`).get(email);
    if (existing) {
      return NextResponse.json({ error: 'An account with this email already exists.' }, { status: 409 });
    }

    const userId = newId('usr');
    const customerId = newId('cus');
    const passwordHash = hashPassword(password);

    await withTransaction(async (tx) => {
      await tx
        .prepare(`INSERT INTO users (id, email, phone, password_hash, full_name, portal_type) VALUES (?, ?, ?, ?, ?, 'customer')`)
        .run(userId, email, phone, passwordHash, fullName);

      await tx
        .prepare(`INSERT INTO customers (id, user_id, full_name, email, phone, phone_normalized) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(customerId, userId, fullName, email, phone, normalizePhone(phone));
    });

    const session = await createUserSession({
      userId,
      deviceInfo: req.headers.get('user-agent') || '',
      ipAddress: ip,
    });

    const res = NextResponse.json(
      {
        user: { id: userId, email, fullName, portalType: 'customer', customerId },
        redirectTo: '/customer',
      },
      { status: 201 }
    );
    res.cookies.set(SESSION_COOKIE_NAME, session.signedCookie, sessionCookieOptions(req));
    return res;
  } catch (err) {
    return handleApiError(err);
  }
}
