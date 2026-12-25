import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { requirePlatformAdminSession, requireSession } from '@/lib/auth/session';
import { getSuperAdminOverview } from '@/lib/saas/super-admin';
import { handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    requirePlatformAdminSession(rawSession);

    const { searchParams } = new URL(req.url);
    const filters = {
      search: searchParams.get('search') || undefined,
      plan: searchParams.get('plan') || undefined,
      status: searchParams.get('status') || undefined,
      dateFrom: searchParams.get('dateFrom') || undefined,
      dateTo: searchParams.get('dateTo') || undefined,
      paymentMethod: searchParams.get('paymentMethod') || undefined,
      includeArchived: searchParams.get('includeArchived') === '1' || searchParams.get('includeArchived') === 'true',
    };

    const db = await getDb();
    const data = await getSuperAdminOverview(db, filters);

    if (searchParams.get('format') === 'csv') {
      const lines = [
        ['Payment Ref', 'Invoice', 'Business', 'Plan', 'Billing Action', 'Method', 'Amount', 'Currency', 'Status', 'Date'].join(','),
        ...data.payments.map((p) =>
          [
            p.payment_ref,
            p.invoice_number,
            `"${String(p.business_name || '').replace(/"/g, '""')}"`,
            `"${String(p.plan_name || '').replace(/"/g, '""')}"`,
            p.billing_action,
            p.provider,
            p.amount,
            p.currency,
            p.status,
            p.created_at,
          ].join(',')
        ),
      ];
      return new NextResponse(lines.join('\n'), {
        status: 200,
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="gnv-subscription-revenue-${new Date().toISOString().slice(0, 10)}.csv"`,
        },
      });
    }

    return NextResponse.json(data);
  } catch (err) {
    return handleApiError(err);
  }
}
