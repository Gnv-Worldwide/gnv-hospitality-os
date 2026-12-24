import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { calculateDeliveryQuote, listDeliveryZones } from '@/lib/domain/delivery';
import { DomainError, handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const db = await getDb();
    const { searchParams } = new URL(req.url);
    const businessId = String(searchParams.get('businessId') || '').trim();
    const branchId = searchParams.get('branchId') || null;
    if (!businessId) {
      return NextResponse.json({ error: 'businessId is required' }, { status: 400 });
    }
    if (branchId) {
      const br = (await db
        .prepare(`SELECT id, status, is_active FROM branches WHERE id = ? AND business_id = ?`)
        .get(branchId, businessId)) as { id: string; status: string; is_active: number } | undefined;
      if (!br || br.status !== 'active' || Number(br.is_active) !== 1) {
        return NextResponse.json({ error: 'Branch is not active for delivery' }, { status: 403 });
      }
    }
    const zones = await listDeliveryZones(db, businessId, branchId, true);
    const biz = (await db
      .prepare(
        `SELECT supports_delivery, delivery_fee, delivery_fee_bearer, free_delivery_threshold,
                min_delivery_order_amount, max_delivery_distance_km, allow_cash_on_delivery, currency
         FROM businesses WHERE id = ?`
      )
      .get(businessId)) as Record<string, unknown> | undefined;

    return NextResponse.json({ zones, settings: biz || null });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const db = await getDb();
    const body = await req.json();
    const businessId = String(body.businessId || '').trim();
    if (!businessId) {
      return NextResponse.json({ error: 'businessId is required' }, { status: 400 });
    }
    if (body.branchId) {
      const br = (await db
        .prepare(`SELECT id, status, is_active FROM branches WHERE id = ? AND business_id = ?`)
        .get(String(body.branchId), businessId)) as { id: string; status: string; is_active: number } | undefined;
      if (!br || br.status !== 'active' || Number(br.is_active) !== 1) {
        throw new DomainError('Selected branch is not accepting delivery orders.', 403, 'BRANCH_UNAVAILABLE');
      }
    }
    const quote = await calculateDeliveryQuote(db, {
      businessId,
      branchId: body.branchId || null,
      zoneId: body.zoneId || null,
      orderSubtotal: Number(body.orderSubtotal || 0),
      customerLat: typeof body.customerLat === 'number' ? body.customerLat : null,
      customerLng: typeof body.customerLng === 'number' ? body.customerLng : null,
    });
    return NextResponse.json({ quote });
  } catch (err) {
    return handleApiError(err);
  }
}
