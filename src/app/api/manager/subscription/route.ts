import { NextRequest, NextResponse } from 'next/server';
import { getDb, nowIso, withTenantTransaction } from '@/lib/db/client';
import { requireManagementSession, requirePermission, requireSession } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { recordAuditLog } from '@/lib/domain/audit';
import { generateLicenceCertificateData, verifyBusinessLicenceServerSide } from '@/lib/saas/licensing';
import { listSubscriptionPlans } from '@/lib/saas/plans';
import { assertGatewayActiveOrThrow, type GatewayProviderId } from '@/lib/payments/gateway-control';
import {
  createSubscriptionInvoice,
  getBusinessSubscriptionSummary,
  initiateGnvSubscriptionGatewayPayment,
  submitGnvBankTransfer,
  verifyGnvSubscriptionGatewayPayment,
} from '@/lib/saas/subscriptions';
import { handleApiError, parseBoundedJson } from '@/lib/utils/format';

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    const { searchParams } = new URL(req.url);
    const mode = searchParams.get('mode');

    const payload = await withTenantTransaction(session.businessId, async (tx) => {
      if (mode === 'certificate') {
        const cert = await generateLicenceCertificateData(tx, session.businessId);
        return { certificate: cert };
      }
      if (mode === 'verify_licence') {
        return verifyBusinessLicenceServerSide(
          tx,
          session.businessId,
          searchParams.get('licenceNumber') || undefined
        );
      }

      const [summary, plans] = await Promise.all([
        getBusinessSubscriptionSummary(tx, session.businessId),
        listSubscriptionPlans(tx),
      ]);

      return { ...summary, plans };
    });

    return NextResponse.json(payload);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    requirePermission(session, PERMISSIONS.BUSINESS_SETTINGS_MANAGE);

    const body = await parseBoundedJson<Record<string, any>>(req, 16 * 1024);
    const action = String(body.action || '');

    if (action === 'initiate_gateway') {
      const db = await getDb();
      const provider = (body.provider === 'flutterwave' ? 'flutterwave' : 'paystack') as GatewayProviderId;
      await assertGatewayActiveOrThrow(db, provider, {
        channel: 'tenant_subscription_checkout',
        businessId: session.businessId,
        actorUserId: session.userId,
        actorName: session.fullName,
      });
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
      const db = await getDb();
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
      const summary = await withTenantTransaction(session.businessId, (tx) =>
        getBusinessSubscriptionSummary(tx, session.businessId)
      );
      return NextResponse.json({ ...verified, summary });
    }

    if (action === 'submit_bank_transfer') {
      const senderName = String(body.senderName || '').trim();
      const senderBank = String(body.senderBank || '').trim();
      if (!senderName || !senderBank) {
        return NextResponse.json({ error: 'Sender name and bank name are required.' }, { status: 400 });
      }
      const db = await getDb();
      const res = await submitGnvBankTransfer(db, {
        businessId: session.businessId,
        invoiceId: String(body.invoiceId || ''),
        senderName,
        senderBank,
        transferProofUrl: body.transferProofUrl ? String(body.transferProofUrl) : '',
        actorUserId: session.userId,
        actorName: session.fullName,
      });
      const summary = await withTenantTransaction(session.businessId, (tx) =>
        getBusinessSubscriptionSummary(tx, session.businessId)
      );
      return NextResponse.json({ ok: true, transfer: res, summary }, { status: 201 });
    }

    const outcome = await withTenantTransaction(session.businessId, async (tx) => {
      if (action === 'create_invoice') {
        const billingAction = (body.billingAction || 'renewal') as 'initial' | 'renewal' | 'upgrade' | 'custom';
        const invoice = await createSubscriptionInvoice(tx, {
          businessId: session.businessId,
          planCodeOrId: String(body.planCode || body.planId || ''),
          billingAction,
          promoCode: body.promoCode ? String(body.promoCode) : undefined,
          actorUserId: session.userId,
          actorName: session.fullName,
        });
        return {
          status: 201 as const,
          body: { ok: true, invoice, summary: await getBusinessSubscriptionSummary(tx, session.businessId) },
        };
      }

      if (action === 'toggle_onboarding_step') {
        const stepKey = String(body.stepKey || '');
        const completed = body.completed !== false ? 1 : 0;
        await tx
          .prepare(
            `UPDATE business_onboarding_steps
             SET is_completed = ?, completed_at = ?
             WHERE business_id = ? AND step_key = ?`
          )
          .run(completed, completed ? nowIso() : null, session.businessId, stepKey);
        return {
          status: 200 as const,
          body: { ok: true, summary: await getBusinessSubscriptionSummary(tx, session.businessId) },
        };
      }

      if (action === 'toggle_auto_renew_consent') {
        const consent = body.consent === true ? 1 : 0;
        await tx
          .prepare(`UPDATE subscriptions SET auto_renew_consent = ?, updated_at = ? WHERE business_id = ?`)
          .run(consent, nowIso(), session.businessId);
        await recordAuditLog(tx, {
          businessId: session.businessId,
          actorUserId: session.userId,
          actorName: session.fullName,
          action: 'subscription_auto_renew_consent_updated',
          entityType: 'subscription',
          entityId: session.businessId,
          newValue: { consent: Boolean(consent) },
        });
        return {
          status: 200 as const,
          body: { ok: true, summary: await getBusinessSubscriptionSummary(tx, session.businessId) },
        };
      }

      return { status: 400 as const, body: { error: 'Unsupported subscription action' } };
    });

    return NextResponse.json(outcome.body, { status: outcome.status });
  } catch (err) {
    return handleApiError(err);
  }
}
