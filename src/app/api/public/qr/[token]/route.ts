import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db/client';
import { handleApiError } from '@/lib/utils/format';

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ token: string }> }
) {
  try {
    const { token } = await context.params;
    const db = await getDb();

    const table = (await db
      .prepare(
        `SELECT t.id AS target_id, t.table_number AS label, t.zone, t.branch_id, t.business_id,
                b.slug AS business_slug, b.name AS business_name, br.name AS branch_name
         FROM tables t
         JOIN businesses b ON b.id = t.business_id
         JOIN branches br ON br.id = t.branch_id
         WHERE t.qr_token = ? AND b.status = 'active'`
      )
      .get(token)) as Record<string, unknown> | undefined;

    if (table) {
      return NextResponse.json({
        kind: 'table',
        orderType: 'dine_in',
        targetId: table.target_id,
        label: `Table ${table.label} (${table.zone})`,
        branchId: table.branch_id,
        businessId: table.business_id,
        businessSlug: table.business_slug,
        businessName: table.business_name,
        branchName: table.branch_name,
      });
    }

    const room = (await db
      .prepare(
        `SELECT r.id AS target_id, r.room_number AS label, r.branch_id, r.business_id,
                b.slug AS business_slug, b.name AS business_name, br.name AS branch_name
         FROM rooms r
         JOIN businesses b ON b.id = r.business_id
         JOIN branches br ON br.id = r.branch_id
         WHERE r.qr_token = ? AND r.is_active = 1 AND b.status = 'active'`
      )
      .get(token)) as Record<string, unknown> | undefined;

    if (room) {
      return NextResponse.json({
        kind: 'room',
        orderType: 'room_service',
        targetId: room.target_id,
        label: `Room ${room.label}`,
        branchId: room.branch_id,
        businessId: room.business_id,
        businessSlug: room.business_slug,
        businessName: room.business_name,
        branchName: room.branch_name,
      });
    }

    return NextResponse.json({ error: 'QR code not recognized or venue inactive' }, { status: 404 });
  } catch (err) {
    return handleApiError(err);
  }
}
