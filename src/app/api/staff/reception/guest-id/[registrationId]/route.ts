import { NextRequest, NextResponse } from 'next/server';
import { getDb, nowIso, withTenantTransaction } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  assertSameBusinessOrAlert,
  getAuthorizedBranchIds,
  requirePermission,
  requireSession,
  requireTenantStaffSession,
} from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { encryptSecret, verifySignedResourceSignature } from '@/lib/auth/crypto';
import {
  deletePrivateGuestIdDocument,
  getBusinessGuestRegistrationConfig,
  getGuestRegistrationForAuthorizedStaff,
  maskIdNumber,
  readPrivateGuestIdDocument,
  saveGuestIdDocumentToPrivateStorage,
} from '@/lib/domain/guest-registration';
import {
  evaluateDocumentExpiry,
  validateNinFormat,
} from '@/lib/domain/guest-registration-types';
import { validateAndNormalizePhone } from '@/lib/domain/customers';
import { recordAuditLog } from '@/lib/domain/audit';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { handleApiError, MAX_GUEST_ID_JSON_REQUEST_BYTES, parseBoundedJson } from '@/lib/utils/format';

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ registrationId: string }> }
) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    requirePermission(session, PERMISSIONS.GUEST_ID_VIEW);

    const { registrationId } = await context.params;
    const { searchParams } = new URL(req.url);
    const downloadDoc = searchParams.get('download') === '1';
    const expParam = searchParams.get('exp');
    const sigParam = searchParams.get('sig');

    const row = (await withTenantTransaction(session.businessId, async (tx) => {
      const found = (await tx
        .prepare(
          `SELECT gr.id, gr.business_id, r.branch_id, gr.id_document_storage_path, gr.id_document_storage_provider, gr.id_document_mime, gr.id_document_deleted_at
           FROM guest_registrations gr
           LEFT JOIN reservations r ON r.id = gr.reservation_id
           WHERE gr.id = ? OR gr.reservation_id = ?
           LIMIT 1`
        )
        .get(registrationId, registrationId)) as
        | {
            id: string;
            business_id: string;
            branch_id?: string | null;
            id_document_storage_path: string;
            id_document_storage_provider: string;
            id_document_mime: string;
            id_document_deleted_at: string | null;
          }
        | undefined;
      if (!found) return undefined;
      await assertSameBusinessOrAlert(session, found.business_id, 'view guest identification');
      if (found.branch_id) {
        await assertBranchAccessOrAlert(session, String(found.branch_id), 'view guest identification', { tx });
      }
      await assertSubscriptionAccess(tx, session.businessId);
      return found;
    }));

    if (!row) {
      return NextResponse.json({ error: 'Guest registration not found' }, { status: 404 });
    }
    if (!row.branch_id && getAuthorizedBranchIds(session, { allowCentralAccounting: true }) !== 'ALL') {
      return NextResponse.json(
        { error: 'Unassigned guest identification records require company-wide executive authority.' },
        { status: 403 }
      );
    }

    if (downloadDoc) {
      // If a short-lived signed URL token was attached, strictly validate its HMAC signature & expiry.
      if (expParam !== null || sigParam !== null) {
        const expSec = Number(expParam || '0');
        const sigValid = verifySignedResourceSignature({
          resourceId: row.id,
          businessId: session.businessId,
          userId: session.userId,
          expiresAtUnixSec: expSec,
          signature: String(sigParam || ''),
        });
        if (!sigValid) {
          return NextResponse.json(
            { error: 'Document download URL is invalid or has expired. Request a new signed link.' },
            { status: 403 }
          );
        }
      }

      if (!row.id_document_storage_path || row.id_document_deleted_at) {
        return NextResponse.json({ error: 'No active ID document image on file' }, { status: 404 });
      }
      const bytes = await readPrivateGuestIdDocument(
        row.id_document_storage_path,
        row.id_document_storage_provider || 'local_encrypted'
      );
      if (!bytes) {
        return NextResponse.json({ error: 'Document file missing from storage' }, { status: 404 });
      }

      await withTenantTransaction(session.businessId, async (tx) => {
        await recordAuditLog(tx, {
          businessId: session.businessId,
          actorUserId: session.userId,
          actorName: session.fullName,
          action: 'guest_id_document_viewed',
          entityType: 'guest_registration',
          entityId: row.id,
        });
      });

      return new NextResponse(new Uint8Array(bytes), {
        status: 200,
        headers: {
          'Content-Type': row.id_document_mime || 'application/octet-stream',
          'Content-Disposition': `inline; filename="guest-id-${row.id}"`,
          'Cache-Control': 'no-store, private',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; sandbox",
        },
      });
    }

    const registration = await withTenantTransaction(session.businessId, (tx) =>
      getGuestRegistrationForAuthorizedStaff(tx, {
        businessId: session.businessId,
        registrationOrReservationId: row.id,
        actorUserId: session.userId,
        actorName: session.fullName,
        revealIdNumber: true,
        includeSignedDocumentUrl: true,
      })
    );

    return NextResponse.json({ registration });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ registrationId: string }> }
) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    requirePermission(session, PERMISSIONS.CUSTOMERS_MANAGE);

    const { registrationId } = await context.params;
    const body = await parseBoundedJson<Record<string, unknown>>(req, MAX_GUEST_ID_JSON_REQUEST_BYTES);

    const existing = (await withTenantTransaction(session.businessId, async (tx) => {
      const found = (await tx
        .prepare(
          `SELECT gr.*, r.check_in_date, r.branch_id
           FROM guest_registrations gr
           LEFT JOIN reservations r ON r.id = gr.reservation_id
           WHERE gr.id = ? OR gr.reservation_id = ?
           LIMIT 1`
        )
        .get(registrationId, registrationId)) as Record<string, unknown> | undefined;
      if (!found) return undefined;
      await assertSameBusinessOrAlert(session, String(found.business_id), 'update guest registration');
      if (found.branch_id) {
        await assertBranchAccessOrAlert(session, String(found.branch_id), 'update guest registration', { tx });
      }
      await assertSubscriptionAccess(tx, session.businessId);
      return found;
    }));

    if (!existing) {
      return NextResponse.json({ error: 'Guest registration not found' }, { status: 404 });
    }
    if (!existing.branch_id && getAuthorizedBranchIds(session, { allowCentralAccounting: true }) !== 'ALL') {
      return NextResponse.json(
        { error: 'Unassigned guest identification records require company-wide executive authority.' },
        { status: 403 }
      );
    }

    const updatesId =
      body.idType !== undefined ||
      body.idNumber !== undefined ||
      body.idIssuingCountry !== undefined ||
      body.idExpiryDate !== undefined ||
      body.idDocumentDataUrl !== undefined;

    if (updatesId) {
      requirePermission(session, PERMISSIONS.GUEST_ID_MANAGE);
    }

    let phoneVal: string | null = null;
    if (body.phone !== undefined) {
      const phoneCheck = validateAndNormalizePhone(String(body.phone));
      if (!phoneCheck.valid) {
        return NextResponse.json({ error: phoneCheck.error }, { status: 400 });
      }
      phoneVal = phoneCheck.normalized;
    }

    const regConfig = await withTenantTransaction(session.businessId, (tx) =>
      getBusinessGuestRegistrationConfig(tx, session.businessId)
    );
    const targetType = String(body.idType !== undefined ? body.idType : existing.id_type || '').trim();
    const targetExpiryDate = String(
      body.idExpiryDate !== undefined ? body.idExpiryDate : existing.id_expiry_date || ''
    ).trim();

    let encId: string | null = null;
    let maskedId: string | null = null;
    if (body.idNumber !== undefined && String(body.idNumber).trim()) {
      let idStr = String(body.idNumber).trim();
      if (targetType === 'nin') {
        const ninCheck = validateNinFormat(idStr);
        if (!ninCheck.valid) {
          return NextResponse.json({ error: ninCheck.error, code: 'INVALID_NIN' }, { status: 400 });
        }
        idStr = ninCheck.normalized;
      }
      encId = encryptSecret(idStr);
      maskedId = maskIdNumber(idStr);
    }

    let expiryStatusToSave: string | null = null;
    if (updatesId) {
      const expiryEval =
        targetType === 'nin'
          ? { status: 'not_provided' as const, label: 'Not applicable for NIN', warning: undefined }
          : evaluateDocumentExpiry(
              targetExpiryDate,
              existing.check_in_date ? String(existing.check_in_date).slice(0, 10) : undefined
            );
      if (expiryEval.status === 'invalid_date') {
        return NextResponse.json(
          { error: expiryEval.warning || 'Invalid document expiry date', code: 'INVALID_ID_EXPIRY' },
          { status: 400 }
        );
      }
      if (
        (expiryEval.status === 'expired' || expiryEval.status === 'expiring_before_checkin') &&
        (regConfig.expiredDocumentPolicy === 'block_checkin' ||
          regConfig.expiredDocumentPolicy === 'block_booking')
      ) {
        return NextResponse.json(
          { error: expiryEval.warning || 'Identification document is expired.', code: 'EXPIRED_GUEST_ID' },
          { status: 400 }
        );
      }
      expiryStatusToSave = expiryEval.status;
    }

    let docPath: string | null = null;
    let docMime: string | null = null;
    let docProvider: string | null = null;
    if (body.idDocumentDataUrl) {
      const saved = await saveGuestIdDocumentToPrivateStorage(
        session.businessId,
        String(body.idDocumentDataUrl)
      );
      docPath = saved.storagePath;
      docMime = saved.mimeType;
      docProvider = saved.provider;
    }

    const nowStr = nowIso();
    await withTenantTransaction(session.businessId, async (tx) => {
      await tx
        .prepare(
          `UPDATE guest_registrations SET
             full_name = COALESCE(NULLIF(?, ''), full_name),
             phone = COALESCE(?, phone),
             phone_normalized = COALESCE(?, phone_normalized),
             email = COALESCE(?, email),
             address = COALESCE(?, address),
             city = COALESCE(?, city),
             state_region = COALESCE(?, state_region),
             country = COALESCE(?, country),
             nationality = COALESCE(?, nationality),
             date_of_birth = COALESCE(?, date_of_birth),
             gender = COALESCE(?, gender),
             id_type = COALESCE(?, id_type),
             id_number_encrypted = COALESCE(?, id_number_encrypted),
             id_number_masked = COALESCE(?, id_number_masked),
             id_issuing_country = COALESCE(?, id_issuing_country),
             id_expiry_date = COALESCE(?, id_expiry_date),
             id_expiry_status = COALESCE(?, id_expiry_status),
             id_document_storage_path = COALESCE(?, id_document_storage_path),
             id_document_storage_provider = COALESCE(?, id_document_storage_provider),
             id_document_mime = COALESCE(?, id_document_mime),
             id_document_deleted_at = CASE WHEN ? IS NOT NULL THEN NULL ELSE id_document_deleted_at END,
             id_verified_at = CASE WHEN ? = 1 THEN ? ELSE id_verified_at END,
             id_verified_by_user_id = CASE WHEN ? = 1 THEN ? ELSE id_verified_by_user_id END,
             updated_at = datetime('now')
           WHERE id = ? AND business_id = ?`
        )
        .run(
          body.fullName !== undefined ? String(body.fullName).trim() : null,
          phoneVal,
          phoneVal,
          body.email !== undefined ? String(body.email).trim().toLowerCase() : null,
          body.address !== undefined ? String(body.address).trim() : null,
          body.city !== undefined ? String(body.city).trim() : null,
          body.stateRegion !== undefined ? String(body.stateRegion).trim() : null,
          body.country !== undefined ? String(body.country).trim() : null,
          body.nationality !== undefined ? String(body.nationality).trim() : null,
          body.dateOfBirth !== undefined ? String(body.dateOfBirth).trim() : null,
          body.gender !== undefined ? String(body.gender).trim() : null,
          body.idType !== undefined ? String(body.idType).trim() : null,
          encId,
          maskedId,
          body.idIssuingCountry !== undefined ? String(body.idIssuingCountry).trim() : null,
          body.idExpiryDate !== undefined ? String(body.idExpiryDate).trim() : null,
          expiryStatusToSave,
          docPath,
          docProvider,
          docMime,
          docPath,
          updatesId ? 1 : 0,
          nowStr,
          updatesId ? 1 : 0,
          session.userId,
          String(existing.id),
          session.businessId
        );

      if (existing.customer_id) {
        await tx
          .prepare(
            `UPDATE customers SET
               full_name = COALESCE(NULLIF(?, ''), full_name),
               phone = COALESCE(?, phone),
               phone_normalized = COALESCE(?, phone_normalized),
               email = COALESCE(?, email),
               address = COALESCE(?, address),
               city = COALESCE(?, city),
               state_region = COALESCE(?, state_region),
               country = COALESCE(?, country),
               nationality = COALESCE(?, nationality),
               date_of_birth = COALESCE(?, date_of_birth),
               gender = COALESCE(?, gender),
               updated_at = datetime('now')
             WHERE id = ? AND business_id = ?`
          )
          .run(
            body.fullName !== undefined ? String(body.fullName).trim() : null,
            phoneVal,
            phoneVal,
            body.email !== undefined ? String(body.email).trim().toLowerCase() : null,
            body.address !== undefined ? String(body.address).trim() : null,
            body.city !== undefined ? String(body.city).trim() : null,
            body.stateRegion !== undefined ? String(body.stateRegion).trim() : null,
            body.country !== undefined ? String(body.country).trim() : null,
            body.nationality !== undefined ? String(body.nationality).trim() : null,
            body.dateOfBirth !== undefined ? String(body.dateOfBirth).trim() : null,
            body.gender !== undefined ? String(body.gender).trim() : null,
            String(existing.customer_id),
            session.businessId
          );
      }

      await recordAuditLog(tx, {
        businessId: session.businessId,
        actorUserId: session.userId,
        actorName: session.fullName,
        action: updatesId ? 'guest_id_updated' : 'guest_registration_updated',
        entityType: 'guest_registration',
        entityId: String(existing.id),
        newValue: {
          updatedFields: Object.keys(body).filter((k) => k !== 'idNumber' && k !== 'idDocumentDataUrl'),
          idMasked: maskedId || undefined,
          idExpiryStatus: expiryStatusToSave || undefined,
        },
      });
    });

    const refreshed = await withTenantTransaction(session.businessId, (tx) =>
      getGuestRegistrationForAuthorizedStaff(tx, {
        businessId: session.businessId,
        registrationOrReservationId: String(existing.id),
        actorUserId: session.userId,
        actorName: session.fullName,
        revealIdNumber: false,
      })
    );

    return NextResponse.json({ ok: true, registration: refreshed });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function DELETE(
  req: NextRequest,
  context: { params: Promise<{ registrationId: string }> }
) {
  try {
    const rawSession = await requireSession(req);
    const session = requireTenantStaffSession(rawSession);
    requirePermission(session, PERMISSIONS.GUEST_ID_MANAGE);

    const { registrationId } = await context.params;
    const existing = (await withTenantTransaction(session.businessId, async (tx) => {
      const found = (await tx
        .prepare(
          `SELECT gr.id, gr.business_id, r.branch_id, gr.id_document_storage_path, gr.id_document_storage_provider
           FROM guest_registrations gr
           LEFT JOIN reservations r ON r.id = gr.reservation_id
           WHERE gr.id = ? OR gr.reservation_id = ?
           LIMIT 1`
        )
        .get(registrationId, registrationId)) as
        | {
            id: string;
            business_id: string;
            branch_id?: string | null;
            id_document_storage_path: string;
            id_document_storage_provider: string;
          }
        | undefined;
      if (!found) return undefined;
      await assertSameBusinessOrAlert(session, found.business_id, 'purge guest identification');
      if (found.branch_id) {
        await assertBranchAccessOrAlert(session, String(found.branch_id), 'purge guest identification', { tx });
      }
      return found;
    }));

    if (!existing) {
      return NextResponse.json({ error: 'Guest registration not found' }, { status: 404 });
    }
    if (!existing.branch_id && getAuthorizedBranchIds(session, { allowCentralAccounting: true }) !== 'ALL') {
      return NextResponse.json(
        { error: 'Unassigned guest identification records require company-wide executive authority.' },
        { status: 403 }
      );
    }

    if (existing.id_document_storage_path) {
      await deletePrivateGuestIdDocument(
        existing.id_document_storage_path,
        existing.id_document_storage_provider || 'local_encrypted'
      );
    }

    const nowStr = nowIso();
    await withTenantTransaction(session.businessId, async (tx) => {
      await tx
        .prepare(
          `UPDATE guest_registrations
           SET id_number_encrypted = '',
               id_number_masked = '',
               id_type = '',
               id_issuing_country = '',
               id_expiry_date = '',
               id_expiry_status = 'not_provided',
               id_document_storage_path = '',
               id_document_storage_provider = '',
               id_document_deleted_at = ?,
               updated_at = datetime('now')
           WHERE id = ? AND business_id = ?`
        )
        .run(nowStr, existing.id, session.businessId);

      await recordAuditLog(tx, {
        businessId: session.businessId,
        actorUserId: session.userId,
        actorName: session.fullName,
        action: 'guest_id_purged_manually',
        entityType: 'guest_registration',
        entityId: existing.id,
        newValue: { purgedAt: nowStr },
      });
    });

    return NextResponse.json({ ok: true });
  } catch (err) {
    return handleApiError(err);
  }
}
