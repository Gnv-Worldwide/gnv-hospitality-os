import { NextRequest, NextResponse } from 'next/server';
import { getDb, withCustomerTransaction, withPlatformAdminTransaction, withTenantTransaction } from '@/lib/db/client';
import { requireSession, type AuthSession } from '@/lib/auth/session';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

async function runWithNotificationScope<T>(
  session: AuthSession,
  fn: (db: Awaited<ReturnType<typeof getDb>>) => Promise<T>
): Promise<T> {
  if (session.businessId) {
    return withTenantTransaction(session.businessId, fn);
  }
  if (session.portalType === 'platform_admin') {
    return withPlatformAdminTransaction(session.userId, fn);
  }
  return withCustomerTransaction(session.userId, session.customerId, fn);
}

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const result = await runWithNotificationScope(session, async (db) => {
      const [notifications, unreadRow] = await Promise.all([
        db
          .prepare(
            `SELECT id, category, title, message, link_url, is_read, created_at FROM notifications
             WHERE recipient_user_id = ?
             ORDER BY created_at DESC LIMIT 40`
          )
          .all(session.userId),
        db
          .prepare(`SELECT COUNT(*) AS cnt FROM notifications WHERE recipient_user_id = ? AND is_read = 0`)
          .get(session.userId) as Promise<{ cnt: number }>,
      ]);
      return { notifications, unreadCount: unreadRow.cnt };
    });

    return NextResponse.json(result);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const body = await parseBoundedJson<Record<string, unknown>>(req, 8 * 1024);

    await runWithNotificationScope(session, async (db) => {
      if (body.markAllRead) {
        await db.prepare(`UPDATE notifications SET is_read = 1 WHERE recipient_user_id = ?`).run(session.userId);
      } else if (body.notificationId) {
        await db.prepare(`UPDATE notifications SET is_read = 1 WHERE id = ? AND recipient_user_id = ?`).run(
          String(body.notificationId),
          session.userId
        );
      }
    });

    return NextResponse.json({ ok: true });
  } catch (err) {
    return handleApiError(err);
  }
}
