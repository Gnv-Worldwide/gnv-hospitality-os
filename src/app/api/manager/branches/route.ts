import { NextRequest, NextResponse } from 'next/server';
import { getDb, withTenantTransaction } from '@/lib/db/client';
import {
  getTrustedEmployeeAuthority,
  requireManagementSession,
  requirePermission,
  requireSession,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import {
  archiveBranchForBusiness,
  createBranchForBusiness,
  listBranchesWithSummary,
  reopenBranchForBusiness,
  temporarilyCloseBranchForBusiness,
  updateBranchDetailsForBusiness,
} from '@/lib/domain/branches';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    const { searchParams } = new URL(req.url);
    const db = await getDb();
    const result = await listBranchesWithSummary(db, session, {
      status: searchParams.get('status'),
      search: searchParams.get('search'),
    });
    return NextResponse.json(result);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    requirePermission(session, PERMISSIONS.BRANCHES_MANAGE);

    const db = await getDb();
    const caller = await getTrustedEmployeeAuthority(db, session.userId, session.businessId);
    const body = await parseBoundedJson(req, 32 * 1024);
    const created = await createBranchForBusiness(session, caller, body);
    return NextResponse.json(created, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    requirePermission(session, PERMISSIONS.BRANCHES_MANAGE);

    const db = await getDb();
    const caller = await getTrustedEmployeeAuthority(db, session.userId, session.businessId);
    const body = await parseBoundedJson(req, 32 * 1024);
    const id = String(body.id || '').trim();
    if (!id) {
      return NextResponse.json({ error: 'Branch ID is required' }, { status: 400 });
    }

    const action = typeof body.action === 'string' ? body.action.trim() : '';
    if (action === 'temporarily_close') {
      const res = await temporarilyCloseBranchForBusiness(session, caller, id, String(body.reason || ''));
      return NextResponse.json(res);
    }
    if (action === 'reopen') {
      const res = await reopenBranchForBusiness(session, caller, id, typeof body.reason === 'string' ? body.reason : '');
      return NextResponse.json(res);
    }
    if (action === 'archive') {
      const res = await archiveBranchForBusiness(session, caller, id, String(body.reason || ''), body.confirm === true);
      return NextResponse.json(res);
    }

    // Legacy compatibility: handle isActive boolean toggle safely via lifecycle transitions
    if (!action && body.isActive === false) {
      const res = await temporarilyCloseBranchForBusiness(
        session,
        caller,
        id,
        typeof body.reason === 'string' && body.reason.trim() ? body.reason : 'Temporarily closed via management toggle'
      );
      return NextResponse.json(res);
    }
    if (!action && body.isActive === true) {
      const current = (await withTenantTransaction(session.businessId, (tx) =>
        tx.prepare(`SELECT status FROM branches WHERE id = ? AND business_id = ?`).get(id, session.businessId)
      )) as { status?: string } | undefined;
      if (current && current.status !== 'active') {
        const res = await reopenBranchForBusiness(session, caller, id, typeof body.reason === 'string' ? body.reason : '');
        return NextResponse.json(res);
      }
    }

    const updated = await updateBranchDetailsForBusiness(session, caller, id, body);
    return NextResponse.json(updated);
  } catch (err) {
    return handleApiError(err);
  }
}
