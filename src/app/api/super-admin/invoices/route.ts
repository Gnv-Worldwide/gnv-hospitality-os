import { NextRequest, NextResponse } from 'next/server';
import { getDb, nowIso, withPlatformAdminTransaction } from '@/lib/db/client';
import {
  assertBusinessInSpecialistScope,
  buildSqlBusinessScopeFilter,
  getSpecialistScopedBusinessIds,
  PLATFORM_PERMISSIONS,
  requirePlatformPermission,
} from '@/lib/auth/platform-rbac';
import { requireSession } from '@/lib/auth/session';
import { recordAuditLog } from '@/lib/domain/audit';
import { createSubscriptionInvoice } from '@/lib/saas/subscriptions';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const db = await getDb();
    const { searchParams } = new URL(req.url);
    const status = searchParams.get('status') || '';
    const q = (searchParams.get('q') || '').trim().toLowerCase();
    const currency = (searchParams.get('currency') || '').trim().toUpperCase();
    const page = Math.max(1, Number(searchParams.get('page') || 1));
    const pageSize = Math.min(100, Math.max(10, Number(searchParams.get('pageSize') || 25)));
    const offset = (page - 1) * pageSize;

    const load = async (exec: typeof db) => {
      const { authority } = await requirePlatformPermission(
        rawSession,
        [PLATFORM_PERMISSIONS.BILLING_VIEW, PLATFORM_PERMISSIONS.SUBSCRIPTION_VIEW],
        { db: exec }
      );
      const clauses: string[] = ['1 = 1'];
      const args: unknown[] = [];
      const fBiz = buildSqlBusinessScopeFilter('si.business_id', getSpecialistScopedBusinessIds(authority));
      if (fBiz.clause) {
        clauses.push(fBiz.clause.replace(/^\s*AND\s+/, ''));
        args.push(...fBiz.args);
      }
      if (status && status !== 'all') {
        clauses.push(`si.status = ?`);
        args.push(status);
      }
      if (currency && currency !== 'ALL') {
        clauses.push(`UPPER(si.currency) = ?`);
        args.push(currency);
      }
      if (q) {
        clauses.push(`(LOWER(si.invoice_number) LIKE ? OR LOWER(b.name) LIKE ? OR LOWER(si.plan_name) LIKE ?)`);
        const pat = `%${q}%`;
        args.push(pat, pat, pat);
      }

      const whereSql = clauses.join(' AND ');
      const totalRow = (await exec
        .prepare(`SELECT COUNT(*) AS cnt FROM subscription_invoices si JOIN businesses b ON b.id = si.business_id WHERE ${whereSql}`)
        .get(...args)) as { cnt?: number } | undefined;

      const invoices = await exec
        .prepare(
          `SELECT si.*, b.name AS business_name, b.slug AS business_slug, b.status AS business_status
           FROM subscription_invoices si
           JOIN businesses b ON b.id = si.business_id
           WHERE ${whereSql}
           ORDER BY si.created_at DESC
           LIMIT ? OFFSET ?`
        )
        .all(...args, pageSize, offset);

      return {
        invoices,
        pagination: {
          page,
          pageSize,
          total: Number(totalRow?.cnt ?? 0),
          totalPages: Math.max(1, Math.ceil(Number(totalRow?.cnt ?? 0) / pageSize)),
        },
      };
    };

    const payload =
      db.dialect === 'postgres' ? await withPlatformAdminTransaction(rawSession.userId, load) : await load(db);
    return NextResponse.json(payload);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const db = await getDb();
    const body = await parseBoundedJson<{
      action?: 'create_invoice' | 'void_invoice';
      businessId?: string;
      planCodeOrId?: string;
      billingAction?: 'initial' | 'renewal' | 'upgrade' | 'custom';
      promoCode?: string;
      customPrice?: number;
      invoiceId?: string;
      reason?: string;
    }>(req, 32 * 1024);

    const action = body.action || 'create_invoice';

    const run = async (exec: typeof db) => {
      const { session: admin, authority } = await requirePlatformPermission(
        rawSession,
        [PLATFORM_PERMISSIONS.BILLING_MANAGE, PLATFORM_PERMISSIONS.SUBSCRIPTION_MANAGE],
        { db: exec, targetBusinessId: body.businessId }
      );

      if (action === 'void_invoice') {
        const invoiceId = String(body.invoiceId || '').trim();
        const reason = String(body.reason || '').trim();
        if (!invoiceId || reason.length < 5) {
          return NextResponse.json({ error: 'invoiceId and void reason (min 5 chars) are required.' }, { status: 400 });
        }
        const inv = (await exec
          .prepare(`SELECT id, business_id, invoice_number, status FROM subscription_invoices WHERE id = ?`)
          .get(invoiceId)) as { id: string; business_id: string; invoice_number: string; status: string } | undefined;
        if (!inv) return NextResponse.json({ error: 'Invoice not found.' }, { status: 404 });
        assertBusinessInSpecialistScope(authority, inv.business_id, 'void invoices for this business');
        if (inv.status === 'paid' || inv.status === 'refunded') {
          return NextResponse.json({ error: 'Paid or refunded invoices cannot be voided; issue a refund instead.' }, { status: 400 });
        }
        await exec
          .prepare(`UPDATE subscription_invoices SET status = 'cancelled', notes = ? WHERE id = ?`)
          .run(`Voided by ${admin.fullName}: ${reason}`, invoiceId);
        await recordAuditLog(exec, {
          businessId: inv.business_id,
          actorUserId: admin.userId,
          actorName: admin.fullName,
          action: 'subscription_invoice_voided',
          entityType: 'subscription_invoice',
          entityId: invoiceId,
          newValue: { invoiceNumber: inv.invoice_number, reason },
        });
        return NextResponse.json({ ok: true, invoiceId, status: 'cancelled' });
      }

      if (!body.businessId || !body.planCodeOrId) {
        return NextResponse.json({ error: 'businessId and planCodeOrId are required.' }, { status: 400 });
      }
      const created = await createSubscriptionInvoice(exec, {
        businessId: String(body.businessId),
        planCodeOrId: String(body.planCodeOrId),
        billingAction: body.billingAction || 'custom',
        promoCode: body.promoCode,
        customPrice: body.customPrice,
        actorUserId: admin.userId,
        actorName: admin.fullName,
      });
      await exec
        .prepare(`UPDATE subscription_invoices SET notes = ? WHERE id = ?`)
        .run(`Issued on ${nowIso()} by ${admin.fullName}`, String(created.id));
      return NextResponse.json({ ok: true, invoice: created }, { status: 201 });
    };

    return db.dialect === 'postgres' ? await withPlatformAdminTransaction(rawSession.userId, run) : await run(db);
  } catch (err) {
    return handleApiError(err);
  }
}
