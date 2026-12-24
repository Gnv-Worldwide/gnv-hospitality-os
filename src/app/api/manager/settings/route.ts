import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId, withTransaction } from '@/lib/db/client';
import { requireManagementSession, requirePermission, requireSession } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { recordAuditLog } from '@/lib/domain/audit';
import { encryptSecret } from '@/lib/auth/crypto';
import { syncBusinessEmailDirectory } from '@/lib/email/centre';
import { normalizeGuestRegistrationConfig } from '@/lib/domain/guest-registration';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError, safeJsonParse } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    requirePermission(session, PERMISSIONS.BUSINESS_SETTINGS_MANAGE);
    const db = await getDb();

    const business = (await db
      .prepare(
        `SELECT b.*, bp.logo_url, bp.cover_url, bp.gallery_json, bp.description, bp.phone, bp.email, bp.website,
                bp.operating_hours, bp.services_json, bp.tax_id, bp.receipt_footer, bp.receipt_prefix,
                bp.brand_primary_color, bp.brand_accent_color, bp.custom_domain, bp.social_links_json,
                bp.show_powered_by_footer, bp.ordering_preferences_json, bp.guest_registration_config_json
         FROM businesses b
         LEFT JOIN business_profiles bp ON bp.business_id = b.id
         WHERE b.id = ?`
      )
      .get(session.businessId)) as Record<string, unknown>;

    const providers = await db
      .prepare(
        `SELECT provider, public_key, is_enabled, mode, updated_at,
                CASE WHEN secret_key_encrypted != '' THEN 1 ELSE 0 END AS has_secret
         FROM payment_provider_configs WHERE business_id = ?`
      )
      .all(session.businessId);

    return NextResponse.json({
      business: {
        ...business,
        services: safeJsonParse<string[]>(business?.services_json, []),
        gallery: safeJsonParse<string[]>(business?.gallery_json, []),
        socialLinks: safeJsonParse<Record<string, string>>(business?.social_links_json, {}),
        orderingPreferences: safeJsonParse<Record<string, unknown>>(business?.ordering_preferences_json, {}),
        guestRegistrationConfig: normalizeGuestRegistrationConfig(business?.guest_registration_config_json),
      },
      paymentProviders: providers,
    });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    requirePermission(session, PERMISSIONS.BUSINESS_SETTINGS_MANAGE);

    const body = await req.json();
    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId);

    await withTransaction(async (tx) => {
      await tx
        .prepare(
          `UPDATE businesses SET
             name = COALESCE(?, name),
             category = COALESCE(?, category),
             currency = COALESCE(?, currency),
             tax_rate = COALESCE(?, tax_rate),
             service_charge_rate = COALESCE(?, service_charge_rate),
             default_closing_time = COALESCE(?, default_closing_time),
             timezone = COALESCE(?, timezone),
             supports_delivery = COALESCE(?, supports_delivery),
             delivery_fee = COALESCE(?, delivery_fee),
             inventory_deduction_stage = COALESCE(?, inventory_deduction_stage),
             menu_publish_time = COALESCE(?, menu_publish_time),
             allow_alcohol = COALESCE(?, allow_alcohol),
             menu_mode = COALESCE(?, menu_mode),
             updated_at = datetime('now')
           WHERE id = ?`
        )
        .run(
          body.name ?? null,
          body.category ?? null,
          body.currency ?? null,
          body.taxRate ?? null,
          body.serviceChargeRate ?? null,
          body.defaultClosingTime ?? null,
          body.timezone ?? null,
          body.supportsDelivery !== undefined ? (body.supportsDelivery ? 1 : 0) : null,
          body.deliveryFee ?? null,
          body.inventoryDeductionStage ?? null,
          body.menuPublishTime ?? null,
          body.allowAlcohol !== undefined ? (body.allowAlcohol ? 1 : 0) : null,
          body.menuMode ?? null,
          session.businessId
        );

      await tx
        .prepare(
          `UPDATE business_profiles SET
             logo_url = COALESCE(?, logo_url),
             cover_url = COALESCE(?, cover_url),
             gallery_json = COALESCE(?, gallery_json),
             description = COALESCE(?, description),
             phone = COALESCE(?, phone),
             email = COALESCE(?, email),
             website = COALESCE(?, website),
             operating_hours = COALESCE(?, operating_hours),
             services_json = COALESCE(?, services_json),
             tax_id = COALESCE(?, tax_id),
             receipt_footer = COALESCE(?, receipt_footer),
             receipt_prefix = COALESCE(?, receipt_prefix),
             brand_primary_color = COALESCE(?, brand_primary_color),
             brand_accent_color = COALESCE(?, brand_accent_color),
             custom_domain = COALESCE(?, custom_domain),
             social_links_json = COALESCE(?, social_links_json),
             show_powered_by_footer = COALESCE(?, show_powered_by_footer),
             ordering_preferences_json = COALESCE(?, ordering_preferences_json),
             guest_registration_config_json = COALESCE(?, guest_registration_config_json)
           WHERE business_id = ?`
        )
        .run(
          body.logoUrl ?? null,
          body.coverUrl ?? null,
          Array.isArray(body.gallery) ? JSON.stringify(body.gallery) : null,
          body.description ?? null,
          body.phone ?? null,
          body.email ?? null,
          body.website ?? null,
          body.operatingHours ?? null,
          Array.isArray(body.services) ? JSON.stringify(body.services) : null,
          body.taxId ?? null,
          body.receiptFooter ?? null,
          body.receiptPrefix ?? null,
          body.brandPrimaryColor ?? null,
          body.brandAccentColor ?? null,
          body.customDomain ?? null,
          body.socialLinks ? JSON.stringify(body.socialLinks) : null,
          body.showPoweredByFooter !== undefined ? (body.showPoweredByFooter ? 1 : 0) : null,
          body.orderingPreferences ? JSON.stringify(body.orderingPreferences) : null,
          body.guestRegistrationConfig
            ? JSON.stringify(normalizeGuestRegistrationConfig(body.guestRegistrationConfig))
            : null,
          session.businessId
        );

      if (body.paymentProvider) {
        if (body.paymentProvider.provider !== 'paystack') {
          return NextResponse.json(
            { error: 'Unsupported payment provider. Only Paystack is supported.' },
            { status: 400 }
          );
        }
        const p = body.paymentProvider;
        const existing = await tx
          .prepare(`SELECT id FROM payment_provider_configs WHERE business_id = ? AND provider = ?`)
          .get(session.businessId, p.provider);
        if (existing) {
          await tx
            .prepare(
              `UPDATE payment_provider_configs
               SET public_key = COALESCE(?, public_key),
                   secret_key_encrypted = COALESCE(?, secret_key_encrypted),
                   is_enabled = COALESCE(?, is_enabled),
                   mode = COALESCE(?, mode),
                   updated_at = datetime('now')
               WHERE business_id = ? AND provider = ?`
            )
            .run(
              p.publicKey ?? null,
              p.secretKey ? encryptSecret(String(p.secretKey)) : null,
              p.isEnabled !== undefined ? (p.isEnabled ? 1 : 0) : null,
              p.mode ?? null,
              session.businessId,
              p.provider
            );
        } else {
          await tx
            .prepare(
              `INSERT INTO payment_provider_configs (id, business_id, provider, public_key, secret_key_encrypted, is_enabled, mode)
               VALUES (?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
              newId('ppc'),
              session.businessId,
              p.provider,
              String(p.publicKey || ''),
              p.secretKey ? encryptSecret(String(p.secretKey)) : '',
              p.isEnabled ? 1 : 0,
              String(p.mode || 'test')
            );
        }
      }

      await recordAuditLog(tx, {
        businessId: session.businessId,
        actorUserId: session.userId,
        actorName: session.fullName,
        action: 'business_settings_updated',
        entityType: 'business',
        entityId: session.businessId,
        newValue: { ...body, paymentProvider: body.paymentProvider ? { provider: body.paymentProvider.provider } : undefined },
      });
    });

    await syncBusinessEmailDirectory(db, session.businessId);

    return NextResponse.json({ ok: true });
  } catch (err) {
    return handleApiError(err);
  }
}
