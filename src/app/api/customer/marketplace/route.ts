import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { normalizeGuestRegistrationConfig } from '@/lib/domain/guest-registration';
import { handleApiError, safeJsonParse } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const q = (searchParams.get('q') || '').trim().toLowerCase();
    const category = (searchParams.get('category') || '').trim();
    const db = await getDb();

    const [businessesRaw, roomsRaw, itemsRaw] = await Promise.all([
      db
        .prepare(
          `SELECT b.id, b.slug, b.name, b.category, b.currency, b.tax_rate, b.service_charge_rate,
                  b.supports_delivery, b.delivery_fee,
                  bp.logo_url, bp.cover_url, bp.description, bp.phone, bp.email,
                  bp.operating_hours, bp.services_json, bp.rating_avg, bp.review_count,
                  bp.guest_registration_config_json,
                  br.id AS primary_branch_id, br.name AS branch_name, br.address, br.city, br.state, br.country,
                  (SELECT MIN(r.price_per_night) FROM rooms r WHERE r.business_id = b.id AND r.is_active = 1) AS min_room_price,
                  (SELECT MIN(p.selling_price) FROM products p WHERE p.business_id = b.id AND p.is_active = 1 AND p.is_available = 1 AND p.selling_price > 0) AS min_menu_price,
                  (SELECT COUNT(*) FROM rooms r WHERE r.business_id = b.id AND r.is_active = 1 AND r.status = 'available') AS available_rooms_count
           FROM businesses b
           JOIN business_profiles bp ON bp.business_id = b.id
           LEFT JOIN branches br ON br.business_id = b.id AND br.is_primary = 1
           WHERE b.status = 'active'
             AND COALESCE(b.is_marketplace_published, 1) = 1
             AND COALESCE(b.verification_status, 'verified') = 'verified'
           ORDER BY bp.rating_avg DESC, b.created_at DESC`
        )
        .all() as Promise<Array<Record<string, unknown>>>,
      db
        .prepare(
          `SELECT r.id, r.business_id, r.branch_id, r.room_number, r.room_name, r.floor, r.price_per_night, r.description,
                  r.bed_type, r.max_occupancy, r.facilities_json, r.primary_image_url, r.images_json, r.status,
                  rc.name AS category_name, rc.max_occupancy AS category_max_occupancy,
                  rc.bed_type AS category_bed_type, rc.amenities_json AS category_amenities_json,
                  rc.image_url AS category_image_url,
                  b.name AS business_name, b.slug AS business_slug, b.currency, b.tax_rate, b.service_charge_rate,
                  br.name AS branch_name, br.city, br.state
           FROM rooms r
           JOIN room_categories rc ON rc.id = r.category_id
           JOIN businesses b ON b.id = r.business_id
             AND b.status = 'active'
             AND COALESCE(b.is_marketplace_published, 1) = 1
             AND COALESCE(b.verification_status, 'verified') = 'verified'
           JOIN branches br ON br.id = r.branch_id AND br.is_active = 1 AND br.status = 'active'
           WHERE r.is_active = 1 AND r.status IN ('available', 'reserved')
           ORDER BY r.price_per_night ASC
           LIMIT 24`
        )
        .all() as Promise<Array<Record<string, unknown>>>,
      db
        .prepare(
          `SELECT p.id, p.business_id, p.branch_id, p.department_id, p.category_id, p.name, p.description, p.image_url,
                  p.product_type, p.unit, p.selling_price, p.original_price, p.is_popular, p.special_offer_label,
                  p.is_fractional, p.bottle_volume_ml, p.serving_size_ml, p.current_qty, p.is_recipe_item,
                  d.name AS department_name, d.type AS department_type,
                  COALESCE(pc.name, CASE WHEN p.product_type = 'beverage' THEN 'Drinks' WHEN p.product_type = 'service' THEN 'Services' ELSE 'Dishes' END) AS category_name,
                  b.name AS business_name, b.slug AS business_slug, b.currency, b.tax_rate, b.service_charge_rate,
                  b.supports_delivery, b.delivery_fee,
                  br.name AS branch_name, br.city, br.state
           FROM products p
           JOIN departments d ON d.id = p.department_id
           JOIN businesses b ON b.id = p.business_id
             AND b.status = 'active'
             AND COALESCE(b.is_marketplace_published, 1) = 1
             AND COALESCE(b.verification_status, 'verified') = 'verified'
           JOIN branches br ON br.id = p.branch_id AND br.is_active = 1 AND br.status = 'active'
           LEFT JOIN product_categories pc ON pc.id = p.category_id
           WHERE p.is_active = 1 AND p.is_available = 1 AND p.product_type != 'ingredient' AND p.selling_price > 0
           ORDER BY p.is_popular DESC, (CASE WHEN p.special_offer_label != '' THEN 0 ELSE 1 END), p.created_at DESC
           LIMIT 120`
        )
        .all() as Promise<Array<Record<string, unknown>>>,
    ]);

    const businesses = businessesRaw.map((row) => ({
      id: String(row.id),
      slug: String(row.slug),
      name: String(row.name),
      category: String(row.category),
      currency: String(row.currency || 'NGN'),
      taxRate: Number(row.tax_rate || 0),
      serviceChargeRate: Number(row.service_charge_rate || 0),
      supportsDelivery: Number(row.supports_delivery ?? 1) === 1,
      deliveryFee: Number(row.delivery_fee ?? 0),
      logoUrl: String(row.logo_url || ''),
      coverUrl: String(row.cover_url || ''),
      description: String(row.description || ''),
      phone: String(row.phone || ''),
      email: String(row.email || ''),
      operatingHours: String(row.operating_hours || ''),
      services: safeJsonParse<string[]>(row.services_json, []),
      ratingAvg: Number(row.rating_avg || 0),
      reviewCount: Number(row.review_count || 0),
      primaryBranchId: String(row.primary_branch_id || ''),
      branchName: String(row.branch_name || 'Main Branch'),
      address: String(row.address || ''),
      city: String(row.city || ''),
      state: String(row.state || ''),
      country: String(row.country || ''),
      minRoomPrice: row.min_room_price != null ? Number(row.min_room_price) : null,
      minMenuPrice: row.min_menu_price != null ? Number(row.min_menu_price) : null,
      availableRoomsCount: Number(row.available_rooms_count || 0),
      guestRegistrationConfig: normalizeGuestRegistrationConfig(row.guest_registration_config_json),
    }));

    const featuredHotels = businesses.filter((b) => ['Hotels', 'Resorts', 'Guest houses'].includes(b.category));
    const featuredRestaurants = businesses.filter((b) => b.category === 'Restaurants' || b.services.some((s) => /dining/i.test(s)));
    const featuredBarsLounges = businesses.filter(
      (b) => ['Bars', 'Clubs', 'Lounges'].includes(b.category) || b.services.some((s) => /bar|cocktail|lounge/i.test(s))
    );

    const availableRooms = roomsRaw.map((rm) => {
      const imgs = safeJsonParse<string[]>(rm.images_json, []);
      const fallbackImg = String(rm.primary_image_url || rm.category_image_url || '').trim();
      const orderedImages = imgs.length > 0 ? imgs : fallbackImg ? [fallbackImg] : [];
      const facs = safeJsonParse<string[]>(rm.facilities_json, []);
      const catFacs = safeJsonParse<string[]>(rm.category_amenities_json, []);
      return {
        id: String(rm.id),
        businessId: String(rm.business_id),
        businessName: String(rm.business_name),
        businessSlug: String(rm.business_slug),
        branchId: String(rm.branch_id),
        branchName: String(rm.branch_name),
        city: String(rm.city || ''),
        state: String(rm.state || ''),
        roomNumber: String(rm.room_number),
        roomName: String(rm.room_name || ''),
        categoryName: String(rm.category_name),
        maxOccupancy: Number(rm.max_occupancy || rm.category_max_occupancy || 2),
        bedType: String(rm.bed_type || rm.category_bed_type || ''),
        amenities: facs.length ? facs : catFacs,
        facilities: facs.length ? facs : catFacs,
        primaryImageUrl: String(rm.primary_image_url || orderedImages[0] || ''),
        images: orderedImages,
        pricePerNight: Number(rm.price_per_night || 0),
        currency: String(rm.currency || 'NGN'),
        taxRate: Number(rm.tax_rate || 0),
        serviceChargeRate: Number(rm.service_charge_rate || 0),
        description: String(rm.description || ''),
        status: String(rm.status),
      };
    });

    const filteredItems = itemsRaw.filter((it) => {
      if (category && category !== 'All' && String(it.category_name).toLowerCase() !== category.toLowerCase()) {
        return false;
      }
      if (q) {
        const hay = `${it.name} ${it.description} ${it.category_name} ${it.business_name} ${it.city}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const allFoods = filteredItems.filter((it) => it.product_type === 'prepared_food' || it.product_type === 'retail');
    const allDrinks = filteredItems.filter((it) => it.product_type === 'beverage');

    const popularFood = allFoods.slice(0, 8);
    const popularDrinks = allDrinks.slice(0, 8);
    const specialOffers = itemsRaw
      .filter((it) => Boolean(it.special_offer_label) || Number(it.original_price || 0) > Number(it.selling_price || 0))
      .slice(0, 8);

    const foodCategories = Array.from(new Set(itemsRaw.filter((i) => i.product_type === 'prepared_food').map((i) => String(i.category_name))));
    const drinkCategories = Array.from(new Set(itemsRaw.filter((i) => i.product_type === 'beverage').map((i) => String(i.category_name))));

    return NextResponse.json(
      {
        businesses,
        featuredHotels,
        featuredRestaurants,
        featuredBarsLounges,
        availableRooms,
        popularFood,
        popularDrinks,
        specialOffers,
        allFoods,
        allDrinks,
        foodCategories,
        drinkCategories,
      },
      {
        headers: {
          'Cache-Control': 'public, s-maxage=5, stale-while-revalidate=15',
        },
      }
    );
  } catch (err) {
    return handleApiError(err);
  }
}
