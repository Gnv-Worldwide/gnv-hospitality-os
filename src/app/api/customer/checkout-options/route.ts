import { NextRequest, NextResponse } from 'next/server';
import { withTenantTransaction } from '@/lib/db/client';
import { getPublicCheckoutPaymentConfig } from '@/lib/payments/business-config';
import { handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const businessId = String(searchParams.get('businessId') || '').trim();
    if (!businessId) {
      return NextResponse.json({ error: 'businessId is required' }, { status: 400 });
    }
    const config = await withTenantTransaction(businessId, (tx) => getPublicCheckoutPaymentConfig(tx, businessId));
    return NextResponse.json(config);
  } catch (err) {
    return handleApiError(err);
  }
}
