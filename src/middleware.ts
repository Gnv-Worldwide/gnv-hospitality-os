import { NextRequest, NextResponse } from 'next/server';

const PRIVATE_API_PREFIXES = [
  '/api/auth/',
  '/api/manager/',
  '/api/staff/',
  '/api/rider/',
  '/api/accountant/',
  '/api/super-admin/',
  '/api/notifications',
  '/api/realtime/',
  '/api/sync/',
  '/api/customer/orders',
  '/api/customer/bookings',
  '/api/customer/profile',
  '/api/customer/payments/',
  '/api/businesses/register',
];

export function middleware(req: NextRequest) {
  const res = NextResponse.next();
  const pathname = req.nextUrl.pathname;

  res.headers.set('X-Frame-Options', 'DENY');
  res.headers.set('X-Content-Type-Options', 'nosniff');
  res.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(self)');
  res.headers.set('X-DNS-Prefetch-Control', 'off');
  if (process.env.NODE_ENV === 'production') {
    res.headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }

  if (PRIVATE_API_PREFIXES.some((prefix) => pathname.startsWith(prefix))) {
    res.headers.set('Cache-Control', 'no-store, private');
  }

  return res;
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico|icons/|brand/).*)'],
};
