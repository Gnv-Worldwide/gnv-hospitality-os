import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId, withTenantTransaction } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  assertNotCeoOperationalWrite,
  buildSqlBranchFilter,
  requirePermission,
  requireSession,
  requireTenantStaffSession,
  resolveScopedBranchFilter,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { recordAuditLog } from '@/lib/domain/audit';
import { assertBranchOperational } from '@/lib/domain/branches';
import { getPlatformDomainConfig } from '@/lib/domain/qr';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    requirePermission(session, PERMISSIONS.TABLES_MANAGE);
    const { searchParams } = new URL(req.url);
    const branchId = searchParams.get('branchId') || null;
    const db = await getDb();
    const domainConfig = await getPlatformDomainConfig(db);

    const payload = await withTenantTransaction(session.businessId, async (tx) => {
      const scope = await resolveScopedBranchFilter(session, branchId, 'view branch tables and QR codes', { tx });
      const fT = buildSqlBranchFilter('t.branch_id', scope);

      const tables = await tx
        .prepare(
          `SELECT t.*, b.name AS branch_name, d.name AS department_name, d.type AS department_type
           FROM tables t
           JOIN branches b ON b.id = t.branch_id
           LEFT JOIN departments d ON d.id = t.department_id
           WHERE t.business_id = ? ${fT.clause}
           ORDER BY t.table_number ASC`
        )
        .all(session.businessId, ...fT.args);

      const bizProfile = (await tx
        .prepare(`SELECT custom_domain FROM business_profiles WHERE business_id = ?`)
        .get(session.businessId)) as { custom_domain?: string } | undefined;

      return {
        tables,
        qrDomain: {
          centralQrDomain: domainConfig.centralQrDomain,
          customDomain: bizProfile?.custom_domain || '',
        },
      };
    });

    return NextResponse.json(payload);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    const body = await parseBoundedJson<Record<string, unknown>>(req, 16 * 1024);

    const outcome = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      assertNotCeoOperationalWrite(session, 'create dining or bar tables');
      requirePermission(session, PERMISSIONS.TABLES_MANAGE);

      const targetBranchId = String(body.branchId || session.branchId || '').trim();
      if (!targetBranchId) {
        return { status: 400 as const, body: { error: 'Branch is required to create a table' } };
      }
      await assertBranchAccessOrAlert(session, targetBranchId, 'create dining table', { tx });
      await assertBranchOperational(tx, session.businessId, targetBranchId, 'table creation', {
        allowTemporarilyClosed: true,
      });

      const tableNumber = String(body.tableNumber || '').trim();
      if (!tableNumber) {
        return { status: 400 as const, body: { error: 'Table number or label is required' } };
      }

      const deptId = body.departmentId ? String(body.departmentId).trim() : session.departmentId;
      if (deptId) {
        const deptCheck = (await tx
          .prepare(`SELECT id, branch_id FROM departments WHERE id = ? AND business_id = ? LIMIT 1`)
          .get(deptId, session.businessId)) as { id: string; branch_id: string } | undefined;
        if (!deptCheck) {
          return { status: 404 as const, body: { error: 'Department not found for this business' } };
        }
        if (String(deptCheck.branch_id) !== targetBranchId) {
          return { status: 400 as const, body: { error: 'Selected department belongs to another branch' } };
        }
      }

      const id = newId('tbl');
      const qrToken = `qr_tbl_${crypto.randomUUID().slice(0, 12)}`;
      await tx
        .prepare(
          `INSERT INTO tables (id, business_id, branch_id, department_id, table_number, zone, capacity, qr_token)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          session.businessId,
          targetBranchId,
          deptId || null,
          tableNumber,
          String(body.zone || 'Main Hall').trim(),
          Math.max(1, Number(body.capacity || 4)),
          qrToken
        );

      await recordAuditLog(tx, {
        businessId: session.businessId,
        branchId: targetBranchId,
        departmentId: deptId || null,
        actorUserId: session.userId,
        actorName: session.fullName,
        action: 'table_created',
        entityType: 'table',
        entityId: id,
        newValue: { tableNumber, zone: body.zone || 'Main Hall', capacity: body.capacity || 4 },
      });

      return { status: 201 as const, body: { id, qrToken } };
    });

    return NextResponse.json(outcome.body, { status: outcome.status });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    const body = await parseBoundedJson<Record<string, unknown>>(req, 16 * 1024);
    const id = String(body.id || '').trim();
    if (!id) {
      return NextResponse.json({ error: 'Table ID is required' }, { status: 400 });
    }

    const outcome = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      assertNotCeoOperationalWrite(session, 'modify dining or bar tables');
      requirePermission(session, PERMISSIONS.TABLES_MANAGE);

      const tbl = (await tx
        .prepare(`SELECT * FROM tables WHERE id = ? AND business_id = ? LIMIT 1`)
        .get(id, session.businessId)) as Record<string, unknown> | undefined;
      if (!tbl) {
        return { status: 404 as const, body: { error: 'Table not found for this business' } };
      }
      await assertBranchAccessOrAlert(session, String(tbl.branch_id), 'edit dining table', { tx });

      const nextQrToken = body.regenerateQr ? `qr_tbl_${crypto.randomUUID().slice(0, 12)}` : null;
      await tx
        .prepare(
          `UPDATE tables
           SET table_number = COALESCE(?, table_number),
               zone = COALESCE(?, zone),
               capacity = COALESCE(?, capacity),
               status = COALESCE(?, status),
               qr_token = COALESCE(?, qr_token)
           WHERE id = ? AND business_id = ?`
        )
        .run(
          body.tableNumber !== undefined ? String(body.tableNumber).trim() : null,
          body.zone !== undefined ? String(body.zone).trim() : null,
          body.capacity !== undefined ? Math.max(1, Number(body.capacity)) : null,
          body.status ? String(body.status) : null,
          nextQrToken,
          id,
          session.businessId
        );

      await recordAuditLog(tx, {
        businessId: session.businessId,
        branchId: String(tbl.branch_id),
        departmentId: tbl.department_id ? String(tbl.department_id) : null,
        actorUserId: session.userId,
        actorName: session.fullName,
        action: nextQrToken ? 'table_qr_regenerated' : 'table_updated',
        entityType: 'table',
        entityId: id,
        newValue: { tableNumber: body.tableNumber ?? tbl.table_number, zone: body.zone ?? tbl.zone },
      });

      return { status: 200 as const, body: { ok: true, qrToken: nextQrToken || tbl.qr_token } };
    });

    return NextResponse.json(outcome.body, { status: outcome.status });
  } catch (err) {
    return handleApiError(err);
  }
}
