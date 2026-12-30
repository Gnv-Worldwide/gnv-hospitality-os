import { NextRequest, NextResponse } from 'next/server';
import { getDb, withTenantTransaction } from '@/lib/db/client';
import { normalizeGuestRegistrationConfig } from '@/lib/domain/guest-registration';
import { evaluateMenuForBusiness } from '@/lib/menu/scheduler';
import { handleApiError, safeJsonParse } from '@/lib/utils/format';

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  try {
    const { slug } = await context.params;
    const { searchParams } = new URL(req.url);
    const checkIn = searchParams.get('checkIn');
    const checkOut = searchParams.get('checkOut');
    const branchFilter = searchParams.get('branchId');

    const db = await getDb();
    const biz = (await db
      .prepare(
        `SELECT b.id, b.slug, b.name, b.category, b.currency, b.tax_rate, b.service_charge_rate,
                b.supports_delivery, b.delivery_fee, b.timezone, b.menu_mode,
                bp.logo_url, bp.cover_url, bp.gallery_json, bp.description, bp.phone, bp.email,
                bp.website, bp.operating_hours, bp.services_json, bp.rating_avg, bp.review_count,
                bp.brand_primary_color, bp.brand_accent_color, bp.custom_domain,
                bp.social_links_json, bp.show_powered_by_footer, bp.ordering_preferences_json,
                bp.guest_registration_config_json
         FROM businesses b
         LEFT JOIN business_profiles bp ON bp.business_id = b.id
         WHERE b.slug = ? AND b.status = 'active'`
      )
      .get(slug)) as Record<string, unknown> | undefined;

    if (!biz) {
      return NextResponse.json({ error: 'Business not found' }, { status: 404 });
    }

    const businessId = String(biz.id);
    const {
      branches,
      requestedBranchUnavailable,
      requestedBranchStatus,
      requestedBranchClosedReason,
      activeBranchId,
      isBranchUnavailable,
      departments,
      roomsRaw,
      conflictedRoomRows,
      productCategoriesRaw,
      evaluatedMenu,
      tables,
      reviews,
    } = await withTenantTransaction(businessId, async (tx) => {
      const branchRows = (await tx
        .prepare(
          `SELECT id, name, code, address, city, state, country, phone, email, description, operating_hours,
                  status, settings_json, is_primary
           FROM branches
           WHERE business_id = ? AND is_active = 1 AND COALESCE(status, 'active') = 'active'
           ORDER BY is_primary DESC, name ASC`
        )
        .all(businessId)) as Array<Record<string, unknown>>;

      const branchUnavailableReq = branchFilter
        ? !branchRows.some((b) => String(b.id) === branchFilter)
        : false;
      let reqStatus: string | null = null;
      let reqClosedReason: string | null = null;
      if (branchFilter && branchUnavailableReq) {
        const closedRow = (await tx
          .prepare(`SELECT status, closed_reason FROM branches WHERE id = ? AND business_id = ?`)
          .get(branchFilter, businessId)) as { status: string; closed_reason: string | null } | undefined;
        reqStatus = closedRow?.status || 'not_found';
        reqClosedReason = closedRow?.closed_reason || null;
      }

      const activeId = branchUnavailableReq
        ? ''
        : branchFilter || String(branchRows.find((b) => b.is_primary === 1)?.id || branchRows[0]?.id || '');

      const unavailable = branchUnavailableReq || branchRows.length === 0 || !activeId;
      const activeIds = branchRows.map((b) => String(b.id));
      const isShared = String(biz.menu_mode || 'shared') === 'shared' && activeIds.length > 1;
      const sharedPlaceholders = activeIds.map(() => '?').join(', ');

      const [depts, rms, conflicts, catRaw, menuEval, tblRows, revRows] = await Promise.all([
        unavailable
          ? Promise.resolve([])
          : tx
              .prepare(`SELECT id, name, type, description FROM departments WHERE business_id = ? AND branch_id = ? AND is_active = 1`)
              .all(businessId, activeId),
        unavailable
          ? Promise.resolve([] as Array<Record<string, unknown>>)
          : (tx
              .prepare(
                `SELECT r.id, r.branch_id, r.room_number, r.room_name, r.floor, r.price_per_night, r.description,
                        r.bed_type, r.max_occupancy, r.facilities_json, r.primary_image_url, r.images_json, r.status,
                        rc.name AS category_name, rc.max_occupancy AS category_max_occupancy,
                        rc.bed_type AS category_bed_type, rc.amenities_json AS category_amenities_json,
                        rc.image_url AS category_image_url
                 FROM rooms r
                 JOIN room_categories rc ON rc.id = r.category_id
                 WHERE r.business_id = ? AND r.branch_id = ? AND r.is_active = 1
                 ORDER BY r.room_number ASC`
              )
              .all(businessId, activeId) as Promise<Array<Record<string, unknown>>>),
        !unavailable && checkIn && checkOut
          ? (tx
              .prepare(
                `SELECT DISTINCT room_id FROM reservations
                 WHERE business_id = ? AND branch_id = ?
                   AND status IN ('pending', 'confirmed', 'checked_in')
                   AND check_in_date < ? AND check_out_date > ?`
              )
              .all(businessId, activeId, checkOut.slice(0, 10), checkIn.slice(0, 10)) as Promise<Array<{ room_id: string }>>)
          : Promise.resolve([] as Array<{ room_id: string }>),
        unavailable
          ? Promise.resolve([])
          : isShared
          ? tx
              .prepare(
                `SELECT pc.id, pc.name, pc.department_id, d.name AS department_name, d.type AS department_type, d.branch_id
                 FROM product_categories pc
                 JOIN departments d ON d.id = pc.department_id
                 WHERE pc.business_id = ? AND d.branch_id IN (${sharedPlaceholders}) AND d.is_active = 1
                 ORDER BY CASE WHEN d.branch_id = ? THEN 0 ELSE 1 END, pc.name ASC`
              )
              .all(businessId, ...activeIds, activeId)
          : tx
              .prepare(
                `SELECT pc.id, pc.name, pc.department_id, d.name AS department_name, d.type AS department_type
                 FROM product_categories pc
                 JOIN departments d ON d.id = pc.department_id
                 WHERE pc.business_id = ? AND d.branch_id = ? AND d.is_active = 1
                 ORDER BY pc.name ASC`
              )
              .all(businessId, activeId),
        unavailable
          ? Promise.resolve({
              localClock: null,
              mealPeriods: [],
              activeOverride: null,
              items: [],
              allEvaluatedItems: [],
            })
          : isShared
          ? evaluateMenuForBusiness(tx, {
              businessId,
              branchIds: activeIds,
              preferredBranchId: activeId,
              includeAllActiveBranches: true,
              includeUnavailable: true,
            })
          : evaluateMenuForBusiness(tx, {
              businessId,
              branchId: activeId,
              includeUnavailable: true,
            }),
        unavailable
          ? Promise.resolve([])
          : tx
              .prepare(`SELECT id, table_number, zone, capacity, status FROM tables WHERE business_id = ? AND branch_id = ?`)
              .all(businessId, activeId),
        tx
          .prepare(
            `SELECT cr.id, cr.rating, cr.comment, cr.created_at, c.full_name AS customer_name
             FROM customer_reviews cr
             JOIN customers c ON c.id = cr.customer_id
             WHERE cr.business_id = ?
             ORDER BY cr.created_at DESC LIMIT 20`
          )
          .all(businessId),
      ]);

      return {
        branches: branchRows,
        requestedBranchUnavailable: branchUnavailableReq,
        requestedBranchStatus: reqStatus,
        requestedBranchClosedReason: reqClosedReason,
        activeBranchId: activeId,
        isBranchUnavailable: unavailable,
        departments: depts,
        roomsRaw: rms,
        conflictedRoomRows: conflicts,
        productCategoriesRaw: catRaw,
        evaluatedMenu: menuEval,
        tables: tblRows,
        reviews: revRows,
      };
    });

    const conflictedRoomIds = new Set(conflictedRoomRows.map((c) => String(c.room_id)));
    const rooms = roomsRaw.map((rm) => {
      const availableForDates =
        checkIn && checkOut
          ? rm.status !== 'maintenance' && !conflictedRoomIds.has(String(rm.id))
          : rm.status === 'available' || rm.status === 'reserved';
      const imgs = safeJsonParse<string[]>(rm.images_json, []);
      const fallbackImg = String(rm.primary_image_url || rm.category_image_url || '').trim();
      const orderedImages = imgs.length > 0 ? imgs : fallbackImg ? [fallbackImg] : [];
      const facs = safeJsonParse<string[]>(rm.facilities_json, []);
      const catFacs = safeJsonParse<string[]>(rm.category_amenities_json, []);
      return {
        id: rm.id,
        branchId: rm.branch_id,
        roomNumber: rm.room_number,
        roomName: String(rm.room_name || ''),
        floor: rm.floor,
        categoryName: rm.category_name,
        maxOccupancy: Number(rm.max_occupancy || rm.category_max_occupancy || 2),
        bedType: String(rm.bed_type || rm.category_bed_type || ''),
        amenities: facs.length ? facs : catFacs,
        facilities: facs.length ? facs : catFacs,
        primaryImageUrl: String(rm.primary_image_url || orderedImages[0] || ''),
        images: orderedImages,
        pricePerNight: rm.price_per_night,
        description: rm.description,
        status: rm.status,
        availableForDates,
      };
    });
    const seenCatKeys = new Set<string>();
    const productCategories = (productCategoriesRaw as Array<Record<string, unknown>>).filter((c) => {
      const k = `${String(c.name || '').trim().toLowerCase()}::${String(c.department_type || '')}`;
      if (seenCatKeys.has(k)) return false;
      seenCatKeys.add(k);
      return true;
    });
    const menuItems = evaluatedMenu.allEvaluatedItems.map(
      ({
        purchase_price: _purchasePrice,
        opening_qty: _openingQty,
        min_stock_level: _minStockLevel,
        supplier_id: _supplierId,
        batch_number: _batchNumber,
        expiry_date: _expiryDate,
        date_received: _dateReceived,
        ...publicItem
      }) => publicItem
    );

    return NextResponse.json(
      {
        business: {
          id: biz.id,
          slug: biz.slug,
          name: biz.name,
          category: biz.category,
          currency: biz.currency,
          taxRate: biz.tax_rate,
          serviceChargeRate: biz.service_charge_rate,
          supportsDelivery: Number(biz.supports_delivery ?? 1) === 1,
          deliveryFee: Number(biz.delivery_fee ?? 0),
          logoUrl: biz.logo_url || '',
          coverUrl: biz.cover_url || '',
          gallery: safeJsonParse<string[]>(biz.gallery_json, []),
          description: biz.description || '',
          phone: biz.phone || '',
          email: biz.email || '',
          website: biz.website || '',
          operatingHours: biz.operating_hours || '',
          services: safeJsonParse<string[]>(biz.services_json, []),
          brandPrimaryColor: String(biz.brand_primary_color || '#0284c7'),
          brandAccentColor: String(biz.brand_accent_color || '#10b981'),
          customDomain: String(biz.custom_domain || ''),
          socialLinks: safeJsonParse<Record<string, string>>(biz.social_links_json, {}),
          showPoweredByFooter: Number(biz.show_powered_by_footer ?? 1) === 1,
          orderingPreferences: safeJsonParse<Record<string, unknown>>(biz.ordering_preferences_json, {}),
          guestRegistrationConfig: normalizeGuestRegistrationConfig(biz.guest_registration_config_json),
          ratingAvg: biz.rating_avg,
          reviewCount: biz.review_count,
        },
        branches,
        activeBranchId: isBranchUnavailable ? null : activeBranchId,
        branchUnavailable: isBranchUnavailable,
        requestedBranchStatus,
        requestedBranchClosedReason,
        departments,
        productCategories,
        rooms,
        menuItems,
        menuScheduleContext: {
          localClock: evaluatedMenu.localClock,
          mealPeriods: evaluatedMenu.mealPeriods,
          activeOverride: evaluatedMenu.activeOverride,
        },
        tables,
        reviews,
      },
      { headers: { 'Cache-Control': 'no-store, max-age=0' } }
    );
  } catch (err) {
    return handleApiError(err);
  }
}
