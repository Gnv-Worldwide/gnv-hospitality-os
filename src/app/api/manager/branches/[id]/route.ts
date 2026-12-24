import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import {
  getTrustedEmployeeAuthority,
  requireManagementSession,
  requirePermission,
  requireSession,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import {
  archiveBranchForBusiness,
  getBranchDetail,
  permanentlyDeleteBranchForBusiness,
  reopenBranchForBusiness,
  temporarilyCloseBranchForBusiness,
  updateBranchDetailsForBusiness,
} from '@/lib/domain/branches';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    const { id } = await context.params;
    const db = await getDb();
    const detail = await getBranchDetail(db, session, id);
    return NextResponse.json(detail);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    requirePermission(session, PERMISSIONS.BRANCHES_MANAGE);

    const { id } = await context.params;
    const db = await getDb();
    const caller = await getTrustedEmployeeAuthority(db, session.userId, session.businessId);
    const body = await parseBoundedJson(req, 32 * 1024);
    const action = typeof body.action === 'string' ? body.action.trim() : 'edit';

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

    const res = await updateBranchDetailsForBusiness(session, caller, id, body);
    return NextResponse.json(res);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function DELETE(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    requirePermission(session, PERMISSIONS.BRANCHES_MANAGE);

    const { id } = await context.params;
    const db = await getDb();
    const caller = await getTrustedEmployeeAuthority(db, session.userId, session.businessId);

    let reason = '';
    try {
      const body = await parseBoundedJson(req, 8 * 1024);
      if (typeof body.reason === 'string') reason = body.reason;
    } catch {
      reason = new URL(req.url).searchParams.get('reason') || '';
    }

    const res = await permanentlyDeleteBranchForBusiness(session, caller, id, reason);
    if (res.blocked) {
      return NextResponse.json(
        {
          error: res.message,
          code: 'BRANCH_DELETE_BLOCKED',
          blockers: res.blockers,
          recommendation: 'archive',
        },
        { status: 409 }
      );
    }

    return NextResponse.json(res);
  } catch (err) {
    return handleApiError(err);
  }
}
