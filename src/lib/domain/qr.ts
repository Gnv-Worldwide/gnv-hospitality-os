import type { DbClient } from '@/lib/db/client';
import { nowIso } from '@/lib/db/client';
import { recordAuditLog } from './audit';
import { safeJsonParse } from '@/lib/utils/format';

export interface PlatformDomainConfig {
  centralQrDomain: string;
  enforceHttpsInProd: boolean;
}

export async function getPlatformDomainConfig(db: DbClient): Promise<PlatformDomainConfig> {
  const row = (db.dialect === 'postgres' && !db.rlsContext
    ? await db.prepare(`SELECT public.public_get_platform_qr_domain() AS value_json`).get()
    : await db
        .prepare(`SELECT value_json FROM platform_settings WHERE key = 'gnv_platform_domain'`)
        .get()) as { value_json: string | null } | undefined;
  const saved = row?.value_json ? safeJsonParse<Partial<PlatformDomainConfig>>(row.value_json, {}) : {};
  const configured =
    saved.centralQrDomain ||
    process.env.NEXT_PUBLIC_APP_URL?.trim() ||
    process.env.APP_BASE_URL?.trim() ||
    '';

  return {
    centralQrDomain: configured.replace(/\/+$/, ''),
    enforceHttpsInProd: saved.enforceHttpsInProd !== false,
  };
}

export async function updatePlatformDomainConfig(
  db: DbClient,
  params: { centralQrDomain: string; actorUserId: string; actorName: string }
): Promise<PlatformDomainConfig> {
  const clean = params.centralQrDomain.trim().replace(/\/+$/, '');
  const next: PlatformDomainConfig = {
    centralQrDomain: clean,
    enforceHttpsInProd: true,
  };
  const now = nowIso();
  const exists = await db.prepare(`SELECT key FROM platform_settings WHERE key = 'gnv_platform_domain'`).get();
  if (exists) {
    await db
      .prepare(`UPDATE platform_settings SET value_json = ?, updated_by_user_id = ?, updated_at = ? WHERE key = 'gnv_platform_domain'`)
      .run(JSON.stringify(next), params.actorUserId, now);
  } else {
    await db
      .prepare(`INSERT INTO platform_settings (key, value_json, updated_by_user_id, updated_at) VALUES ('gnv_platform_domain', ?, ?, ?)`)
      .run(JSON.stringify(next), params.actorUserId, now);
  }

  await recordAuditLog(db, {
    businessId: null,
    actorUserId: params.actorUserId,
    actorName: params.actorName,
    action: 'platform_central_qr_domain_updated',
    entityType: 'platform_settings',
    entityId: 'gnv_platform_domain',
    newValue: next,
  });

  return next;
}

export function buildBusinessQrScanUrl(params: {
  qrToken: string;
  centralDomain?: string;
  customDomain?: string;
  fallbackOrigin?: string;
}): string {
  const custom = (params.customDomain || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  if (custom) {
    return `https://${custom}/q/${encodeURIComponent(params.qrToken)}`;
  }
  const base = (params.centralDomain || params.fallbackOrigin || '').trim().replace(/\/+$/, '');
  return base ? `${base}/q/${encodeURIComponent(params.qrToken)}` : `/q/${encodeURIComponent(params.qrToken)}`;
}
