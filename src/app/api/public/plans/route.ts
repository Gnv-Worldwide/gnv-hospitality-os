import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { evaluatePromoCode, getSubscriptionPlanByCodeOrId, listSubscriptionPlans } from '@/lib/saas/plans';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET() {
  try {
    const db = await getDb();
    const plans = await listSubscriptionPlans(db, { includeArchived: false, includeInactive: false });
    return NextResponse.json({ plans });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await parseBoundedJson<Record<string, any>>(req, 8 * 1024);
    const planCode = String(body.planCode || '').trim();
    const promoCode = String(body.promoCode || '').trim();
    const db = await getDb();
    const plan = await getSubscriptionPlanByCodeOrId(db, planCode);
    if (!plan) {
      return NextResponse.json({ error: 'Subscription plan not found' }, { status: 404 });
    }
    const evaluated = await evaluatePromoCode(db, {
      promoCode,
      planCode: plan.code,
      baseAmount: plan.effectiveAnnualPrice,
    });
    return NextResponse.json({ plan, pricing: evaluated });
  } catch (err) {
    return handleApiError(err);
  }
}
