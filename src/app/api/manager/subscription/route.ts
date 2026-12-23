import { NextRequest, NextResponse } from 'next/server';
import { getDb, nowIso } from '@/lib/db/client';
import { requireManagementSession, requirePermission, requireSession } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { recordAuditLog } from '@/lib/domain/audit';
import { generateLicenceCertificateData, verifyBusinessLicenceServerSide } from '@/lib/saas/licensing';
import { listSubscriptionPlans } from '@/lib/saas/plans';
import {
  createSubscriptionInvoice,
  getBusinessSubscriptionSummary,
  initiateGnvSubscriptionGatewayPayment,
  submitGnvBankTransfer,
  verifyGnvSubscriptionGatewayPayment,
} from '@/lib/saas/subscriptions';
import { handleApiError } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    const db = await getDb();

    const { searchParams } = new URL(req.url);
    const mode = searchParams.get('mode');
    if (mode === 'certificate') {
      const cert = await generateLicenceCertificateData(db, session.businessId);
      return NextResponse.json({ certificate: cert });
    }
    if (mode === 'verify_licence') {
      const check = await verifyBusinessLicenceServerSide(
        db,
        session.businessId,
        searchParams.get('licenceNumber') || undefined
      );
      return NextResponse.json(check);
    }

    const [summary, plans] = await Promise.all([
      getBusinessSubscriptionSummary(db, session.businessId),
      listSubscriptionPlans(db),
    ]);

    return NextResponse.json({ ...summary, plans });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    requirePermission(session, PERMISSIONS.BUSINESS_SETTINGS_MANAGE);

    const body = await req.json();
    const action = String(body.action || '');
    const db = await getDb();

    if (action === 'create_invoice') {
      const billingAction = (body.billingAction || 'renewal') as 'initial' | 'renewal' | 'upgrade' | 'custom';
      const invoice = await createSubscriptionInvoice(db, {
        businessId: session.businessId,
        planCodeOrId: String(body.planCode || body.planId || ''),
        billingAction,
        promoCode: body.promoCode ? String(body.promoCode) : undefined,
        actorUserId: session.userId,
        actorName: session.fullName,
      });
      return NextResponse.json({ ok: true, invoice, summary: await getBusinessSubscriptionSummary(db, session.businessId) }, { status: 201 });
    }

    if (action === 'initiate_gateway') {
      if (body.provider === 'flutterwave') {
        return NextResponse.json(
          { error: 'Flutterwave has been removed. Only Paystack is supported for subscription billing.' },
          { status: 400 }
        );
      }
      const provider = 'paystack' as const;
      const init = await initiateGnvSubscriptionGatewayPayment(db, {
        businessId: session.businessId,
        invoiceId: String(body.invoiceId || ''),
        provider,
        payerEmail: String(body.payerEmail || session.email),
        callbackUrl: body.callbackUrl ? String(body.callbackUrl) : undefined,
      });
      return NextResponse.json({ ok: true, payment: init });
    }

    if (action === 'verify_gateway') {
      const allowSandboxFlags = process.env.NODE_ENV !== 'production';
      const verified = await verifyGnvSubscriptionGatewayPayment(db, {
        businessId: session.businessId,
        paymentRef: String(body.paymentRef || ''),
        confirmSandbox: allowSandboxFlags && body.confirmSandbox === true,
        simulatedSuccess:
          allowSandboxFlags && body.simulatedSuccess !== undefined
            ? Boolean(body.simulatedSuccess)
            : undefined,
        actorUserId: session.userId,
        actorName: session.fullName,
      });
      return NextResponse.json({
        ...verified,
        summary: await getBusinessSubscriptionSummary(db, session.businessId),
      });
    }

    if (action === 'submit_bank_transfer') {
      const senderName = String(body.senderName || '').trim();
      const senderBank = String(body.senderBank || '').trim();
      if (!senderName || !senderBank) {
        return NextResponse.json({ error: 'Sender name and bank name are required.' }, { status: 400 });
      }
      const res = await submitGnvBankTransfer(db, {
        businessId: session.businessId,
        invoiceId: String(body.invoiceId || ''),
        senderName,
        senderBank,
        transferProofUrl: body.transferProofUrl ? String(body.transferProofUrl) : '',
        actorUserId: session.userId,
        actorName: session.fullName,
      });
      return NextResponse.json({
        ok: true,
        transfer: res,
        summary: await getBusinessSubscriptionSummary(db, session.businessId),
      }, { status: 201 });
    }

    if (action === 'toggle_onboarding_step') {
      const stepKey = String(body.stepKey || '');
      const completed = body.completed !== false ? 1 : 0;
      await db
        .prepare(
          `UPDATE business_onboarding_steps
           SET is_completed = ?, completed_at = ?
           WHERE business_id = ? AND step_key = ?`
        )
        .run(completed, completed ? nowIso() : null, session.businessId, stepKey);
      return NextResponse.json({ ok: true, summary: await getBusinessSubscriptionSummary(db, session.businessId) });
    }

    if (action === 'toggle_auto_renew_consent') {
      const consent = body.consent === true ? 1 : 0;
      await db
        .prepare(`UPDATE subscriptions SET auto_renew_consent = ?, updated_at = ? WHERE business_id = ?`)
        .run(consent, nowIso(), session.businessId);
      await recordAuditLog(db, {
        businessId: session.businessId,
        actorUserId: session.userId,
        actorName: session.fullName,
        action: 'subscription_auto_renew_consent_updated',
        entityType: 'subscription',
        entityId: session.businessId,
        newValue: { consent: Boolean(consent) },
      });
      return NextResponse.json({ ok: true, summary: await getBusinessSubscriptionSummary(db, session.businessId) });
    }

    return NextResponse.json({ error: 'Unsupported subscription action' }, { status: 400 });
  } catch (err) {
    return handleApiError(err);
  }
}
