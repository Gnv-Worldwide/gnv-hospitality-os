import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { requireSession } from '@/lib/auth/session';
import { handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const db = await getDb();

    const notifications = await db
      .prepare(
        `SELECT * FROM notifications
         WHERE recipient_user_id = ?
         ORDER BY created_at DESC LIMIT 60`
      )
      .all(session.userId);

    const unreadCount = (
      (await db
        .prepare(`SELECT COUNT(*) AS cnt FROM notifications WHERE recipient_user_id = ? AND is_read = 0`)
        .get(session.userId)) as { cnt: number }
    ).cnt;

    return NextResponse.json({ notifications, unreadCount });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const body = await req.json();
    const db = await getDb();

    if (body.markAllRead) {
      await db.prepare(`UPDATE notifications SET is_read = 1 WHERE recipient_user_id = ?`).run(session.userId);
    } else if (body.notificationId) {
      await db.prepare(`UPDATE notifications SET is_read = 1 WHERE id = ? AND recipient_user_id = ?`).run(
        String(body.notificationId),
        session.userId
      );
    }

    return NextResponse.json({ ok: true });
  } catch (err) {
    return handleApiError(err);
  }
}
