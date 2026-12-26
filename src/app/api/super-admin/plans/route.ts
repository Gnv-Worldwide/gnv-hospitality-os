import { NextRequest, NextResponse } from 'next/server';
import { getDb, nowIso, withPlatformAdminTransaction } from '@/lib/db/client';
import { PLATFORM_PERMISSIONS, requirePlatformPermission } from '@/lib/auth/platform-rbac';
import { requireSession } from '@/lib/auth/session';
import { recordAuditLog } from '@/lib/domain/audit';
import { createOrUpdatePlan, listSubscriptionPlans } from '@/lib/saas/plans';
import { createPromoOffer } from '@/lib/saas/super-admin';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const db = await getDb();
    const { session: admin } = await requirePlatformPermission(
      rawSession,
      PLATFORM_PERMISSIONS.SUBSCRIPTION_VIEW,
      { db }
    );
    const runRead = async (exec: typeof db) => {
      const [plans, promos] = await Promise.all([
        listSubscriptionPlans(exec, { includeArchived: true, includeInactive: true }),
        exec.prepare(`SELECT * FROM promotional_offers ORDER BY created_at DESC`).all(),
      ]);
      return { plans, promos };
    };
    const payload =
      db.dialect === 'postgres' ? await withPlatformAdminTransaction(admin.userId, runRead) : await runRead(db);
    return NextResponse.json(payload);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const db = await getDb();
    const { session: admin } = await requirePlatformPermission(
      rawSession,
      PLATFORM_PERMISSIONS.SUBSCRIPTION_MANAGE,
      { db }
    );
    const body = await parseBoundedJson<Record<string, any>>(req, 32 * 1024);

    const runWrite = async (exec: typeof db) => {
      if (body.kind === 'promo') {
        const created = await createPromoOffer(exec, {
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
        return { kind: 'promo' as const, promo: created };
      }

      if (body.kind === 'toggle_promo') {
        await exec
          .prepare(`UPDATE promotional_offers SET is_active = ? WHERE id = ?`)
          .run(body.isActive ? 1 : 0, String(body.id || ''));
        return { kind: 'toggle' as const };
      }

      const plan = await createOrUpdatePlan(exec, {
        id: body.id ? String(body.id) : undefined,
        code: String(body.code || ''),
        name: String(body.name || ''),
        description: body.description ? String(body.description) : undefined,
        annualPrice: Number(body.annualPrice ?? 0),
        currency: body.currency ? String(body.currency) : 'NGN',
        durationDays: body.durationDays ? Number(body.durationDays) : 365,
        maxStaff: Number(body.maxStaff ?? 3),
        maxBranches: Number(body.maxBranches ?? 1),
        billingInterval: ['monthly', 'quarterly', 'annual'].includes(String(body.billingInterval || ''))
          ? (String(body.billingInterval) as 'monthly' | 'quarterly' | 'annual')
          : undefined,
        trialDurationDays: body.trialDurationDays !== undefined ? Number(body.trialDurationDays) : undefined,
        maxStorageMb: body.maxStorageMb !== undefined ? Number(body.maxStorageMb) : undefined,
        restrictedModules: Array.isArray(body.restrictedModules) ? body.restrictedModules.map(String) : undefined,
        upgradePolicy: body.upgradePolicy ? String(body.upgradePolicy) : undefined,
        downgradePolicy: body.downgradePolicy ? String(body.downgradePolicy) : undefined,
        features: Array.isArray(body.features) ? body.features.map(String) : [],
        promoDiscountPct: body.promoDiscountPct !== undefined ? Number(body.promoDiscountPct) : 0,
        promoLabel: body.promoLabel !== undefined ? String(body.promoLabel) : '',
        isCustom: Boolean(body.isCustom),
        isActive: body.isActive !== false,
        isArchived: Boolean(body.isArchived),
        sortOrder: body.sortOrder !== undefined ? Number(body.sortOrder) : undefined,
      });

      await recordAuditLog(exec, {
        businessId: null,
        actorUserId: admin.userId,
        actorName: admin.fullName,
        action: body.id ? 'plan_updated' : 'plan_created',
        entityType: 'subscription_plan',
        entityId: plan.id,
        newValue: plan,
      });

      return { kind: 'plan' as const, plan };
    };

    const result =
      db.dialect === 'postgres' ? await withPlatformAdminTransaction(admin.userId, runWrite) : await runWrite(db);
    if (result.kind === 'promo') {
      return NextResponse.json({ ok: true, promo: result.promo }, { status: 201 });
    }
    if (result.kind === 'toggle') {
      return NextResponse.json({ ok: true });
    }
    return NextResponse.json({ ok: true, plan: result.plan });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const db = await getDb();
    const { session: admin } = await requirePlatformPermission(
      rawSession,
      PLATFORM_PERMISSIONS.SUBSCRIPTION_MANAGE,
      { db }
    );
    const body = await parseBoundedJson<Record<string, any>>(req, 16 * 1024);

    if (body.action === 'archive_plan' && body.id) {
      const runArchive = async (exec: typeof db) => {
        await exec
          .prepare(`UPDATE subscription_plans SET is_archived = ?, is_active = 0, updated_at = ? WHERE id = ?`)
          .run(body.isArchived === false ? 0 : 1, nowIso(), String(body.id));
        await recordAuditLog(exec, {
          businessId: null,
          actorUserId: admin.userId,
          actorName: admin.fullName,
          action: 'plan_archived',
          entityType: 'subscription_plan',
          entityId: String(body.id),
        });
      };
      if (db.dialect === 'postgres') {
        await withPlatformAdminTransaction(admin.userId, runArchive);
      } else {
        await runArchive(db);
      }
      return NextResponse.json({ ok: true });
    }

    return NextResponse.json({ error: 'Unsupported plan patch action' }, { status: 400 });
  } catch (err) {
    return handleApiError(err);
  }
}
