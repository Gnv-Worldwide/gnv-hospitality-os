import { NextRequest, NextResponse } from 'next/server';
import { queryPublicBusinesses } from '@/lib/domain/public-directory';
import { handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const businesses = await queryPublicBusinesses({
      q: searchParams.get('q') || '',
      category: searchParams.get('category') || '',
      location: searchParams.get('location') || '',
      service: searchParams.get('service') || '',
      lat: searchParams.get('lat') ? Number(searchParams.get('lat')) : null,
      lng: searchParams.get('lng') ? Number(searchParams.get('lng')) : null,
    });

    return NextResponse.json(
      { businesses },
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
