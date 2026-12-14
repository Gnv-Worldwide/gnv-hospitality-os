import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId } from '@/lib/db/client';
import { generateToken, hashPassword, hashToken } from '@/lib/auth/crypto';
import { checkRateLimit } from '@/lib/utils/rate-limit';
import { handleApiError } from '@/lib/utils/format';

export async function POST(req: NextRequest) {
  try {
    const ip = req.headers.get('x-forwarded-for') || 'local';
    if (!checkRateLimit(`reset:${ip}`, 15, 60_000).allowed) {
      return NextResponse.json({ error: 'Too many requests' }, { status: 429 });
    }

    const body = await req.json();
    const db = await getDb();

    // Step 1: Request reset token
    if (body.action === 'request' || (!body.token && body.email)) {
      const email = String(body.email || '').trim().toLowerCase();
      const user = (await db.prepare(`SELECT id, email FROM users WHERE LOWER(email) = ?`).get(email)) as
        | { id: string; email: string }
        | undefined;

      if (!user) {
        return NextResponse.json({
          ok: true,
          message: 'If an account matches that email, a password reset token has been generated.',
        });
      }

      const rawToken = generateToken(24);
      const tokenHash = hashToken(rawToken);
      const expiresAt = new Date(Date.now() + 3600 * 1000).toISOString();

      await db
        .prepare(`INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)`)
        .run(newId('prt'), user.id, tokenHash, expiresAt);

      // In production, deliver via email provider; returned in dev/local preview only when no SMTP is configured
      const devPreviewToken = process.env.SMTP_HOST ? undefined : rawToken;
      return NextResponse.json({
        ok: true,
        message: 'Password reset link/token generated.',
        devPreviewToken,
      });
    }

    // Step 2: Confirm reset
    const rawToken = String(body.token || '').trim();
    const newPassword = String(body.newPassword || '');
    if (!rawToken || newPassword.length < 6) {
      return NextResponse.json(
        { error: 'Valid reset token and new password (min 6 characters) are required.' },
        { status: 400 }
      );
    }

    const tokenHash = hashToken(rawToken);
    const tokenRow = (await db
      .prepare(
        `SELECT id, user_id, expires_at, used_at FROM password_reset_tokens WHERE token_hash = ?`
      )
      .get(tokenHash)) as { id: string; user_id: string; expires_at: string; used_at: string | null } | undefined;

    if (!tokenRow || tokenRow.used_at || new Date(tokenRow.expires_at).getTime() <= Date.now()) {
      return NextResponse.json({ error: 'Reset token is invalid or expired.' }, { status: 400 });
    }

    const newHash = hashPassword(newPassword);
    await db.prepare(`UPDATE users SET password_hash = ?, updated_at = datetime('now') WHERE id = ?`).run(
      newHash,
      tokenRow.user_id
    );
    await db.prepare(`UPDATE password_reset_tokens SET used_at = datetime('now') WHERE id = ?`).run(tokenRow.id);
    await db.prepare(`UPDATE sessions SET revoked_at = datetime('now') WHERE user_id = ?`).run(tokenRow.user_id);

    return NextResponse.json({ ok: true, message: 'Password updated successfully. Please sign in.' });
  } catch (err) {
    return handleApiError(err);
  }
}
