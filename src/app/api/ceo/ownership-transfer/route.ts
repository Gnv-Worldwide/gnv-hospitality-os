import { NextRequest, NextResponse } from 'next/server';
import { getDb, withTenantTransaction } from '@/lib/db/client';
import { requireCeoSession, requireSession } from '@/lib/auth/session';
import {
  cancelOwnershipTransfer,
  completeOwnershipTransfer,
  initiateOwnershipTransfer,
} from '@/lib/domain/workforce';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';
import { clearRateLimitBucket, peekRateLimit, recordRateLimitFailure } from '@/lib/utils/rate-limit';

const TRANSFER_COMPLETE_LIMIT = 5;
const TRANSFER_COMPLETE_WINDOW_MS = 15 * 60_000;

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const db = await getDb();
    const session = await requireCeoSession(rawSession, db);

    const transfers = await withTenantTransaction(session.businessId, (tx) =>
      tx
        .prepare(
          `SELECT ot.id, ot.status, ot.reason, ot.verification_method, ot.failed_attempts, ot.expires_at,
                  ot.created_at, ot.completed_at, ot.cancelled_at,
                  uf.full_name AS from_name, uf.email AS from_email,
                  ut.full_name AS to_name, ut.email AS to_email, ot.to_employee_id
           FROM ownership_transfers ot
           JOIN users uf ON uf.id = ot.from_user_id
           JOIN users ut ON ut.id = ot.to_user_id
           WHERE ot.business_id = ?
           ORDER BY ot.created_at DESC LIMIT 20`
        )
        .all(session.businessId)
    );

    return NextResponse.json({ transfers });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const db = await getDb();
    const session = await requireCeoSession(rawSession, db);
    const body = await parseBoundedJson<Record<string, unknown>>(req, 16 * 1024);
    const action = String(body.action || '').trim();

    if (action === 'initiate') {
      const result = await initiateOwnershipTransfer({
        session,
        currentPassword: String(body.currentPassword || ''),
        targetEmployeeId: String(body.targetEmployeeId || ''),
        reason: String(body.reason || ''),
      });
      return NextResponse.json(result, { status: 201 });
    }

    if (action === 'complete') {
      const rlKey = `ownership-transfer:${session.businessId}:${session.userId}`;
      const rlPeek = await peekRateLimit(req, rlKey, TRANSFER_COMPLETE_LIMIT, TRANSFER_COMPLETE_WINDOW_MS, 'ip');
      if (!rlPeek.allowed) {
        return NextResponse.json(
          { error: 'Too many failed ownership transfer attempts. Please wait before trying again.', code: 'RATE_LIMITED' },
          { status: 429, headers: { 'Retry-After': String(Math.max(1, rlPeek.retryAfterSeconds)) } }
        );
      }

      try {
        const result = await completeOwnershipTransfer({
          session,
          transferId: String(body.transferId || ''),
          verificationCode: String(body.verificationCode || ''),
        });
        await clearRateLimitBucket(req, rlKey, 'ip');
        return NextResponse.json(result);
      } catch (err) {
        await recordRateLimitFailure(req, rlKey, TRANSFER_COMPLETE_LIMIT, TRANSFER_COMPLETE_WINDOW_MS, 'ip').catch(() => {});
        throw err;
      }
    }

    if (action === 'cancel') {
      const result = await cancelOwnershipTransfer({
        session,
        transferId: String(body.transferId || ''),
      });
      return NextResponse.json(result);
    }

    return NextResponse.json({ error: 'Unsupported ownership transfer action.' }, { status: 400 });
  } catch (err) {
    return handleApiError(err);
  }
}
