import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId, withTransaction } from '@/lib/db/client';
import { hashPasswordAsync, validateNewPasswordPolicy } from '@/lib/auth/crypto';
import { createUserSession, SESSION_COOKIE_NAME, sessionCookieOptions } from '@/lib/auth/session';
import { normalizePhone } from '@/lib/domain/customers';
import { isPlaceholderPublicSignupEmail } from '@/lib/auth/identity-validation';
import { checkRequestRateLimit, getClientIpForAudit } from '@/lib/utils/rate-limit';
import { DEFAULT_AUTH_MAX_BODY_BYTES, handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function POST(req: NextRequest) {
  try {
    const ip = getClientIpForAudit(req);
    const burst = await checkRequestRateLimit(req, 'customer-register', 20, 60_000);
    if (!burst.allowed) {
      return NextResponse.json(
        { error: 'Too many requests' },
        { status: 429, headers: { 'Retry-After': String(Math.max(1, burst.retryAfterSeconds)) } }
      );
    }

    const body = await parseBoundedJson(req, DEFAULT_AUTH_MAX_BODY_BYTES);
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const fullName = typeof body.fullName === 'string' ? body.fullName.trim() : '';
    const phone = typeof body.phone === 'string' ? body.phone.trim() : '';
    const passwordCheck = validateNewPasswordPolicy(body.password);

    if (!email || email.length > 254 || !fullName) {
      return NextResponse.json(
        { error: 'Full name, valid email, and password (6–128 characters) are required.' },
        { status: 400 }
      );
    }
    if (!passwordCheck.valid) {
      return NextResponse.json({ error: passwordCheck.error }, { status: 400 });
    }
    if (
      (process.env.NODE_ENV === 'production' || process.env.VERCEL_ENV === 'production') &&
      isPlaceholderPublicSignupEmail(email)
    ) {
      return NextResponse.json({ error: 'Please use a valid email address.' }, { status: 400 });
    }

    const db = await getDb();
    const existing = await db.prepare(`SELECT id FROM users WHERE LOWER(email) = ?`).get(email);
    if (existing) {
      return NextResponse.json({ error: 'An account with this email already exists.' }, { status: 409 });
    }

    const userId = newId('usr');
    const customerId = newId('cus');
    const passwordHash = await hashPasswordAsync(passwordCheck.password);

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
