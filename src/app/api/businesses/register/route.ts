import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId, nowIso, withPlatformAdminTransaction, withTransaction } from '@/lib/db/client';
import { lookupLoginUserByEmailRpc, lookupOnboardingRegistrationReceiptRpc } from '@/lib/auth/pg-auth-rpc';
import {
  hashPasswordAsync,
  MAX_NEW_PASSWORD_LENGTH,
  MAX_VERIFY_PASSWORD_LENGTH,
  validateNewPasswordPolicy,
  verifyPasswordAsync,
} from '@/lib/auth/crypto';
import {
  createEmailOtpRecord,
  deliverIssuedOtpEmail,
  invalidateEmailOtpById,
  type CreatedOtpRecord,
} from '@/lib/auth/otp';
import { ROLE_DEFAULT_PERMISSIONS } from '@/lib/auth/permissions';
import { createUserSession, SESSION_COOKIE_NAME, sessionCookieOptions } from '@/lib/auth/session';
import { recordAuditLog } from '@/lib/domain/audit';
import { deliverDeferredSubscriptionNotice, type DeferredSubscriptionNotice } from '@/lib/saas/notifications';
import { setupSubscriptionOnBusinessRegistration } from '@/lib/saas/subscriptions';
import { ensureDefaultSubscriptionPlans } from '@/lib/saas/plans';
import { syncBusinessEmailDirectory } from '@/lib/email/centre';
import { validateCeoDateOfBirth } from '@/lib/domain/ceo-birthdays';
import { isPlaceholderPublicSignupEmail } from '@/lib/auth/identity-validation';
import {
  checkRequestRateLimit,
  clearRateLimitBucket,
  getClientIpForAudit,
  peekRateLimit,
  recordRateLimitFailure,
} from '@/lib/utils/rate-limit';
import { DomainError, handleApiError, parseBoundedJson, slugify } from '@/lib/utils/format';

export const maxDuration = 30;
const BUSINESS_REGISTER_MAX_BODY_BYTES = 64 * 1024;

export async function POST(req: NextRequest) {
  try {
    const ip = getClientIpForAudit(req);
    const burst = await checkRequestRateLimit(req, 'business-register', 30, 60_000);
    if (!burst.allowed) {
      return NextResponse.json(
        { error: 'Too many registration requests. Please wait a minute.' },
        { status: 429, headers: { 'Retry-After': String(Math.max(1, burst.retryAfterSeconds)) } }
      );
    }
    const body = await parseBoundedJson(req, BUSINESS_REGISTER_MAX_BODY_BYTES);
    const businessName = String(body.businessName || '').trim();
    const category = String(body.category || 'Hotels').trim();
    const description = String(body.description || '').trim();
    const address = String(body.address || '').trim();
    const city = String(body.city || '').trim();
    const state = String(body.state || '').trim();
    const country = String(body.country || 'Nigeria').trim();
    const phone = String(body.phone || '').trim();
    const businessEmail = String(body.businessEmail || '').trim().toLowerCase();
    const website = String(body.website || '').trim();
    const operatingHours = String(body.operatingHours || '24/7').trim();
    const currency = String(body.currency || 'NGN').trim().toUpperCase();
    const taxRate = Number(body.taxRate ?? 7.5);
    const serviceChargeRate = Number(body.serviceChargeRate ?? 5.0);
    const defaultClosingTime = String(body.defaultClosingTime || '00:00').trim();
    const timezone = String(body.timezone || 'Africa/Lagos').trim();
    const logoUrl = String(body.logoUrl || '').trim();
    const branchCount = Math.max(1, Math.min(20, Number(body.branchCount || 1)));

    const ownerName = String(body.ownerName || '').trim();
    const ownerEmail = String(body.ownerEmail || '').trim().toLowerCase();
    const ownerPhone = String(body.ownerPhone || phone).trim();
    const ownerPassword = typeof body.ownerPassword === 'string' ? body.ownerPassword : '';
    const dobCheck = validateCeoDateOfBirth(body.ownerDateOfBirth);
    if (!dobCheck.valid) {
      return NextResponse.json(
        {
          error: dobCheck.error,
          code: 'INVALID_CEO_DATE_OF_BIRTH',
        },
        { status: 400 }
      );
    }
    const ownerDateOfBirth = dobCheck.normalizedDate;
    const planCode = body.planCode ? String(body.planCode).trim() : '';
    const promoCode = body.promoCode ? String(body.promoCode).trim() : '';
    const rawStartMode = typeof body.startMode === 'string' ? body.startMode.trim() : '';
    const startMode: 'trial' | 'pay_now' | undefined =
      rawStartMode === 'trial' || rawStartMode === 'pay_now' ? rawStartMode : undefined;
    const activateTrial =
      startMode === 'trial' ||
      body.activateTrial === true ||
      (!startMode && !planCode);
    const enforceEmailOtp = process.env.NODE_ENV !== 'test' || body.requireEmailVerification === true;
    const idempotencyKey = String(
      body.idempotencyKey || req.headers.get('x-idempotency-key') || ''
    )
      .trim()
      .slice(0, 128);

    if (
      !businessName ||
      !address ||
      !city ||
      !ownerName ||
      !ownerEmail ||
      ownerEmail.length > 254 ||
      !ownerPassword ||
      !ownerPassword.trim() ||
      ownerPassword.length < 6 ||
      ownerPassword.length > MAX_VERIFY_PASSWORD_LENGTH
    ) {
      return NextResponse.json(
        {
          error:
            'Business name, address, city, owner name, owner email, and owner password (6–128 chars) are required.',
        },
        { status: 400 }
      );
    }
    if (
      (process.env.NODE_ENV === 'production' || process.env.VERCEL_ENV === 'production') &&
      isPlaceholderPublicSignupEmail(ownerEmail)
    ) {
      return NextResponse.json({ error: 'Please use a valid business owner email address.' }, { status: 400 });
    }

    const db = await getDb();

    // Check existing founder recovery rate limits before verifying existing unverified account password
    const preExistingUser = await lookupLoginUserByEmailRpc(db, ownerEmail);

    let recoveryPasswordVerified = false;
    if (!preExistingUser) {
      const pwCheck = validateNewPasswordPolicy(ownerPassword);
      if (!pwCheck.valid || ownerPassword.length > MAX_NEW_PASSWORD_LENGTH) {
        return NextResponse.json({ error: pwCheck.valid ? 'Invalid password.' : pwCheck.error }, { status: 400 });
      }
    } else if (Number(preExistingUser.email_verified ?? 1) === 0 && preExistingUser.portal_type === 'ceo') {
      const ipAcctKey = `login-ip-acct:${ownerEmail}`;
      const globalAcctKey = `login-global-acct:${ownerEmail}`;
      const [ipPeek, globalPeek] = await Promise.all([
        peekRateLimit(req, ipAcctKey, 5, 15 * 60_000, 'ip'),
        peekRateLimit(req, globalAcctKey, 10, 15 * 60_000, 'global'),
      ]);
      if (!ipPeek.allowed || !globalPeek.allowed) {
        return NextResponse.json(
          { error: 'Too many verification recovery attempts for this account. Please wait and try again.' },
          {
            status: 429,
            headers: { 'Retry-After': String(Math.max(ipPeek.retryAfterSeconds, globalPeek.retryAfterSeconds, 60)) },
          }
        );
      }

      recoveryPasswordVerified = await verifyPasswordAsync(ownerPassword, String(preExistingUser.password_hash || ''));
      if (!recoveryPasswordVerified) {
        const [ipFail, globalFail] = await Promise.all([
          recordRateLimitFailure(req, ipAcctKey, 5, 15 * 60_000, 'ip'),
          recordRateLimitFailure(req, globalAcctKey, 10, 15 * 60_000, 'global', {
            progressiveCooldownsMs: [5 * 60_000, 15 * 60_000],
          }),
        ]);
        if (!ipFail.allowed || !globalFail.allowed) {
          const retryAfter = Math.max(ipFail.retryAfterSeconds, globalFail.retryAfterSeconds, 60);
          return NextResponse.json(
            {
              error: 'Too many verification recovery attempts for this account. Please wait and try again.',
              retryAfterSeconds: retryAfter,
            },
            { status: 429, headers: { 'Retry-After': String(retryAfter) } }
          );
        }
        return NextResponse.json({ error: 'An account with this owner email already exists.' }, { status: 409 });
      }

      await Promise.all([
        clearRateLimitBucket(req, ipAcctKey, 'ip'),
        clearRateLimitBucket(req, globalAcctKey, 'global'),
      ]);
    }

    const newFounderPasswordHash = !preExistingUser ? await hashPasswordAsync(ownerPassword) : '';

    if (!activateTrial && branchCount > 1) {
      await ensureDefaultSubscriptionPlans(db);
      const selectedPlan = (await db
        .prepare(
          `SELECT code, name, max_branches FROM subscription_plans
           WHERE (code = ? OR id = ?) AND is_archived = 0 LIMIT 1`
        )
        .get(planCode || 'essential', planCode || 'essential')) as
        | { code: string; name: string; max_branches: number }
        | undefined;
      const planMaxBranches = Number(selectedPlan?.max_branches || 1);
      if (branchCount > planMaxBranches) {
        return NextResponse.json(
          {
            error: `Selected ${selectedPlan?.name || 'Essential'} plan permits up to ${planMaxBranches} active branch(es); requested ${branchCount}.`,
            code: 'BRANCH_LIMIT_REACHED',
          },
          { status: 403 }
        );
      }
    }

    // Idempotent replay protection if client retries after network hiccup/timeout
    if (idempotencyKey) {
      const priorReceipt = await lookupOnboardingRegistrationReceiptRpc(db, idempotencyKey);
      if (priorReceipt?.response_json) {
        const cachedPayload = JSON.parse(priorReceipt.response_json) as Record<string, unknown>;
        return NextResponse.json({ ...cachedPayload, idempotentReplay: true }, { status: 201 });
      }
    }

    const businessId = newId('biz');
    const primaryBranchId = newId('br');
    const ownerUserId = newId('usr');
    const ownerEmployeeId = newId('emp');

    const defaultServices: string[] = [];
    if (['Hotels', 'Resorts', 'Guest houses', 'Hospitality businesses with multiple departments'].includes(category)) {
      defaultServices.push('Accommodation', 'Dining', 'Bar & Drinks');
    } else if (category === 'Restaurants') {
      defaultServices.push('Fine Dining', 'Takeaway');
    } else if (category === 'Bars' || category === 'Clubs' || category === 'Lounges') {
      defaultServices.push('Bar & Drinks', 'VIP Lounge');
    } else {
      defaultServices.push('Hospitality Services');
    }

    const deptSeeds: Array<[string, string]> = [];
    if (['Hotels', 'Resorts', 'Guest houses', 'Hospitality businesses with multiple departments'].includes(category)) {
      deptSeeds.push(['Front Desk & Reception', 'reception'], ['Kitchen', 'kitchen'], ['Bar', 'bar']);
    } else if (category === 'Restaurants') {
      deptSeeds.push(['Kitchen', 'kitchen'], ['Bar & Beverages', 'bar']);
    } else if (category === 'Bars' || category === 'Clubs' || category === 'Lounges') {
      deptSeeds.push(['Main Bar', 'bar'], ['Grill & Kitchen', 'kitchen']);
    } else {
      deptSeeds.push(['Operations Desk', 'events']);
    }

    // All critical database records commit in ONE atomic transaction (zero partial state on failure)
    const runOnboardingTx = async (tx: Awaited<ReturnType<typeof getDb>>) => {
      if (idempotencyKey) {
        const replay = (await tx
          .prepare(
            `SELECT response_json FROM sync_receipts
             WHERE client_tx_id = ? AND entity_type = 'business_registration'
             LIMIT 1`
          )
          .get(idempotencyKey)) as { response_json: string } | undefined;
        if (replay?.response_json) {
          return {
            replayPayload: JSON.parse(replay.response_json) as Record<string, unknown>,
            deferredNotice: null as DeferredSubscriptionNotice | null,
            otpRecord: null as CreatedOtpRecord | null,
            slug: '',
          };
        }
      }

      const existingUser = (await tx
        .prepare(`SELECT id, full_name, password_hash, email_verified, portal_type FROM users WHERE LOWER(email) = ? LIMIT 1`)
        .get(ownerEmail)) as
        | { id: string; full_name: string; password_hash: string; email_verified: number; portal_type: string }
        | undefined;
      if (existingUser) {
        // Safe recovery / resume for an unverified founder retrying after network drop (rate-limited + password-verified)
        if (
          Number(existingUser.email_verified ?? 1) === 0 &&
          existingUser.portal_type === 'ceo' &&
          recoveryPasswordVerified
        ) {
          const existingEmp = (await tx
            .prepare(
              `SELECT b.id AS biz_id, b.slug, b.name, b.category,
                      (SELECT id FROM branches WHERE business_id = b.id AND is_primary = 1 LIMIT 1) AS primary_branch_id
               FROM employees e
               JOIN businesses b ON b.id = e.business_id
               WHERE e.user_id = ?
               LIMIT 1`
            )
            .get(existingUser.id)) as
            | { biz_id: string; slug: string; name: string; category: string; primary_branch_id: string | null }
            | undefined;

          if (existingEmp) {
            if (tx.dialect === 'postgres') {
              await tx.prepare(`SELECT set_config('app.current_business_id', ?, true)`).get(existingEmp.biz_id);
            }
            const existingSub = (await tx
              .prepare(`SELECT id, status, is_trial, plan_name, annual_price, currency FROM subscriptions WHERE business_id = ? ORDER BY created_at DESC LIMIT 1`)
              .get(existingEmp.biz_id)) as
              | { id: string; status: string; is_trial: number; plan_name: string; annual_price: number; currency: string }
              | undefined;
            const existingLic = (await tx
              .prepare(`SELECT licence_number FROM licences WHERE business_id = ? ORDER BY created_at DESC LIMIT 1`)
              .get(existingEmp.biz_id)) as { licence_number: string } | undefined;

            let resumeSubPayload: Record<string, unknown>;
            let resumeNotice: DeferredSubscriptionNotice | null = null;
            if (!existingSub) {
              const createdSub = await setupSubscriptionOnBusinessRegistration(tx, {
                businessId: existingEmp.biz_id,
                businessName: existingEmp.name,
                planCode: planCode || undefined,
                promoCode: promoCode || undefined,
                activateTrial,
                startMode,
                deferTrialActivation: enforceEmailOtp,
                ownerEmail,
                ownerPhone,
                city,
                actorUserId: existingUser.id,
                actorName: existingUser.full_name,
                deferExternalDispatch: true,
              });
              const { deferredNotice, ...pubSub } = createdSub;
              resumeNotice = deferredNotice;
              resumeSubPayload = pubSub;
            } else {
              const existingInv = (await tx
                .prepare(`SELECT id, invoice_number, plan_name, total_amount, currency, status FROM subscription_invoices WHERE subscription_id = ? ORDER BY created_at DESC LIMIT 1`)
                .get(existingSub.id)) as Record<string, unknown> | undefined;
              resumeSubPayload = {
                subscriptionId: existingSub.id,
                status: existingSub.status,
                licenceNumber: existingLic?.licence_number || '',
                invoice: existingInv
                  ? {
                      id: existingInv.id,
                      invoiceNumber: existingInv.invoice_number,
                      planName: existingInv.plan_name,
                      totalAmount: existingInv.total_amount,
                      currency: existingInv.currency,
                      status: existingInv.status,
                    }
                  : null,
                requiresPayment: existingSub.status === 'pending_payment' && Number(existingSub.is_trial || 0) !== 1,
                isTrial: Number(existingSub.is_trial || 0) === 1,
              };
            }

            await syncBusinessEmailDirectory(tx, existingEmp.biz_id);
            const profileNow = nowIso();
            await tx
              .prepare(
                `INSERT INTO ceo_birthday_profiles (id, business_id, user_id, date_of_birth, birthday_greetings_enabled, created_at, updated_at)
                 VALUES (?, ?, ?, ?, 1, ?, ?)
                 ON CONFLICT (user_id) DO UPDATE SET
                   business_id = excluded.business_id,
                   date_of_birth = COALESCE(NULLIF(ceo_birthday_profiles.date_of_birth, ''), excluded.date_of_birth),
                   updated_at = excluded.updated_at`
              )
              .run(newId('cbp'), existingEmp.biz_id, existingUser.id, ownerDateOfBirth, profileNow, profileNow);
            await tx
              .prepare(
                `UPDATE businesses
                 SET owner_user_id = COALESCE(owner_user_id, ?), registration_stage = 'otp_pending', updated_at = ?
                 WHERE id = ?`
              )
              .run(existingUser.id, nowIso(), existingEmp.biz_id);

            const activeOtp = (await tx
              .prepare(`SELECT last_sent_at FROM email_otp_codes WHERE user_id = ? AND purpose = 'verify_email' AND consumed_at IS NULL AND expires_at > ? ORDER BY created_at DESC LIMIT 1`)
              .get(existingUser.id, nowIso())) as { last_sent_at: string } | undefined;
            const cooldownActive =
              activeOtp?.last_sent_at && Date.now() - new Date(activeOtp.last_sent_at).getTime() < 60_000;
            const otpRec = cooldownActive
              ? null
              : await createEmailOtpRecord(tx, {
                  userId: existingUser.id,
                  email: ownerEmail,
                  fullName: existingUser.full_name,
                  purpose: 'verify_email',
                  bypassCooldown: true,
                });

            const nextAfter = resumeSubPayload.requiresPayment ? '/manager?tab=subscription' : '/manager';
            const resumedPayload = {
              business: {
                id: existingEmp.biz_id,
                slug: existingEmp.slug,
                name: existingEmp.name,
                category: existingEmp.category,
                primaryBranchId: existingEmp.primary_branch_id || '',
              },
              subscription: resumeSubPayload,
              requiresEmailVerification: true,
              emailVerified: false,
              resumedRegistration: true,
              registrationStage: 'otp_pending',
              email: ownerEmail,
              cooldownSeconds: 60,
              redirectTo: `/verify-email?email=${encodeURIComponent(ownerEmail)}&next=${encodeURIComponent(nextAfter)}`,
            };

            if (idempotencyKey) {
              const dupRec = await tx
                .prepare(`SELECT id FROM sync_receipts WHERE business_id = ? AND client_tx_id = ? LIMIT 1`)
                .get(existingEmp.biz_id, idempotencyKey);
              if (!dupRec) {
                await tx
                  .prepare(
                    `INSERT INTO sync_receipts (id, business_id, client_tx_id, entity_type, server_entity_id, response_json)
                     VALUES (?, ?, ?, 'business_registration', ?, ?)`
                  )
                  .run(newId('syn'), existingEmp.biz_id, idempotencyKey, existingEmp.biz_id, JSON.stringify(resumedPayload));
              }
            }

            return {
              replayPayload: null as Record<string, unknown> | null,
              responsePayload: resumedPayload,
              deferredNotice: resumeNotice,
              otpRecord: otpRec,
              slug: existingEmp.slug,
            };
          }
        }
        throw new DomainError('An account with this owner email already exists.', 409, 'DUPLICATE_EMAIL');
      }

      const baseSlug = slugify(businessName) || 'hospitality-business';
      const existingSlug = await tx.prepare(`SELECT id FROM businesses WHERE slug = ? LIMIT 1`).get(baseSlug);
      const slug = existingSlug ? `${baseSlug}-${Math.random().toString(36).slice(2, 6)}` : baseSlug;
      const targetStage = enforceEmailOtp ? 'otp_pending' : 'completed';

      await tx
        .prepare(
          `INSERT INTO businesses (id, slug, name, category, currency, tax_rate, service_charge_rate, default_closing_time, timezone, registration_stage)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(businessId, slug, businessName, category, currency, taxRate, serviceChargeRate, defaultClosingTime, timezone, targetStage);

      if (tx.dialect === 'postgres') {
        await tx.prepare(`SELECT set_config('app.current_business_id', ?, true)`).get(businessId);
      }

      await tx
        .prepare(
          `INSERT INTO business_profiles (business_id, logo_url, description, phone, email, website, operating_hours, services_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          businessId,
          logoUrl,
          description,
          phone,
          businessEmail || ownerEmail,
          website,
          operatingHours,
          JSON.stringify(defaultServices)
        );

      for (let i = 0; i < branchCount; i++) {
        const bId = i === 0 ? primaryBranchId : newId('br');
        const bName = i === 0 ? `${city} Main Branch` : `Branch ${i + 1}`;
        const bCode = i === 0 ? 'MAIN-01' : `BR-0${i + 1}`;
        await tx
          .prepare(
            `INSERT INTO branches (id, business_id, name, code, address, city, state, country, phone, timezone, closing_time, is_primary)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            bId,
            businessId,
            bName,
            bCode,
            address,
            city,
            state || city,
            country,
            phone,
            timezone,
            defaultClosingTime,
            i === 0 ? 1 : 0
          );

        // Batch all starter departments per branch into a single SQL INSERT
        const deptPlaceholders = deptSeeds.map(() => `(?, ?, ?, ?, ?, ?)`).join(', ');
        const deptArgs: unknown[] = [];
        for (const [dName, dType] of deptSeeds) {
          deptArgs.push(newId('dept'), businessId, bId, dName, dType, `${dName} operations`);
        }
        await tx
          .prepare(
            `INSERT INTO departments (id, business_id, branch_id, name, type, description)
             VALUES ${deptPlaceholders}`
          )
          .run(...deptArgs);
      }

      await tx
        .prepare(
          `INSERT INTO users (id, email, phone, password_hash, full_name, portal_type, email_verified, email_verified_at)
           VALUES (?, ?, ?, ?, ?, 'ceo', ?, ?)`
        )
        .run(
          ownerUserId,
          ownerEmail,
          ownerPhone,
          newFounderPasswordHash || (await hashPasswordAsync(ownerPassword)),
          ownerName,
          enforceEmailOtp ? 0 : 1,
          enforceEmailOtp ? null : nowIso()
        );

      const profileNow = nowIso();
      await tx
        .prepare(
          `INSERT INTO ceo_birthday_profiles (id, business_id, user_id, date_of_birth, birthday_greetings_enabled, created_at, updated_at)
           VALUES (?, ?, ?, ?, 1, ?, ?)`
        )
        .run(newId('cbp'), businessId, ownerUserId, ownerDateOfBirth, profileNow, profileNow);

      await tx
        .prepare(`UPDATE businesses SET owner_user_id = ?, updated_at = ? WHERE id = ?`)
        .run(ownerUserId, nowIso(), businessId);

      await tx
        .prepare(
          `INSERT INTO employees (id, user_id, business_id, branch_id, department_id, role, employee_code, permissions_json)
           VALUES (?, ?, ?, ?, NULL, 'ceo', 'CEO-001', ?)`
        )
        .run(ownerEmployeeId, ownerUserId, businessId, primaryBranchId, JSON.stringify(ROLE_DEFAULT_PERMISSIONS.ceo));

      await recordAuditLog(tx, {
        businessId,
        branchId: primaryBranchId,
        actorUserId: ownerUserId,
        actorName: ownerName,
        action: 'business_registered',
        entityType: 'business',
        entityId: businessId,
        newValue: { businessName, category, slug, branchCount },
      });

      const subResult = await setupSubscriptionOnBusinessRegistration(tx, {
        businessId,
        businessName,
        planCode: planCode || undefined,
        promoCode: promoCode || undefined,
        activateTrial,
        startMode,
        deferTrialActivation: enforceEmailOtp,
        ownerEmail,
        ownerPhone,
        city,
        actorUserId: ownerUserId,
        actorName: ownerName,
        deferExternalDispatch: true,
      });

      await syncBusinessEmailDirectory(tx, businessId);

      const { deferredNotice, ...publicSub } = subResult;
      const nextAfterVerify = publicSub.requiresPayment ? '/manager?tab=subscription' : '/manager';

      let otpRecord: CreatedOtpRecord | null = null;
      if (enforceEmailOtp) {
        otpRecord = await createEmailOtpRecord(tx, {
          userId: ownerUserId,
          email: ownerEmail,
          fullName: ownerName,
          purpose: 'verify_email',
          bypassCooldown: true,
        });
      }

      const responsePayload = enforceEmailOtp
        ? {
            business: { id: businessId, slug, name: businessName, category, primaryBranchId },
            subscription: publicSub,
            requiresEmailVerification: true,
            emailVerified: false,
            registrationStage: targetStage,
            email: ownerEmail,
            cooldownSeconds: otpRecord!.cooldownSeconds,
            redirectTo: `/verify-email?email=${encodeURIComponent(ownerEmail)}&next=${encodeURIComponent(nextAfterVerify)}`,
          }
        : {
            business: { id: businessId, slug, name: businessName, category, primaryBranchId },
            subscription: publicSub,
            requiresEmailVerification: false,
            emailVerified: true,
            registrationStage: targetStage,
            redirectTo: nextAfterVerify,
          };

      if (idempotencyKey) {
        await tx
          .prepare(
            `INSERT INTO sync_receipts (id, business_id, client_tx_id, entity_type, server_entity_id, response_json)
             VALUES (?, ?, ?, 'business_registration', ?, ?)`
          )
          .run(newId('syn'), businessId, idempotencyKey, businessId, JSON.stringify(responsePayload));
      }

      return {
        replayPayload: null as Record<string, unknown> | null,
        responsePayload,
        deferredNotice,
        otpRecord,
        slug,
      };
    };

    const txOutcome =
      db.dialect === 'postgres'
        ? await withPlatformAdminTransaction('gnv_business_onboarding', runOnboardingTx)
        : await withTransaction(runOnboardingTx);

    if (txOutcome.replayPayload) {
      return NextResponse.json({ ...txOutcome.replayPayload, idempotentReplay: true }, { status: 201 });
    }

    // External HTTP/SMTP dispatches execute strictly AFTER DB transaction commit (zero connection lock)
    const [otpDeliveryOutcome] = await Promise.allSettled([
      txOutcome.otpRecord
        ? deliverIssuedOtpEmail(txOutcome.otpRecord)
        : Promise.resolve<{ deliveryChannel: string; deliveryError?: string } | null>(null),
      txOutcome.deferredNotice
        ? Promise.race([
            deliverDeferredSubscriptionNotice(db, txOutcome.deferredNotice),
            new Promise((resolve) => setTimeout(resolve, 4500)),
          ])
        : Promise.resolve(),
    ]);

    const otpDeliveryFailed = Boolean(
      txOutcome.otpRecord &&
        (otpDeliveryOutcome.status === 'rejected' || otpDeliveryOutcome.value?.deliveryError)
    );
    if (otpDeliveryFailed && txOutcome.otpRecord) {
      const reason =
        otpDeliveryOutcome.status === 'rejected'
          ? 'Email dispatch exception'
          : otpDeliveryOutcome.value?.deliveryError || 'Email provider rejected message';
      console.error('[Business Register OTP Delivery Error]', { reason });
      try {
        await invalidateEmailOtpById(db, txOutcome.otpRecord.otpId);
      } catch {
        // Non-fatal: DB transaction already committed cleanly
      }
    }

    if (enforceEmailOtp) {
      const payload = { ...txOutcome.responsePayload } as Record<string, unknown>;
      if (otpDeliveryFailed && typeof payload.redirectTo === 'string') {
        payload.emailDeliveryWarning =
          'We could not deliver your verification email yet. Tap Resend Code on the next screen.';
        payload.redirectTo = `${payload.redirectTo}&delivery=failed`;
      }
      return NextResponse.json(payload, { status: 201 });
    }

    const session = await createUserSession({
      userId: ownerUserId,
      businessId,
      branchId: primaryBranchId,
      deviceInfo: req.headers.get('user-agent') || '',
      ipAddress: ip,
    });

    const res = NextResponse.json(txOutcome.responsePayload, { status: 201 });
    res.cookies.set(SESSION_COOKIE_NAME, session.signedCookie, sessionCookieOptions(req));
    return res;
  } catch (err) {
    return handleApiError(err);
  }
}
