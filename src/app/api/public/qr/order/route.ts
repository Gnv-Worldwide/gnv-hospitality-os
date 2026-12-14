import { NextRequest, NextResponse } from 'next/server';
import { getDb, withTransaction } from '@/lib/db/client';
import { getCurrentSession } from '@/lib/auth/session';
import { createAndRouteOrder } from '@/lib/domain/orders';
import { initializePaymentWithProvider } from '@/lib/payments/providers';
import { generateRef, handleApiError } from '@/lib/utils/format';

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const qrToken = String(body.qrToken || '').trim();
    if (!qrToken) {
      return NextResponse.json({ error: 'QR token is required' }, { status: 400 });
    }

    const db = await getDb();
    let targetType: 'table' | 'room' | null = null;
    let targetRow: { id: string; business_id: string; branch_id: string; label: string } | undefined;

    const tbl = (await db
      .prepare(`SELECT id, business_id, branch_id, table_number AS label FROM tables WHERE qr_token = ?`)
      .get(qrToken)) as { id: string; business_id: string; branch_id: string; label: string } | undefined;

    if (tbl) {
      targetType = 'table';
      targetRow = tbl;
    } else {
      const rm = (await db
        .prepare(`SELECT id, business_id, branch_id, room_number AS label FROM rooms WHERE qr_token = ? AND is_active = 1`)
        .get(qrToken)) as { id: string; business_id: string; branch_id: string; label: string } | undefined;
      if (rm) {
        targetType = 'room';
        targetRow = rm;
      }
    }

    if (!targetRow || !targetType) {
      return NextResponse.json({ error: 'Invalid or expired QR code' }, { status: 404 });
    }

    const session = await getCurrentSession(req);
    const guestName = String(body.guestName || session?.fullName || `${targetType === 'table' ? 'Table' : 'Room'} ${targetRow.label} Guest`).trim();
    const paymentMethod = (body.paymentMethod || 'cash') as
      | 'cash'
      | 'pos_card'
      | 'bank_transfer'
      | 'paystack'
      | 'flutterwave'
      | 'online';
    const payNow = body.payNow === true && paymentMethod !== 'cash';

    const biz = (await db.prepare(`SELECT currency FROM businesses WHERE id = ?`).get(targetRow.business_id)) as {
      currency: string;
    };

    const result = await withTransaction(async (tx) => {
      const created = await createAndRouteOrder(tx, {
        businessId: targetRow!.business_id,
        branchId: targetRow!.branch_id,
        customerId: session?.customerId ?? null,
        customerUserId: session?.userId ?? null,
        customerName: guestName,
        orderType: targetType === 'room' ? 'room_service' : 'dine_in',
        tableId: targetType === 'table' ? targetRow!.id : null,
        roomId: targetType === 'room' ? targetRow!.id : null,
        tableOrRoomLabel:
          targetType === 'table' ? `Table ${targetRow!.label} (QR)` : `Room ${targetRow!.label} (QR)`,
        specialInstructions: String(body.specialInstructions || ''),
        items: body.items || [],
        createdByUserId: session?.userId ?? null,
        createdByName: guestName,
        clientTxId: body.clientTxId || null,
      });

      if (payNow && created.totalAmount > 0 && created.departmentOrders[0]) {
        const firstDept = created.departmentOrders[0];
        const shiftRow = (await tx
          .prepare(`SELECT shift_id FROM department_orders WHERE id = ?`)
          .get(firstDept.id)) as { shift_id: string };

        await tx
          .prepare(`UPDATE orders SET amount_paid = ?, payment_status = 'paid' WHERE id = ?`)
          .run(created.totalAmount, created.orderId);
        await tx
          .prepare(
            `INSERT INTO payments
             (id, payment_ref, business_id, branch_id, department_id, shift_id, order_id, payment_method, payment_type, amount, status, recorded_by_user_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'payment', ?, 'completed', ?)`
          )
          .run(
            `pay_${crypto.randomUUID()}`,
            generateRef('PAY'),
            targetRow!.business_id,
            targetRow!.branch_id,
            firstDept.departmentId,
            shiftRow.shift_id,
            created.orderId,
            paymentMethod,
            created.totalAmount,
            session?.userId ?? null
          );
        created.amountPaid = created.totalAmount;
      }

      return created;
    });

    const paymentGateway = await initializePaymentWithProvider(db, {
      businessId: targetRow.business_id,
      provider: paymentMethod === 'online' ? 'paystack' : (paymentMethod as 'paystack' | 'flutterwave' | 'cash' | 'pos_card' | 'bank_transfer'),
      amount: result.totalAmount,
      currency: biz?.currency || 'NGN',
      customerEmail: session?.email || 'qr-guest@hospitality.local',
      reference: generateRef('GW'),
    });

    return NextResponse.json({ ...result, paymentGateway }, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
