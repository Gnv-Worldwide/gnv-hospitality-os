import { NextRequest, NextResponse } from 'next/server';
import { withTenantTransaction } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  assertNotCeoOperationalWrite,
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
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    requirePermission(session, PERMISSIONS.INVENTORY_VIEW);
    const { searchParams } = new URL(req.url);
    const branchId = searchParams.get('branchId') || null;
    const overview = await withTenantTransaction(session.businessId, async (tx) => {
      const scope = await resolveScopedBranchFilter(session, branchId, 'view procurement overview', { tx });
      return listProcurementOverview(tx, session.businessId, scope.allBranches ? null : scope.branchIds);
    });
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
    const body = await parseBoundedJson<Record<string, any>>(req, 32 * 1024);

    const outcome = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);
      assertNotCeoOperationalWrite(session, 'submit purchase requests or supplier invoices (use Approval Centre to review requests)');

      const kind = String(body.kind || '');
      if (kind === 'purchase_request') {
        const targetBranchId = String(body.branchId || session.branchId || '');
        await assertBranchAccessOrAlert(session, targetBranchId, 'create purchase request', { tx });
        await assertBranchOperational(tx, session.businessId, targetBranchId, 'purchase request', {
          allowTemporarilyClosed: true,
        });
        const res = await createPurchaseRequest(tx, {
          businessId: session.businessId,
          branchId: targetBranchId,
          departmentId: body.departmentId ? String(body.departmentId) : null,
          requestedByUserId: session.userId,
          actorName: session.fullName,
          title: String(body.title || ''),
          items: Array.isArray(body.items) ? body.items : [],
          notes: body.notes ? String(body.notes) : '',
        });
        return { status: 201 as const, body: { ok: true, ...res } };
      }

      if (kind === 'supplier_invoice') {
        const targetBranchId = String(body.branchId || session.branchId || '');
        await assertBranchAccessOrAlert(session, targetBranchId, 'create supplier invoice', { tx });
        await assertBranchOperational(tx, session.businessId, targetBranchId, 'supplier invoice', {
          allowTemporarilyClosed: true,
        });
        const res = await createSupplierInvoice(tx, {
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
        return { status: 201 as const, body: { ok: true, ...res } };
      }

      if (kind === 'supplier_payment') {
        const inv = (await tx
          .prepare(`SELECT id, branch_id FROM supplier_invoices WHERE id = ? AND business_id = ?`)
          .get(String(body.supplierInvoiceId || ''), session.businessId)) as { id: string; branch_id: string } | undefined;
        if (!inv) {
          return { status: 404 as const, body: { error: 'Supplier invoice not found' } };
        }
        await assertBranchAccessOrAlert(session, inv.branch_id, 'record supplier payment', { tx });
        await assertBranchOperational(tx, session.businessId, inv.branch_id, 'supplier payment', {
          allowTemporarilyClosed: true,
        });
        const res = await recordSupplierPayment(tx, {
          businessId: session.businessId,
          supplierInvoiceId: String(body.supplierInvoiceId || ''),
          amount: Number(body.amount || 0),
          paymentMethod: body.paymentMethod ? String(body.paymentMethod) : 'bank_transfer',
          referenceNote: body.referenceNote ? String(body.referenceNote) : '',
          idempotencyKey: body.idempotencyKey ? String(body.idempotencyKey) : undefined,
          actorUserId: session.userId,
          actorName: session.fullName,
        });
        return { status: 201 as const, body: { ok: true, ...res } };
      }

      return { status: 400 as const, body: { error: 'Unknown procurement kind' } };
    });

    return NextResponse.json(outcome.body, { status: outcome.status });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    requirePermission(session, PERMISSIONS.INVENTORY_APPROVE);
    const body = await parseBoundedJson<Record<string, any>>(req, 16 * 1024);

    const outcome = await withTenantTransaction(session.businessId, async (tx) => {
      await assertSubscriptionAccess(tx, session.businessId);

      if (body.kind === 'review_purchase_request') {
        const pr = (await tx
          .prepare(`SELECT id, branch_id FROM purchase_requests WHERE id = ? AND business_id = ?`)
          .get(String(body.id || ''), session.businessId)) as { id: string; branch_id: string } | undefined;
        if (!pr) {
          return { status: 404 as const, body: { error: 'Purchase request not found' } };
        }
        await assertBranchAccessOrAlert(session, pr.branch_id, 'review purchase request', { tx });
        await assertBranchOperational(tx, session.businessId, pr.branch_id, 'purchase request review', {
          allowTemporarilyClosed: true,
        });
        const status = String(body.status || '') as 'approved' | 'rejected';
        if (!['approved', 'rejected'].includes(status)) {
          return { status: 400 as const, body: { error: 'status must be approved or rejected' } };
        }
        const res = await reviewPurchaseRequest(tx, {
          id: String(body.id || ''),
          businessId: session.businessId,
          status,
          reason: body.reason ? String(body.reason) : '',
          actorUserId: session.userId,
          actorName: session.fullName,
        });
        return { status: 200 as const, body: res };
      }

      return { status: 400 as const, body: { error: 'Unsupported procurement update' } };
    });

    return NextResponse.json(outcome.body, { status: outcome.status });
  } catch (err) {
    return handleApiError(err);
  }
}
