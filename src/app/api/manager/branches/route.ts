import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId, withTenantTransaction } from '@/lib/db/client';
import { requireManagementSession, requirePermission, requireSession } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { recordAuditLog } from '@/lib/domain/audit';
import { assertTransactionalQuota } from '@/lib/saas/subscriptions';
import { handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    const db = await getDb();
    const branches = await db
      .prepare(`SELECT * FROM branches WHERE business_id = ? ORDER BY is_primary DESC, created_at ASC`)
      .all(session.businessId);
    return NextResponse.json({ branches });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    requirePermission(session, PERMISSIONS.BRANCHES_MANAGE);

    const body = await req.json();
    const name = String(body.name || '').trim();
    const code = String(body.code || `BR-${Math.floor(100 + Math.random() * 900)}`).trim().toUpperCase();
    const address = String(body.address || '').trim();
    const city = String(body.city || '').trim();
    const state = String(body.state || city).trim();
    const country = String(body.country || 'Nigeria').trim();

    if (!name || !address || !city) {
      return NextResponse.json({ error: 'Branch name, address, and city are required' }, { status: 400 });
    }

    await getDb();
    const id = newId('br');
    await withTenantTransaction(session.businessId, async (tx) => {
      await assertTransactionalQuota(tx, session.businessId, { checkBranchLimit: true });
      await tx
        .prepare(
          `INSERT INTO branches (id, business_id, name, code, address, city, state, country, phone, timezone, closing_time, is_primary)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`
        )
        .run(
          id,
          session.businessId,
          name,
          code,
          address,
          city,
          state,
          country,
          String(body.phone || ''),
          String(body.timezone || 'Africa/Lagos'),
          String(body.closingTime || '00:00')
        );

      await recordAuditLog(tx, {
        businessId: session.businessId,
        branchId: id,
        actorUserId: session.userId,
        actorName: session.fullName,
        action: 'branch_created',
        entityType: 'branch',
        entityId: id,
        newValue: { name, code, city },
      });
    });

    return NextResponse.json({ id, name, code }, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    requirePermission(session, PERMISSIONS.BRANCHES_MANAGE);

    const body = await req.json();
    const id = String(body.id || '');
    await getDb();
    await withTenantTransaction(session.businessId, async (tx) => {
      const existing = (await tx
        .prepare(`SELECT * FROM branches WHERE id = ? AND business_id = ?`)
        .get(id, session.businessId)) as Record<string, unknown> | undefined;
      if (!existing) {
        throw new Error('BRANCH_NOT_FOUND');
      }
      if (body.isActive === true && Number(existing.is_active || 0) === 0) {
        await assertTransactionalQuota(tx, session.businessId, { checkBranchLimit: true });
      } else {
        await assertTransactionalQuota(tx, session.businessId);
      }

      await tx
        .prepare(
          `UPDATE branches SET
             name = COALESCE(?, name),
             address = COALESCE(?, address),
             city = COALESCE(?, city),
             closing_time = COALESCE(?, closing_time),
             timezone = COALESCE(?, timezone),
             is_active = COALESCE(?, is_active)
           WHERE id = ? AND business_id = ?`
        )
        .run(
          body.name ?? null,
          body.address ?? null,
          body.city ?? null,
          body.closingTime ?? null,
          body.timezone ?? null,
          body.isActive !== undefined ? (body.isActive ? 1 : 0) : null,
          id,
          session.businessId
        );

      await recordAuditLog(tx, {
        businessId: session.businessId,
        branchId: id,
        actorUserId: session.userId,
        actorName: session.fullName,
        action: 'branch_updated',
        entityType: 'branch',
        entityId: id,
        previousValue: existing,
        newValue: body,
      });
    });

    return NextResponse.json({ ok: true });
  } catch (err) {
    if (err instanceof Error && err.message === 'BRANCH_NOT_FOUND') {
      return NextResponse.json({ error: 'Branch not found' }, { status: 404 });
    }
    return handleApiError(err);
  }
}
