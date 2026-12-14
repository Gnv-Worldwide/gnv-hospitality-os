import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { isRoomAvailableForDates } from '@/lib/domain/reservations';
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
                b.supports_delivery, b.delivery_fee,
                bp.logo_url, bp.cover_url, bp.gallery_json, bp.description, bp.phone, bp.email,
                bp.website, bp.operating_hours, bp.services_json, bp.rating_avg, bp.review_count
         FROM businesses b
         JOIN business_profiles bp ON bp.business_id = b.id
         WHERE b.slug = ? AND b.status = 'active'`
      )
      .get(slug)) as Record<string, unknown> | undefined;

    if (!biz) {
      return NextResponse.json({ error: 'Business not found' }, { status: 404 });
    }

    const businessId = String(biz.id);
    const branches = (await db
      .prepare(`SELECT id, name, code, address, city, state, country, phone, is_primary FROM branches WHERE business_id = ? AND is_active = 1`)
      .all(businessId)) as Array<Record<string, unknown>>;

    const activeBranchId = branchFilter || String(branches.find((b) => b.is_primary === 1)?.id || branches[0]?.id || '');

    const departments = await db
      .prepare(`SELECT id, name, type, description FROM departments WHERE business_id = ? AND branch_id = ? AND is_active = 1`)
      .all(businessId, activeBranchId);

    const roomsRaw = (await db
      .prepare(
        `SELECT r.id, r.branch_id, r.room_number, r.floor, r.price_per_night, r.description, r.images_json, r.status,
                rc.name AS category_name, rc.max_occupancy, rc.amenities_json
         FROM rooms r
         JOIN room_categories rc ON rc.id = r.category_id
         WHERE r.business_id = ? AND r.branch_id = ? AND r.is_active = 1
         ORDER BY r.room_number ASC`
      )
      .all(businessId, activeBranchId)) as Array<Record<string, unknown>>;

    const rooms = await Promise.all(
      roomsRaw.map(async (rm) => {
        const availableForDates =
          checkIn && checkOut
            ? await isRoomAvailableForDates(db, String(rm.id), checkIn, checkOut)
            : rm.status === 'available' || rm.status === 'reserved';
        return {
          id: rm.id,
          branchId: rm.branch_id,
          roomNumber: rm.room_number,
          floor: rm.floor,
          categoryName: rm.category_name,
          maxOccupancy: rm.max_occupancy,
          amenities: safeJsonParse<string[]>(rm.amenities_json, []),
          images: safeJsonParse<string[]>(rm.images_json, []),
          pricePerNight: rm.price_per_night,
          description: rm.description,
          status: rm.status,
          availableForDates,
        };
      })
    );

    const productCategories = await db
      .prepare(
        `SELECT pc.id, pc.name, pc.department_id, d.name AS department_name, d.type AS department_type
         FROM product_categories pc
         JOIN departments d ON d.id = pc.department_id
         WHERE pc.business_id = ? AND d.branch_id = ? AND d.is_active = 1
         ORDER BY pc.name ASC`
      )
      .all(businessId, activeBranchId);

    const menuItems = await db
      .prepare(
        `SELECT p.id, p.department_id, p.category_id, p.name, p.description, p.image_url, p.product_type, p.unit, p.selling_price,
                p.original_price, p.is_popular, p.special_offer_label,
                p.is_fractional, p.bottle_volume_ml, p.serving_size_ml, p.current_qty, p.is_recipe_item,
                d.name AS department_name, d.type AS department_type,
                COALESCE(pc.name, CASE WHEN p.product_type = 'beverage' THEN 'Drinks' WHEN p.product_type = 'service' THEN 'Services' ELSE 'Dishes' END) AS category_name
         FROM products p
         JOIN departments d ON d.id = p.department_id
         LEFT JOIN product_categories pc ON pc.id = p.category_id
         WHERE p.business_id = ? AND p.branch_id = ? AND p.is_active = 1 AND p.is_available = 1
           AND p.product_type != 'ingredient' AND p.selling_price > 0
         ORDER BY p.is_popular DESC, d.type ASC, p.name ASC`
      )
      .all(businessId, activeBranchId);

    const tables = await db
      .prepare(`SELECT id, table_number, zone, capacity, status FROM tables WHERE business_id = ? AND branch_id = ?`)
      .all(businessId, activeBranchId);

    const reviews = await db
      .prepare(
        `SELECT cr.id, cr.rating, cr.comment, cr.created_at, c.full_name AS customer_name
         FROM customer_reviews cr
         JOIN customers c ON c.id = cr.customer_id
         WHERE cr.business_id = ?
         ORDER BY cr.created_at DESC LIMIT 20`
      )
      .all(businessId);

    return NextResponse.json({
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
        ratingAvg: biz.rating_avg,
        reviewCount: biz.review_count,
      },
      branches,
      activeBranchId,
      departments,
      productCategories,
      rooms,
      menuItems,
      tables,
      reviews,
    });
  } catch (err) {
    return handleApiError(err);
  }
}
