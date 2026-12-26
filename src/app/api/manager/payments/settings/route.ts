import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId, withTenantTransaction } from '@/lib/db/client';
import {
  assertBranchAccessOrAlert,
  assertSameBusinessOrAlert,
  isBranchAuthorized,
  requireManagementSession,
  requirePermission,
  requireSession,
} from '@/lib/auth/session';
import { AuthError } from '@/lib/auth/errors';
import { isCompanyWideManagementRole, PERMISSIONS } from '@/lib/auth/permissions';
import { recordAuditLog } from '@/lib/domain/audit';
import {
  disconnectGatewayConfig,
  ensureDefaultBusinessPaymentMethods,
  getManagerPaymentSettings,
  PaymentMethodKey,
  saveGatewayConfiguration,
} from '@/lib/payments/business-config';
import { GatewayProviderId } from '@/lib/payments/providers';
import { SAAS_FEATURES } from '@/lib/saas/plans';
import { assertSubscriptionAccess } from '@/lib/saas/subscriptions';
import { generateRef, handleApiError, parseBoundedJson } from '@/lib/utils/format';

async function validateBankAccountBranchAssignment(
  session: ReturnType<typeof requireManagementSession>,
  rawBranchId: unknown,
  contextAction: string
): Promise<
  | { valid: true; branchId: string | null }
  | { valid: false; error: string; status: number }
> {
  if (rawBranchId === undefined || rawBranchId === null || String(rawBranchId).trim() === '') {
    if (!isCompanyWideManagementRole(session)) {
      return {
        valid: false,
        error: 'Branch-scoped managers must assign settlement bank accounts to an authorized branch.',
        status: 403,
      };
    }
    return { valid: true, branchId: null };
  }
  const branchId = String(rawBranchId).trim();
  const branch = (await withTenantTransaction(session.businessId, (tx) =>
    tx
      .prepare(`SELECT id, business_id, is_active, status FROM branches WHERE id = ?`)
      .get(branchId)
  )) as { id: string; business_id: string; is_active: number; status?: string } | undefined;

  if (!branch) {
    await withTenantTransaction(session.businessId, (tx) =>
      recordAuditLog(tx, {
        businessId: session.businessId,
        actorUserId: session.userId,
        actorName: session.fullName,
        action: 'bank_account_invalid_branch_rejected',
        entityType: 'business_bank_account',
        entityId: branchId,
        newValue: { contextAction, suppliedBranchId: branchId },
      })
    ).catch(() => {});
    return { valid: false, error: 'Selected branch was not found.', status: 400 };
  }

  if (String(branch.business_id) !== session.businessId) {
    await withTenantTransaction(session.businessId, (tx) =>
      recordAuditLog(tx, {
        businessId: session.businessId,
        actorUserId: session.userId,
        actorName: session.fullName,
        action: 'bank_account_cross_business_branch_rejected',
        entityType: 'business_bank_account',
        entityId: branchId,
        newValue: {
          contextAction,
          suppliedBranchId: branchId,
          targetBusinessId: branch.business_id,
        },
      })
    ).catch(() => {});
    await assertSameBusinessOrAlert(session, String(branch.business_id), `bank account ${contextAction}`);
  }

  if (Number(branch.is_active) !== 1 || (branch.status && branch.status !== 'active')) {
    await withTenantTransaction(session.businessId, (tx) =>
      recordAuditLog(tx, {
        businessId: session.businessId,
        actorUserId: session.userId,
        actorName: session.fullName,
        action: 'bank_account_inactive_branch_rejected',
        entityType: 'business_bank_account',
        entityId: branchId,
        newValue: { contextAction, suppliedBranchId: branchId },
      })
    ).catch(() => {});
    return { valid: false, error: 'Cannot assign bank account to an inactive branch.', status: 400 };
  }

  if (!isBranchAuthorized(session, branchId)) {
    await withTenantTransaction(session.businessId, (tx) =>
      recordAuditLog(tx, {
        businessId: session.businessId,
        branchId: session.branchId,
        actorUserId: session.userId,
        actorName: session.fullName,
        action: 'bank_account_cross_branch_rejected',
        entityType: 'business_bank_account',
        entityId: branchId,
        newValue: { contextAction, suppliedBranchId: branchId, callerBranchId: session.branchId },
      })
    ).catch(() => {});
    await assertBranchAccessOrAlert(session, branchId, `bank account ${contextAction}`);
  }

  return { valid: true, branchId };
}

async function assertExistingBankAccountBranchAccess(
  session: ReturnType<typeof requireManagementSession>,
  existingBranchId: unknown,
  contextAction: string
): Promise<void> {
  const branchId = existingBranchId ? String(existingBranchId).trim() : '';
  if (!branchId) {
    if (!isCompanyWideManagementRole(session)) {
      await withTenantTransaction(session.businessId, (tx) =>
        recordAuditLog(tx, {
          businessId: session.businessId,
          branchId: session.branchId,
          actorUserId: session.userId,
          actorName: session.fullName,
          action: 'bank_account_cross_branch_rejected',
          entityType: 'business_bank_account',
          entityId: 'company_wide',
          newValue: { contextAction, callerBranchId: session.branchId },
        })
      ).catch(() => {});
      throw new AuthError(
        'Company-wide settlement bank accounts can only be modified by company-wide executive management.',
        403,
        'FORBIDDEN_BRANCH'
      );
    }
    return;
  }
  await assertBranchAccessOrAlert(session, branchId, `bank account ${contextAction}`);
}

export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const session = requireManagementSession(rawSession);
    requirePermission(session, PERMISSIONS.BUSINESS_SETTINGS_MANAGE);

    const db = await getDb();
    return NextResponse.json(await getManagerPaymentSettings(db, session.businessId));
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
    const db = await getDb();
    await assertSubscriptionAccess(db, session.businessId, {
      feature: SAAS_FEATURES.PAYMENT_INTEGRATIONS,
    });

    if (action === 'save_gateway') {
      const provider = body.provider as GatewayProviderId;
      if (provider !== 'paystack') {
        return NextResponse.json({ error: 'Unsupported payment gateway provider. Only Paystack is supported.' }, { status: 400 });
      }
      const mode = body.mode === 'live' ? 'live' : 'test';
      const validation = await saveGatewayConfiguration(db, {
        businessId: session.businessId,
        provider,
        mode,
        publicKey: String(body.publicKey || ''),
        secretKey: body.secretKey ? String(body.secretKey) : undefined,
        encryptionKey: body.encryptionKey ? String(body.encryptionKey) : undefined,
        webhookSecret: body.webhookSecret ? String(body.webhookSecret) : undefined,
        isEnabled: body.isEnabled !== false,
        supportsVirtualAccounts: body.supportsVirtualAccounts !== undefined ? Boolean(body.supportsVirtualAccounts) : undefined,
        actorUserId: session.userId,
        actorName: session.fullName,
      });
      return NextResponse.json({ ok: true, validation, settings: await getManagerPaymentSettings(db, session.businessId) });
    }

    if (action === 'disconnect_gateway') {
      const provider = body.provider as GatewayProviderId;
      if (provider !== 'paystack') {
        return NextResponse.json({ error: 'Unsupported payment gateway provider. Only Paystack is supported.' }, { status: 400 });
      }
      await withTenantTransaction(session.businessId, (tx) =>
        disconnectGatewayConfig(tx, {
          businessId: session.businessId,
          provider,
          actorUserId: session.userId,
          actorName: session.fullName,
        })
      );
      return NextResponse.json({ ok: true, settings: await getManagerPaymentSettings(db, session.businessId) });
    }

    if (action === 'add_bank_account') {
      const bankName = String(body.bankName || '').trim();
      const accountName = String(body.accountName || '').trim();
      const accountNumber = String(body.accountNumber || '').replace(/\s+/g, '').trim();
      if (!bankName || !accountName || !/^\d{8,16}$/.test(accountNumber)) {
        return NextResponse.json(
          { error: 'Valid bank name, account name, and account number (8-16 digits) are required.' },
          { status: 400 }
        );
      }

      const branchCheck = await validateBankAccountBranchAssignment(session, body.branchId, 'add_bank_account');
      if (!branchCheck.valid) {
        return NextResponse.json({ error: branchCheck.error }, { status: branchCheck.status });
      }

      const purpose = (body.purpose || 'main') as 'main' | 'accommodation' | 'restaurant' | 'bar' | 'operational';
      const accountType = (body.accountType || 'current') as 'current' | 'savings' | 'corporate' | 'domiciliary';
      const currency = String(body.currency || 'NGN').trim().toUpperCase();
      const branchId = branchCheck.branchId;
      const isDefault = Boolean(body.isDefault);

      const id = newId('bnk');
      await withTenantTransaction(session.businessId, async (tx) => {
        const count = (
          (await tx.prepare(`SELECT COUNT(*) AS cnt FROM business_bank_accounts WHERE business_id = ? AND is_active = 1`).get(
            session.businessId
          )) as { cnt: number }
        ).cnt;
        const shouldBeDefault = isDefault || count === 0;
        if (shouldBeDefault) {
          await tx.prepare(`UPDATE business_bank_accounts SET is_default = 0 WHERE business_id = ?`).run(session.businessId);
        }
        await tx
          .prepare(
            `INSERT INTO business_bank_accounts
             (id, business_id, branch_id, bank_name, bank_code, account_name, account_number, account_type, currency, purpose, is_default, verification_status, verified_at, is_active, created_by_user_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'verified', datetime('now'), 1, ?)`
          )
          .run(
            id,
            session.businessId,
            branchId,
            bankName,
            String(body.bankCode || ''),
            accountName,
            accountNumber,
            accountType,
            currency,
            purpose,
            shouldBeDefault ? 1 : 0,
            session.userId
          );
        await recordAuditLog(tx, {
          businessId: session.businessId,
          branchId,
          actorUserId: session.userId,
          actorName: session.fullName,
          action: 'bank_account_added',
          entityType: 'business_bank_account',
          entityId: id,
          newValue: {
            bankName,
            accountName,
            accountNumberLast4: accountNumber.slice(-4),
            purpose,
            branchId,
            isDefault: shouldBeDefault,
          },
        });
      });

      return NextResponse.json({ ok: true, id, settings: await getManagerPaymentSettings(db, session.businessId) }, { status: 201 });
    }

    if (action === 'edit_bank_account') {
      const id = String(body.id || '');
      const existing = (await db
        .prepare(`SELECT * FROM business_bank_accounts WHERE id = ? AND business_id = ?`)
        .get(id, session.businessId)) as Record<string, unknown> | undefined;
      if (!existing) return NextResponse.json({ error: 'Bank account not found' }, { status: 404 });

      await assertExistingBankAccountBranchAccess(session, existing.branch_id, 'edit_bank_account');

      let nextBranchId: string | null = (existing.branch_id as string | null) ?? null;
      if (body.branchId !== undefined) {
        const branchCheck = await validateBankAccountBranchAssignment(session, body.branchId, 'edit_bank_account');
        if (!branchCheck.valid) {
          return NextResponse.json({ error: branchCheck.error }, { status: branchCheck.status });
        }
        nextBranchId = branchCheck.branchId;
      }

      if (body.accountNumber !== undefined && body.accountNumber !== null) {
        const cleanedNum = String(body.accountNumber).replace(/\s+/g, '').trim();
        if (!/^\d{8,16}$/.test(cleanedNum)) {
          return NextResponse.json({ error: 'Valid account number (8-16 digits) is required.' }, { status: 400 });
        }
      }

      await withTenantTransaction(session.businessId, async (tx) => {
        await tx
          .prepare(
            `UPDATE business_bank_accounts SET
               bank_name = COALESCE(?, bank_name),
               account_name = COALESCE(?, account_name),
               account_number = COALESCE(?, account_number),
               account_type = COALESCE(?, account_type),
               currency = COALESCE(?, currency),
               purpose = COALESCE(?, purpose),
               branch_id = ?,
               updated_at = datetime('now')
             WHERE id = ? AND business_id = ?`
          )
          .run(
            body.bankName ?? null,
            body.accountName ?? null,
            body.accountNumber ? String(body.accountNumber).replace(/\s+/g, '').trim() : null,
            body.accountType ?? null,
            body.currency ?? null,
            body.purpose ?? null,
            nextBranchId,
            id,
            session.businessId
          );
        await recordAuditLog(tx, {
          businessId: session.businessId,
          branchId: nextBranchId,
          actorUserId: session.userId,
          actorName: session.fullName,
          action: 'bank_account_updated',
          entityType: 'business_bank_account',
          entityId: id,
          previousValue: { bankName: existing.bank_name, purpose: existing.purpose, branchId: existing.branch_id },
          newValue: {
            bankName: body.bankName || existing.bank_name,
            purpose: body.purpose || existing.purpose,
            branchId: nextBranchId,
          },
        });
      });
      return NextResponse.json({ ok: true, settings: await getManagerPaymentSettings(db, session.businessId) });
    }

    if (action === 'set_default_bank_account') {
      const id = String(body.id || '');
      const existing = (await db
        .prepare(`SELECT * FROM business_bank_accounts WHERE id = ? AND business_id = ? AND is_active = 1`)
        .get(id, session.businessId)) as Record<string, unknown> | undefined;
      if (!existing) return NextResponse.json({ error: 'Active bank account not found' }, { status: 404 });

      await assertExistingBankAccountBranchAccess(session, existing.branch_id, 'set_default_bank_account');

      await withTenantTransaction(session.businessId, async (tx) => {
        await tx.prepare(`UPDATE business_bank_accounts SET is_default = 0 WHERE business_id = ?`).run(session.businessId);
        await tx
          .prepare(`UPDATE business_bank_accounts SET is_default = 1, updated_at = datetime('now') WHERE id = ? AND business_id = ?`)
          .run(id, session.businessId);
        await recordAuditLog(tx, {
          businessId: session.businessId,
          actorUserId: session.userId,
          actorName: session.fullName,
          action: 'default_bank_account_changed',
          entityType: 'business_bank_account',
          entityId: id,
          newValue: { bankName: existing.bank_name, accountNumberLast4: String(existing.account_number).slice(-4) },
        });
      });
      return NextResponse.json({ ok: true, settings: await getManagerPaymentSettings(db, session.businessId) });
    }

    if (action === 'verify_bank_account') {
      const id = String(body.id || '');
      const existing = (await db
        .prepare(`SELECT * FROM business_bank_accounts WHERE id = ? AND business_id = ?`)
        .get(id, session.businessId)) as Record<string, unknown> | undefined;
      if (!existing) return NextResponse.json({ error: 'Bank account not found' }, { status: 404 });

      await assertExistingBankAccountBranchAccess(session, existing.branch_id, 'verify_bank_account');

      await withTenantTransaction(session.businessId, (tx) =>
        tx
          .prepare(
            `UPDATE business_bank_accounts SET verification_status = 'verified', verified_at = datetime('now'), updated_at = datetime('now') WHERE id = ? AND business_id = ?`
          )
          .run(id, session.businessId)
      );
      return NextResponse.json({ ok: true, settings: await getManagerPaymentSettings(db, session.businessId) });
    }

    if (action === 'deactivate_bank_account') {
      const id = String(body.id || '');
      const existing = (await db
        .prepare(`SELECT * FROM business_bank_accounts WHERE id = ? AND business_id = ?`)
        .get(id, session.businessId)) as Record<string, unknown> | undefined;
      if (!existing) return NextResponse.json({ error: 'Bank account not found' }, { status: 404 });

      await assertExistingBankAccountBranchAccess(session, existing.branch_id, 'deactivate_bank_account');

      await withTenantTransaction(session.businessId, async (tx) => {
        await tx
          .prepare(
            `UPDATE business_bank_accounts SET is_active = 0, is_default = 0, updated_at = datetime('now') WHERE id = ? AND business_id = ?`
          )
          .run(id, session.businessId);
        await recordAuditLog(tx, {
          businessId: session.businessId,
          actorUserId: session.userId,
          actorName: session.fullName,
          action: 'bank_account_deactivated',
          entityType: 'business_bank_account',
          entityId: id,
        });
      });
      return NextResponse.json({ ok: true, settings: await getManagerPaymentSettings(db, session.businessId) });
    }

    if (action === 'update_payment_method') {
      const methodKey = body.methodKey as PaymentMethodKey;
      const validKeys: PaymentMethodKey[] = [
        'paystack',
        'bank_transfer',
        'virtual_account',
        'cash',
        'pos_card',
        'charge_to_room',
      ];
      if (!validKeys.includes(methodKey)) {
        return NextResponse.json({ error: 'Invalid payment method key' }, { status: 400 });
      }
      await withTenantTransaction(session.businessId, async (tx) => {
        await ensureDefaultBusinessPaymentMethods(tx, session.businessId);
        await tx
          .prepare(
            `UPDATE business_payment_methods
             SET is_enabled = ?,
                 display_name = COALESCE(?, display_name),
                 config_json = COALESCE(?, config_json),
                 updated_at = datetime('now')
             WHERE business_id = ? AND method_key = ?`
          )
          .run(
            body.isEnabled ? 1 : 0,
            body.displayName ?? null,
            body.config ? JSON.stringify(body.config) : null,
            session.businessId,
            methodKey
          );
        if (methodKey === 'paystack') {
          await tx
            .prepare(
              `UPDATE payment_provider_configs SET is_enabled = ?, updated_at = datetime('now') WHERE business_id = ? AND provider = ?`
            )
            .run(body.isEnabled ? 1 : 0, session.businessId, methodKey);
        }
        await recordAuditLog(tx, {
          businessId: session.businessId,
          actorUserId: session.userId,
          actorName: session.fullName,
          action: 'payment_method_toggled',
          entityType: 'business_payment_method',
          entityId: `${session.businessId}:${methodKey}`,
          newValue: { methodKey, isEnabled: Boolean(body.isEnabled) },
        });
      });
      return NextResponse.json({ ok: true, settings: await getManagerPaymentSettings(db, session.businessId) });
    }

    if (action === 'update_notification_preferences') {
      const nextAlerts = {
        instantPaidAlert: body.instantPaidAlert !== false,
        bankTransferSubmittedAlert: body.bankTransferSubmittedAlert !== false,
        dailyPayoutSummaryEmail: body.dailyPayoutSummaryEmail !== false,
        failedWebhookAlert: body.failedWebhookAlert !== false,
      };
      await withTenantTransaction(session.businessId, async (tx) => {
        const prof = (await tx
          .prepare(`SELECT ordering_preferences_json FROM business_profiles WHERE business_id = ? LIMIT 1`)
          .get(session.businessId)) as { ordering_preferences_json?: string } | undefined;
        let currentPrefs: Record<string, unknown> = {};
        try {
          if (prof?.ordering_preferences_json) {
            currentPrefs = JSON.parse(String(prof.ordering_preferences_json)) || {};
          }
        } catch {
          currentPrefs = {};
        }
        const updatedJson = JSON.stringify({ ...currentPrefs, paymentAlerts: nextAlerts });
        await tx
          .prepare(`UPDATE business_profiles SET ordering_preferences_json = ? WHERE business_id = ?`)
          .run(updatedJson, session.businessId);
        await recordAuditLog(tx, {
          businessId: session.businessId,
          actorUserId: session.userId,
          actorName: session.fullName,
          action: 'payment_notification_preferences_updated',
          entityType: 'business_profile',
          entityId: session.businessId,
          newValue: nextAlerts,
        });
      });
      return NextResponse.json({ ok: true, settings: await getManagerPaymentSettings(db, session.businessId) });
    }

    if (action === 'record_platform_subscription') {
      return NextResponse.json(
        {
          error:
            'Platform SaaS ledger entries are recorded exclusively from verified GNV subscription settlements and cannot be self-recorded.',
        },
        { status: 403 }
      );
    }

    return NextResponse.json({ error: 'Unknown payment settings action' }, { status: 400 });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(req: NextRequest) {
  return POST(req);
}
