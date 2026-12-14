import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { handleApiError, safeJsonParse } from '@/lib/utils/format';

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const q = (searchParams.get('q') || '').trim().toLowerCase();
    const category = (searchParams.get('category') || '').trim();
    const location = (searchParams.get('location') || '').trim().toLowerCase();
    const service = (searchParams.get('service') || '').trim().toLowerCase();
    const userLat = searchParams.get('lat') ? Number(searchParams.get('lat')) : null;
    const userLng = searchParams.get('lng') ? Number(searchParams.get('lng')) : null;

    const db = await getDb();
    const rows = (await db
      .prepare(
        `SELECT b.id, b.slug, b.name, b.category, b.currency, b.tax_rate, b.service_charge_rate,
                b.supports_delivery, b.delivery_fee,
                bp.logo_url, bp.cover_url, bp.description, bp.phone, bp.email, bp.website,
                bp.operating_hours, bp.services_json, bp.rating_avg, bp.review_count,
                br.id AS primary_branch_id, br.address, br.city, br.state, br.country, br.latitude, br.longitude,
                (SELECT MIN(r.price_per_night) FROM rooms r WHERE r.business_id = b.id AND r.is_active = 1) AS min_room_price,
                (SELECT MIN(p.selling_price) FROM products p WHERE p.business_id = b.id AND p.is_active = 1 AND p.is_available = 1 AND p.selling_price > 0) AS min_menu_price,
                (SELECT COUNT(*) FROM rooms r WHERE r.business_id = b.id AND r.is_active = 1 AND r.status = 'available') AS available_rooms_count
         FROM businesses b
         JOIN business_profiles bp ON bp.business_id = b.id
         LEFT JOIN branches br ON br.business_id = b.id AND br.is_primary = 1
         WHERE b.status = 'active'
         ORDER BY bp.rating_avg DESC, b.created_at DESC`
      )
      .all()) as Array<Record<string, unknown>>;

    const filtered = rows
      .map((row) => {
        const services = safeJsonParse<string[]>(row.services_json, []);
        const distanceKm =
          userLat !== null && userLng !== null && row.latitude != null && row.longitude != null
            ? Number(haversineKm(userLat, userLng, Number(row.latitude), Number(row.longitude)).toFixed(1))
            : null;
        return {
          id: row.id,
          slug: row.slug,
          name: row.name,
          category: row.category,
          currency: row.currency,
          logoUrl: row.logo_url || '',
          coverUrl: row.cover_url || '',
          description: row.description || '',
          phone: row.phone || '',
          email: row.email || '',
          website: row.website || '',
          operatingHours: row.operating_hours || '',
          services,
          ratingAvg: Number(row.rating_avg || 0),
          reviewCount: Number(row.review_count || 0),
          primaryBranchId: row.primary_branch_id,
          address: row.address || '',
          city: row.city || '',
          state: row.state || '',
          country: row.country || '',
          distanceKm,
          minRoomPrice: row.min_room_price ?? null,
          minMenuPrice: row.min_menu_price ?? null,
          availableRoomsCount: Number(row.available_rooms_count || 0),
          supportsDelivery: Number(row.supports_delivery ?? 1) === 1,
          deliveryFee: Number(row.delivery_fee ?? 0),
        };
      })
      .filter((b) => {
        if (category && category !== 'All' && String(b.category).toLowerCase() !== category.toLowerCase()) {
          return false;
        }
        if (q) {
          const hay = `${b.name} ${b.category} ${b.description} ${b.city} ${b.state} ${b.services.join(' ')}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        if (location) {
          const locHay = `${b.address} ${b.city} ${b.state} ${b.country}`.toLowerCase();
          if (!locHay.includes(location)) return false;
        }
        if (service) {
          if (!b.services.some((s) => s.toLowerCase().includes(service))) return false;
        }
        return true;
      });

    if (userLat !== null && userLng !== null) {
      filtered.sort((a, b) => (a.distanceKm ?? 99999) - (b.distanceKm ?? 99999));
    }

    return NextResponse.json({ businesses: filtered });
  } catch (err) {
    return handleApiError(err);
  }
}
