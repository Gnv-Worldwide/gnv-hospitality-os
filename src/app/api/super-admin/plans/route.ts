import { NextRequest, NextResponse } from 'next/server';
import { getDb, nowIso } from '@/lib/db/client';
import { requirePlatformAdminSession, requireSession } from '@/lib/auth/session';
import { recordAuditLog } from '@/lib/domain/audit';
import { createOrUpdatePlan, listSubscriptionPlans } from '@/lib/saas/plans';
import { createPromoOffer } from '@/lib/saas/super-admin';
import { handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    requirePlatformAdminSession(rawSession);
    const db = await getDb();
    const [plans, promos] = await Promise.all([
      listSubscriptionPlans(db, { includeArchived: true, includeInactive: true }),
      db.prepare(`SELECT * FROM promotional_offers ORDER BY created_at DESC`).all(),
    ]);
    return NextResponse.json({ plans, promos });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const admin = requirePlatformAdminSession(rawSession, { requireSuperAdmin: true });
    const body = await req.json();
    const db = await getDb();

    if (body.kind === 'promo') {
      const created = await createPromoOffer(db, {
        code: String(body.code || ''),
        title: String(body.title || ''),
        description: String(body.description || ''),
        discountType: body.discountType === 'fixed' ? 'fixed' : 'percentage',
        discountValue: Number(body.discountValue || 0),
        applicablePlanCode: String(body.applicablePlanCode || ''),
        maxRedemptions: Number(body.maxRedemptions || 0),
        validUntil: body.validUntil ? String(body.validUntil) : undefined,
        actorUserId: admin.userId,
        actorName: admin.fullName,
      });
      return NextResponse.json({ ok: true, promo: created }, { status: 201 });
    }

    if (body.kind === 'toggle_promo') {
      await db
        .prepare(`UPDATE promotional_offers SET is_active = ? WHERE id = ?`)
        .run(body.isActive ? 1 : 0, String(body.id || ''));
      return NextResponse.json({ ok: true });
    }

    const plan = await createOrUpdatePlan(db, {
      id: body.id ? String(body.id) : undefined,
      code: String(body.code || ''),
      name: String(body.name || ''),
      description: body.description ? String(body.description) : undefined,
      annualPrice: Number(body.annualPrice ?? 0),
      currency: body.currency ? String(body.currency) : 'NGN',
      durationDays: body.durationDays ? Number(body.durationDays) : 365,
      maxStaff: Number(body.maxStaff ?? 3),
      maxBranches: Number(body.maxBranches ?? 1),
      features: Array.isArray(body.features) ? body.features.map(String) : [],
      promoDiscountPct: body.promoDiscountPct !== undefined ? Number(body.promoDiscountPct) : 0,
      promoLabel: body.promoLabel !== undefined ? String(body.promoLabel) : '',
      isCustom: Boolean(body.isCustom),
      isActive: body.isActive !== false,
      isArchived: Boolean(body.isArchived),
      sortOrder: body.sortOrder !== undefined ? Number(body.sortOrder) : undefined,
    });

    await recordAuditLog(db, {
      businessId: null,
      actorUserId: admin.userId,
      actorName: admin.fullName,
      action: body.id ? 'plan_updated' : 'plan_created',
      entityType: 'subscription_plan',
      entityId: plan.id,
      newValue: plan,
    });

    return NextResponse.json({ ok: true, plan });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const admin = requirePlatformAdminSession(rawSession, { requireSuperAdmin: true });
    const body = await req.json();
    const db = await getDb();

    if (body.action === 'archive_plan' && body.id) {
      await db
        .prepare(`UPDATE subscription_plans SET is_archived = ?, is_active = 0, updated_at = ? WHERE id = ?`)
        .run(body.isArchived === false ? 0 : 1, nowIso(), String(body.id));
      await recordAuditLog(db, {
        businessId: null,
        actorUserId: admin.userId,
        actorName: admin.fullName,
        action: 'plan_archived',
        entityType: 'subscription_plan',
        entityId: String(body.id),
      });
      return NextResponse.json({ ok: true });
    }

    return NextResponse.json({ error: 'Unsupported plan patch action' }, { status: 400 });
  } catch (err) {
    return handleApiError(err);
  }
}
