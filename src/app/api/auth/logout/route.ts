import { NextRequest, NextResponse } from 'next/server';
import { getCurrentSession, revokeSessionById, SESSION_COOKIE_NAME, sessionCookieOptions } from '@/lib/auth/session';

export async function POST(req: NextRequest) {
  const session = await getCurrentSession(req);
  if (session) {
    await revokeSessionById(session.sessionId);
  }
  const res = NextResponse.json({ ok: true });
  res.cookies.set(SESSION_COOKIE_NAME, '', sessionCookieOptions(req, 0));
  return res;
}
