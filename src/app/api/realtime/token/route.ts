import { NextRequest, NextResponse } from 'next/server';
import { assertDepartmentAccessOrAlert, requireSession } from '@/lib/auth/session';
import { isManagementRole } from '@/lib/auth/permissions';
import {
  getRealtimeTopicForBusiness,
  getRealtimeTopicForCustomer,
  getRealtimeTopicForDepartment,
  getRealtimeTopicForRider,
} from '@/lib/events/bus';
import { handleApiError } from '@/lib/utils/format';

/**
 * Issues strictly scoped, HMAC-signed opaque Realtime Broadcast topic names
 * for the authenticated user's authorized business, department, or customer scope.
 * Never returns SUPABASE_SERVICE_ROLE_KEY or AUTH_SECRET.
 */
export async function GET(req: NextRequest) {
  try {
    const session = await requireSession(req);
    const sbUrl = (process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim().replace(/\/$/, '');
    const anonKey = (process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '').trim();

    if (!sbUrl || !anonKey || sbUrl.includes('[YOUR-')) {
      return NextResponse.json(
        { enabled: false, topics: [] },
        { headers: { 'Cache-Control': 'no-store, private' } }
      );
    }

    const wsUrl = sbUrl.replace(/^http/i, (m) => (m.toLowerCase() === 'https' ? 'wss' : 'ws')) + '/realtime/v1/websocket';
    const topics: string[] = [];

    if (session.portalType === 'customer' && session.customerId) {
      topics.push(getRealtimeTopicForCustomer(session.customerId));
    } else if (session.riderId) {
      topics.push(getRealtimeTopicForRider(session.riderId));
    } else if (session.businessId) {
      const requestedDept = new URL(req.url).searchParams.get('departmentId') || session.departmentId || '';
      if (isManagementRole(session.role || '') || session.role === 'accountant') {
        topics.push(getRealtimeTopicForBusiness(session.businessId));
      }
      if (requestedDept) {
        await assertDepartmentAccessOrAlert(session, requestedDept, 'realtime channel subscription');
        topics.push(getRealtimeTopicForDepartment(session.businessId, requestedDept));
      }
    }

    return NextResponse.json(
      {
        enabled: topics.length > 0,
        wsUrl,
        anonKey,
        topics: Array.from(new Set(topics)),
      },
      { headers: { 'Cache-Control': 'no-store, private' } }
    );
  } catch (err) {
    return handleApiError(err);
  }
}
