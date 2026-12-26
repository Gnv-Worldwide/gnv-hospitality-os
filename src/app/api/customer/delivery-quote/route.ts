import { NextRequest, NextResponse } from 'next/server';
import { withTenantTransaction } from '@/lib/db/client';
import { calculateDeliveryQuote, listDeliveryZones } from '@/lib/domain/delivery';
import { DomainError, handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const businessId = String(searchParams.get('businessId') || '').trim();
    const branchId = searchParams.get('branchId') || null;
    if (!businessId) {
      return NextResponse.json({ error: 'businessId is required' }, { status: 400 });
    }
    const result = await withTenantTransaction(businessId, async (tx) => {
      if (branchId) {
        const br = (await tx
          .prepare(`SELECT id, status, is_active FROM branches WHERE id = ? AND business_id = ?`)
          .get(branchId, businessId)) as { id: string; status: string; is_active: number } | undefined;
        if (!br || br.status !== 'active' || Number(br.is_active) !== 1) {
          return { error: 'Branch is not active for delivery', status: 403 as const };
        }
      }
      const zones = await listDeliveryZones(tx, businessId, branchId, true);
      const biz = (await tx
        .prepare(
          `SELECT supports_delivery, delivery_fee, delivery_fee_bearer, free_delivery_threshold,
                  min_delivery_order_amount, max_delivery_distance_km, allow_cash_on_delivery, currency
           FROM businesses WHERE id = ?`
        )
        .get(businessId)) as Record<string, unknown> | undefined;

      return { zones, settings: biz || null };
    });

    if ('error' in result && result.error) {
      return NextResponse.json({ error: result.error }, { status: result.status });
    }
    return NextResponse.json(result);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await parseBoundedJson<Record<string, any>>(req, 16 * 1024);
    const businessId = String(body.businessId || '').trim();
    if (!businessId) {
      return NextResponse.json({ error: 'businessId is required' }, { status: 400 });
    }
    const quote = await withTenantTransaction(businessId, async (tx) => {
      if (body.branchId) {
        const br = (await tx
          .prepare(`SELECT id, status, is_active FROM branches WHERE id = ? AND business_id = ?`)
          .get(String(body.branchId), businessId)) as { id: string; status: string; is_active: number } | undefined;
        if (!br || br.status !== 'active' || Number(br.is_active) !== 1) {
          throw new DomainError('Selected branch is not accepting delivery orders.', 403, 'BRANCH_UNAVAILABLE');
        }
      }
      return calculateDeliveryQuote(tx, {
        businessId,
        branchId: body.branchId || null,
        zoneId: body.zoneId || null,
        orderSubtotal: Number(body.orderSubtotal || 0),
        customerLat: typeof body.customerLat === 'number' ? body.customerLat : null,
        customerLng: typeof body.customerLng === 'number' ? body.customerLng : null,
      });
    });
    return NextResponse.json({ quote });
  } catch (err) {
    return handleApiError(err);
  }
}
