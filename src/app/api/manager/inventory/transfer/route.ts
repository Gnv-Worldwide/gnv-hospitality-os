import { NextRequest, NextResponse } from 'next/server';
import { withTransaction } from '@/lib/db/client';
import { requireManagementSession, requirePermission, requireSession } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { transferStockBetweenDepartments } from '@/lib/domain/inventory';
import { handleApiError } from '@/lib/utils/format';

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    requirePermission(session, PERMISSIONS.INVENTORY_TRANSFER);

    const body = await req.json();
    const result = await withTransaction((tx) =>
      transferStockBetweenDepartments(tx, {
        businessId: session.businessId,
        sourceProductId: String(body.sourceProductId),
        targetDepartmentId: String(body.targetDepartmentId),
        quantity: Number(body.quantity || 0),
        reason: String(body.reason || 'Department stock transfer'),
        approvedByUserId: session.userId,
        actorName: session.fullName,
      })
    );

    return NextResponse.json(result, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
