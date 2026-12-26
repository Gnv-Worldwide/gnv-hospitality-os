import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { buildBusinessQrScanUrl, getPlatformDomainConfig } from '@/lib/domain/qr';
import { handleApiError } from '@/lib/utils/format';

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ token: string }> }
) {
  try {
    const { token } = await context.params;
    const normalizedToken = decodeURIComponent(String(token || '')).trim();
    if (!normalizedToken) {
      return NextResponse.json({ error: 'QR token is required' }, { status: 400 });
    }
    const db = await getDb();

    const platformDomain = await getPlatformDomainConfig(db);

    if (db.dialect === 'postgres') {
      const target = (await db
        .prepare(`SELECT * FROM public.public_resolve_qr_target(?)`)
        .get(normalizedToken)) as Record<string, unknown> | undefined;
      if (!target) {
        return NextResponse.json({ error: 'QR code not recognized or venue inactive' }, { status: 404 });
      }
      const brStatus = String(
        target.branch_status || (Number(target.branch_is_active) === 1 ? 'active' : 'temporarily_closed')
      );
      if (brStatus !== 'active' || Number(target.branch_is_active ?? 1) !== 1) {
        return NextResponse.json(
          {
            error:
              brStatus === 'archived'
                ? 'This branch has been archived and is no longer accepting QR orders.'
                : 'This branch is temporarily closed and not currently accepting QR orders.',
            code: brStatus === 'archived' ? 'BRANCH_ARCHIVED' : 'BRANCH_TEMPORARILY_CLOSED',
            branchStatus: brStatus,
            closedReason: target.branch_closed_reason || '',
          },
          { status: 403 }
        );
      }
      const kind = target.kind === 'room' ? 'room' : 'table';
      return NextResponse.json(
        {
          kind,
          orderType: kind === 'room' ? 'room_service' : 'dine_in',
          targetId: target.target_id,
          label:
            kind === 'room'
              ? `Room ${target.label}`
              : `Table ${target.label} (${target.zone || 'Main Hall'})`,
          branchId: target.branch_id,
          businessId: target.business_id,
          businessSlug: target.business_slug,
          businessName: target.business_name,
          branchName: target.branch_name,
          logoUrl: target.logo_url || '',
          brandPrimaryColor: target.brand_primary_color || '#0284c7',
          qrScanUrl: buildBusinessQrScanUrl({
            qrToken: normalizedToken,
            centralDomain: platformDomain.centralQrDomain,
            customDomain: String(target.custom_domain || ''),
            fallbackOrigin: _req.nextUrl.origin,
          }),
        },
        { headers: { 'Cache-Control': 'no-store, max-age=0' } }
      );
    }

    const table = (await db
      .prepare(
        `SELECT t.id AS target_id, t.table_number AS label, t.zone, t.branch_id, t.business_id,
                b.slug AS business_slug, b.name AS business_name, br.name AS branch_name,
                br.status AS branch_status, br.is_active AS branch_is_active, br.closed_reason AS branch_closed_reason,
                bp.logo_url, bp.brand_primary_color, bp.custom_domain
         FROM tables t
         JOIN businesses b ON b.id = t.business_id
         JOIN branches br ON br.id = t.branch_id
         LEFT JOIN business_profiles bp ON bp.business_id = b.id
         WHERE TRIM(t.qr_token) = ? AND b.status = 'active'`
      )
      .get(normalizedToken)) as Record<string, unknown> | undefined;

    if (table) {
      const brStatus = String(table.branch_status || (Number(table.branch_is_active) === 1 ? 'active' : 'temporarily_closed'));
      if (brStatus !== 'active' || Number(table.branch_is_active ?? 1) !== 1) {
        return NextResponse.json(
          {
            error:
              brStatus === 'archived'
                ? 'This branch has been archived and is no longer accepting QR orders.'
                : 'This branch is temporarily closed and not currently accepting QR orders.',
            code: brStatus === 'archived' ? 'BRANCH_ARCHIVED' : 'BRANCH_TEMPORARILY_CLOSED',
            branchStatus: brStatus,
            closedReason: table.branch_closed_reason || '',
          },
          { status: 403 }
        );
      }
      return NextResponse.json(
        {
          kind: 'table',
          orderType: 'dine_in',
          targetId: table.target_id,
          label: `Table ${table.label} (${table.zone})`,
          branchId: table.branch_id,
          businessId: table.business_id,
          businessSlug: table.business_slug,
          businessName: table.business_name,
          branchName: table.branch_name,
          logoUrl: table.logo_url || '',
          brandPrimaryColor: table.brand_primary_color || '#0284c7',
          qrScanUrl: buildBusinessQrScanUrl({
            qrToken: normalizedToken,
            centralDomain: platformDomain.centralQrDomain,
            customDomain: String(table.custom_domain || ''),
            fallbackOrigin: _req.nextUrl.origin,
          }),
        },
        { headers: { 'Cache-Control': 'no-store, max-age=0' } }
      );
    }

    const room = (await db
      .prepare(
        `SELECT r.id AS target_id, r.room_number AS label, r.branch_id, r.business_id,
                b.slug AS business_slug, b.name AS business_name, br.name AS branch_name,
                br.status AS branch_status, br.is_active AS branch_is_active, br.closed_reason AS branch_closed_reason,
                bp.logo_url, bp.brand_primary_color, bp.custom_domain
         FROM rooms r
         JOIN businesses b ON b.id = r.business_id
         JOIN branches br ON br.id = r.branch_id
         LEFT JOIN business_profiles bp ON bp.business_id = b.id
         WHERE TRIM(r.qr_token) = ? AND r.is_active = 1 AND b.status = 'active'`
      )
      .get(normalizedToken)) as Record<string, unknown> | undefined;

    if (room) {
      const brStatus = String(room.branch_status || (Number(room.branch_is_active) === 1 ? 'active' : 'temporarily_closed'));
      if (brStatus !== 'active' || Number(room.branch_is_active ?? 1) !== 1) {
        return NextResponse.json(
          {
            error:
              brStatus === 'archived'
                ? 'This branch has been archived and is no longer accepting QR orders.'
                : 'This branch is temporarily closed and not currently accepting QR orders.',
            code: brStatus === 'archived' ? 'BRANCH_ARCHIVED' : 'BRANCH_TEMPORARILY_CLOSED',
            branchStatus: brStatus,
            closedReason: room.branch_closed_reason || '',
          },
          { status: 403 }
        );
      }
      return NextResponse.json(
        {
          kind: 'room',
          orderType: 'room_service',
          targetId: room.target_id,
          label: `Room ${room.label}`,
          branchId: room.branch_id,
          businessId: room.business_id,
          businessSlug: room.business_slug,
          businessName: room.business_name,
          branchName: room.branch_name,
          logoUrl: room.logo_url || '',
          brandPrimaryColor: room.brand_primary_color || '#0284c7',
          qrScanUrl: buildBusinessQrScanUrl({
            qrToken: normalizedToken,
            centralDomain: platformDomain.centralQrDomain,
            customDomain: String(room.custom_domain || ''),
            fallbackOrigin: _req.nextUrl.origin,
          }),
        },
        { headers: { 'Cache-Control': 'no-store, max-age=0' } }
      );
    }

    return NextResponse.json({ error: 'QR code not recognized or venue inactive' }, { status: 404 });
  } catch (err) {
    return handleApiError(err);
  }
}
