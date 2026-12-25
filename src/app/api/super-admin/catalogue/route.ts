import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { requirePlatformAdminSession, requireSession } from '@/lib/auth/session';
import { getPlatformDomainConfig, updatePlatformDomainConfig } from '@/lib/domain/qr';
import {
  CatalogueSuperCategory,
  createOrUpdateGlobalCatalogueItem,
  searchGlobalCatalogue,
  SUPER_CATEGORY_LABELS,
} from '@/lib/menu/catalogue';
import { handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    requirePlatformAdminSession(rawSession);
    const { searchParams } = new URL(req.url);
    const db = await getDb();

    const [catalogue, domainConfig, qrStatsRows] = await Promise.all([
      searchGlobalCatalogue(db, {
        q: searchParams.get('q') || undefined,
        superCategory: searchParams.get('superCategory') || undefined,
        includeInactive: true,
      }),
      getPlatformDomainConfig(db),
      db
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

    return NextResponse.json({
      catalogue,
      superCategories: SUPER_CATEGORY_LABELS,
      domainConfig,
      qrStats: qrStatsRows,
    });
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

    if (body.action === 'update_central_domain') {
      const next = await updatePlatformDomainConfig(db, {
        centralQrDomain: String(body.centralQrDomain || ''),
        actorUserId: admin.userId,
        actorName: admin.fullName,
      });
      return NextResponse.json({ ok: true, domainConfig: next });
    }

    const item = await createOrUpdateGlobalCatalogueItem(db, {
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

    return NextResponse.json({ ok: true, item }, { status: body.id ? 200 : 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
