import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  requireManagementSession,
  requirePermission,
  requireSession,
  resolveScopedBranchFilter,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { assertBranchOperational } from '@/lib/domain/branches';
import {
  createPurchaseRequest,
  createSupplierInvoice,
  listProcurementOverview,
  recordSupplierPayment,
  reviewPurchaseRequest,
} from '@/lib/domain/enterprise';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    requirePermission(session, PERMISSIONS.INVENTORY_VIEW);
    const db = await getDb();
    const { searchParams } = new URL(req.url);
    const branchId = searchParams.get('branchId') || null;
    const scope = await resolveScopedBranchFilter(session, branchId, 'view procurement overview', { tx: db });
    const overview = await listProcurementOverview(
      db,
      session.businessId,
      scope.allBranches ? null : scope.branchIds
    );
    return NextResponse.json(overview);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    requirePermission(session, PERMISSIONS.PROCUREMENT_MANAGE);
    const body = await req.json();
    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);

    const kind = String(body.kind || '');
    if (kind === 'purchase_request') {
      const targetBranchId = String(body.branchId || session.branchId || '');
      await assertBranchAccessOrAlert(session, targetBranchId, 'create purchase request', { tx: db });
      await assertBranchOperational(db, session.businessId, targetBranchId, 'purchase request', {
        allowTemporarilyClosed: true,
      });
      const res = await createPurchaseRequest(db, {
        businessId: session.businessId,
        branchId: targetBranchId,
        departmentId: body.departmentId ? String(body.departmentId) : null,
        requestedByUserId: session.userId,
        actorName: session.fullName,
        title: String(body.title || ''),
        items: Array.isArray(body.items) ? body.items : [],
        notes: body.notes ? String(body.notes) : '',
      });
      return NextResponse.json({ ok: true, ...res }, { status: 201 });
    }

    if (kind === 'supplier_invoice') {
      const targetBranchId = String(body.branchId || session.branchId || '');
      await assertBranchAccessOrAlert(session, targetBranchId, 'create supplier invoice', { tx: db });
      await assertBranchOperational(db, session.businessId, targetBranchId, 'supplier invoice', {
        allowTemporarilyClosed: true,
      });
      const res = await createSupplierInvoice(db, {
        businessId: session.businessId,
        branchId: targetBranchId,
        supplierId: String(body.supplierId || ''),
        purchaseOrderId: body.purchaseOrderId ? String(body.purchaseOrderId) : null,
        grnNumber: body.grnNumber ? String(body.grnNumber) : '',
        subtotal: Number(body.subtotal || 0),
        taxAmount: Number(body.taxAmount || 0),
        dueDate: body.dueDate ? String(body.dueDate) : '',
        receiptUrl: body.receiptUrl ? String(body.receiptUrl) : '',
        notes: body.notes ? String(body.notes) : '',
        actorUserId: session.userId,
        actorName: session.fullName,
      });
      return NextResponse.json({ ok: true, ...res }, { status: 201 });
    }

    if (kind === 'supplier_payment') {
      const inv = (await db
        .prepare(`SELECT id, branch_id FROM supplier_invoices WHERE id = ? AND business_id = ?`)
        .get(String(body.supplierInvoiceId || ''), session.businessId)) as { id: string; branch_id: string } | undefined;
      if (!inv) {
        return NextResponse.json({ error: 'Supplier invoice not found' }, { status: 404 });
      }
      await assertBranchAccessOrAlert(session, inv.branch_id, 'record supplier payment', { tx: db });
      await assertBranchOperational(db, session.businessId, inv.branch_id, 'supplier payment', {
        allowTemporarilyClosed: true,
      });
      const res = await recordSupplierPayment(db, {
        businessId: session.businessId,
        supplierInvoiceId: String(body.supplierInvoiceId || ''),
        amount: Number(body.amount || 0),
        paymentMethod: body.paymentMethod ? String(body.paymentMethod) : 'bank_transfer',
        referenceNote: body.referenceNote ? String(body.referenceNote) : '',
        idempotencyKey: body.idempotencyKey ? String(body.idempotencyKey) : undefined,
        actorUserId: session.userId,
        actorName: session.fullName,
      });
      return NextResponse.json({ ok: true, ...res }, { status: 201 });
    }

    return NextResponse.json({ error: 'Unknown procurement kind' }, { status: 400 });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    requirePermission(session, PERMISSIONS.INVENTORY_APPROVE);
    const body = await req.json();
    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);

    if (body.kind === 'review_purchase_request') {
      const pr = (await db
        .prepare(`SELECT id, branch_id FROM purchase_requests WHERE id = ? AND business_id = ?`)
        .get(String(body.id || ''), session.businessId)) as { id: string; branch_id: string } | undefined;
      if (!pr) {
        return NextResponse.json({ error: 'Purchase request not found' }, { status: 404 });
      }
      await assertBranchAccessOrAlert(session, pr.branch_id, 'review purchase request', { tx: db });
      await assertBranchOperational(db, session.businessId, pr.branch_id, 'purchase request review', {
        allowTemporarilyClosed: true,
      });
      const status = String(body.status || '') as 'approved' | 'rejected';
      if (!['approved', 'rejected'].includes(status)) {
        return NextResponse.json({ error: 'status must be approved or rejected' }, { status: 400 });
      }
      const res = await reviewPurchaseRequest(db, {
        id: String(body.id || ''),
        businessId: session.businessId,
        status,
        reason: body.reason ? String(body.reason) : '',
        actorUserId: session.userId,
        actorName: session.fullName,
      });
      return NextResponse.json(res);
    }

    return NextResponse.json({ error: 'Unsupported procurement update' }, { status: 400 });
  } catch (err) {
    return handleApiError(err);
  }
}
