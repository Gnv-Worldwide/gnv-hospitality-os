import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId, withTransaction } from '@/lib/db/client';
import { requireManagementSession, requirePermission, requireSession } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { recordAuditLog } from '@/lib/domain/audit';
import { encryptSecret } from '@/lib/auth/crypto';
import { handleApiError, safeJsonParse } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    const db = await getDb();

    const business = (await db
      .prepare(
        `SELECT b.*, bp.logo_url, bp.cover_url, bp.description, bp.phone, bp.email, bp.website, bp.operating_hours, bp.services_json,
                bp.tax_id, bp.receipt_footer, bp.receipt_prefix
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
          session.businessId
        );

      await tx
        .prepare(
          `UPDATE business_profiles SET
             logo_url = COALESCE(?, logo_url),
             description = COALESCE(?, description),
             phone = COALESCE(?, phone),
             email = COALESCE(?, email),
             website = COALESCE(?, website),
             operating_hours = COALESCE(?, operating_hours),
             services_json = COALESCE(?, services_json),
             tax_id = COALESCE(?, tax_id),
             receipt_footer = COALESCE(?, receipt_footer),
             receipt_prefix = COALESCE(?, receipt_prefix)
           WHERE business_id = ?`
        )
        .run(
          body.logoUrl ?? null,
          body.description ?? null,
          body.phone ?? null,
          body.email ?? null,
          body.website ?? null,
          body.operatingHours ?? null,
          Array.isArray(body.services) ? JSON.stringify(body.services) : null,
          body.taxId ?? null,
          body.receiptFooter ?? null,
          body.receiptPrefix ?? null,
          session.businessId
        );

      if (body.paymentProvider && (body.paymentProvider.provider === 'paystack' || body.paymentProvider.provider === 'flutterwave')) {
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

    return NextResponse.json({ ok: true });
  } catch (err) {
    return handleApiError(err);
  }
}
