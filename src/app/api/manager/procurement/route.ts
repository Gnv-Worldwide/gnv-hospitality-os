import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { requireManagementSession, requirePermission, requireSession } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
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
    const overview = await listProcurementOverview(db, session.businessId);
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
      const res = await createPurchaseRequest(db, {
        businessId: session.businessId,
        branchId: String(body.branchId || session.branchId || ''),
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
      const res = await createSupplierInvoice(db, {
        businessId: session.businessId,
        branchId: String(body.branchId || session.branchId || ''),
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
