import { NextRequest, NextResponse } from 'next/server';
import { getDb, withPlatformAdminTransaction } from '@/lib/db/client';
import { PLATFORM_PERMISSIONS, requirePlatformPermission } from '@/lib/auth/platform-rbac';
import { requireSession } from '@/lib/auth/session';
import { getPlatformDomainConfig, updatePlatformDomainConfig } from '@/lib/domain/qr';
import {
  CatalogueSuperCategory,
  createOrUpdateGlobalCatalogueItem,
  searchGlobalCatalogue,
  SUPER_CATEGORY_LABELS,
} from '@/lib/menu/catalogue';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const db = await getDb();
    const { session: admin } = await requirePlatformPermission(
      rawSession,
      PLATFORM_PERMISSIONS.PLATFORM_SETTINGS_MANAGE,
      { db }
    );
    const { searchParams } = new URL(req.url);

    const runRead = async (exec: typeof db) => {
      const [catalogue, domainConfig, qrStatsRows] = await Promise.all([
        searchGlobalCatalogue(exec, {
          q: searchParams.get('q') || undefined,
          superCategory: searchParams.get('superCategory') || undefined,
          includeInactive: true,
        }),
        getPlatformDomainConfig(exec),
        exec
          .prepare(
            `SELECT b.id, b.name, b.slug, bp.custom_domain,
                    (SELECT COUNT(*) FROM tables t WHERE t.business_id = b.id AND t.qr_token IS NOT NULL) AS table_qrs,
                    (SELECT COUNT(*) FROM rooms r WHERE r.business_id = b.id AND r.qr_token IS NOT NULL AND r.is_active = 1) AS room_qrs,
                    (SELECT COUNT(*) FROM orders o WHERE o.business_id = b.id AND o.table_or_room_label LIKE '%(QR)%') AS qr_orders
             FROM businesses b
             LEFT JOIN business_profiles bp ON bp.business_id = b.id
             WHERE COALESCE(b.status, 'active') != 'archived'
             ORDER BY b.name ASC`
          )
          .all(),
      ]);

      return {
        catalogue,
        superCategories: SUPER_CATEGORY_LABELS,
        domainConfig,
        qrStats: qrStatsRows,
      };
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
      PLATFORM_PERMISSIONS.PLATFORM_SETTINGS_MANAGE,
      { db }
    );
    const body = await parseBoundedJson<Record<string, any>>(req, 32 * 1024);

    if (body.action === 'update_central_domain') {
      const runDomain = (exec: typeof db) =>
        updatePlatformDomainConfig(exec, {
          centralQrDomain: String(body.centralQrDomain || ''),
          actorUserId: admin.userId,
          actorName: admin.fullName,
        });
      const next =
        db.dialect === 'postgres' ? await withPlatformAdminTransaction(admin.userId, runDomain) : await runDomain(db);
      return NextResponse.json({ ok: true, domainConfig: next });
    }

    const runSaveItem = (exec: typeof db) =>
      createOrUpdateGlobalCatalogueItem(exec, {
        id: body.id ? String(body.id) : undefined,
        name: String(body.name || ''),
        superCategory: (body.superCategory || 'nigerian_foods') as CatalogueSuperCategory,
        subCategory: String(body.subCategory || 'General'),
        countryOfOrigin: String(body.countryOfOrigin || 'Nigeria'),
        departmentType: body.departmentType === 'bar' ? 'bar' : 'kitchen',
        productType: body.productType,
        defaultUnit: body.defaultUnit ? String(body.defaultUnit) : 'plate',
        description: body.description ? String(body.description) : undefined,
        imageUrl: body.imageUrl ? String(body.imageUrl) : undefined,
        ingredients: Array.isArray(body.ingredients)
          ? body.ingredients
          : String(body.ingredients || '')
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean),
        meatFishType: body.meatFishType ? String(body.meatFishType) : '',
        preparationOptions: Array.isArray(body.preparationOptions)
          ? body.preparationOptions
          : String(body.preparationOptions || '')
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean),
        isAlcoholic: Boolean(body.isAlcoholic),
        suggestedPrice: Number(body.suggestedPrice || 0),
        isActive: body.isActive !== false,
        actorUserId: admin.userId,
      });

    const item =
      db.dialect === 'postgres'
        ? await withPlatformAdminTransaction(admin.userId, runSaveItem)
        : await runSaveItem(db);

    return NextResponse.json({ ok: true, item }, { status: body.id ? 200 : 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
