# HOSPITALITY OS — FINAL PRODUCTION DEPLOYMENT READINESS AUDIT

- **Audit Date:** 2026-12-28 (UTC+01:00)
- **Target Domain:** `https://www.hospitalityos.ng`
- **Vercel Project:** `gnv-hospitality-os`
- **Supabase Project Reference:** `jrrkaausdithhswlwbtt` (`PostgreSQL 17.12`)
- **Git Branch / HEAD Commit:** `main` @ `5390befdca1f887971c231a401450edbb243ba02` (+ uncommitted local changes)
**Live Vercel Production Deployment:** `https://gnv-hospitality-671j1l3y8-asogwastephenweb-5403.vercel.app` (`dpl_7wQLCAx7nUwVVKacnGXeMyKYbrU5`, `● Ready`)

---

## 1. Overall Deployment Decision

**`BLOCKED`** *(for deploying the current local workspace state to production right now)*

### Why Deployment of Current Local Code Is `BLOCKED`
1. **Hard Schema Gate Outage Risk (`VERIFIED FAIL`):** Uncommitted changes in [src/lib/db/client.ts](../src/lib/db/client.ts) add `{ migration: '032', table: 'notifications', policy: 'customer_self_notifications_insert' }` to `REQUIRED_POLICIES_025_TO_032` and hard-enforce `isRestrictedPgRoleEnforced()` in production Vercel runtimes. Read-only inspection of live production Supabase confirms **Migration `032` has NOT been applied** (`0` matching policies on `public.notifications`), and running the local `evaluatePgReadiness()` against live production `hos_app_pool` failed with `SCHEMA_READINESS_VIOLATION: Missing required security policy customer_self_notifications_insert on public.notifications (Migration 032)`. Deploying current local code before applying Migration `032` in Supabase will fail closed in production.
2. **Production Owner Governance & Live Onboarding Unverified:** Live `public.users` contains `0` `root_admin` accounts (`usr_gnv_superadmin` and `usr_gnv_support` only), and live authenticated customer onboarding/OTP/password-reset/business-registration flows remain unverified. *(Isolated PG `17.12` Migration `032` parity, `55/55` test files / `311/311` tests, and automated DR tooling/docs are all verified locally.)*

---

## 2. What Has Already Been Completed Successfully

- **Production Database Baseline Through Migration `031` (`VERIFIED PASS`):**
  - Read-only inspection of live Supabase (`jrrkaausdithhswlwbtt`, `PostgreSQL 17.12`) confirms `124 / 124` `public` tables have `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY`, `0` policies targeting `{public}`, and archived test businesses (`biz_e0e51d73e236434c` — `GNV WORLDWIDE HOTEL` and `biz_14f229437b414bbf` — `GNV WORLDWIDE LIMITED`) remain `status = 'archived'` and `is_marketplace_published = 0`.
- **Archived Business Isolation Live on `https://www.hospitalityos.ng` (`VERIFIED PASS`):**
  - Uncached requests to `/`, `/explore`, `/api/customer/marketplace`, `/api/public/businesses/gnv-worldwide-hotel` (`HTTP 404`), and `/api/public/businesses/gnv-worldwide-limited` (`HTTP 404`) confirm neither archived business is publicly discoverable or leaked.
- **2027 Branding & Core Build Integrity (`VERIFIED PASS`):**
  - Release commit `5390bef` is live on `https://www.hospitalityos.ng` with `308` canonical redirect from apex `https://hospitalityos.ng/`, `/api/health` returning `200`, protected admin/cron routes returning `401`, invalid Paystack/Resend webhooks rejected (`401`), and `unsupported` Flutterwave webhook routes returning `400`.
  - Current uncommitted local code compiles cleanly under `npm run typecheck` (`exit 0`), `npm run build` (`exit 0`, `145/145` routes), and `git diff --check` (`exit 0`), and adds targeted improvements:
    - [032_scope_customer_notification_inserts.sql](../supabase/migrations/032_scope_customer_notification_inserts.sql): Scopes `customer_self_notifications_insert` strictly to the authenticated customer's own `user_id` and linked `orders`/`reservations`/`customer_folios` tenant records.
    - [src/lib/auth/otp.ts](../src/lib/auth/otp.ts) & [src/app/api/auth/reset-password/route.ts](../src/app/api/auth/reset-password/route.ts): Invalidates undelivered OTPs so users aren't locked behind failed sends; redacts OTP delivery logs.
    - [src/lib/email/mailer.ts](../src/lib/email/mailer.ts): Fixes Resend verified-sender fallback (`@send.gnvworldwide.com`) and stops logging sensitive email content/details on failures.
    - [src/lib/email/centre.ts](../src/lib/email/centre.ts) & [tests/email-centre-transaction-context.test.ts](../tests/email-centre-transaction-context.test.ts): Enforces strict `platform`/`tenant` `rlsContext` (`EMAIL_CONTEXT_REQUIRED` / `PLATFORM_CONTEXT_REQUIRED`) across all email centre operations (`10/10` tests pass).
    - [src/lib/db/client.ts](../src/lib/db/client.ts): Adds Supavisor port `6543` + `hos_app_pool.<ref>` URL validation (`validateRestrictedRuntimeDatabaseUrl`), `SET ROLE` / table-ownership checks in `inspectPgRuntimeRole`, and auto-enforces restricted DB mode when `NODE_ENV=production && VERCEL`.
    - [scripts/secure-production-backup.mjs](../scripts/secure-production-backup.mjs) & [scripts/secure-production-restore.mjs](../scripts/secure-production-restore.mjs): Automated AES-256-GCM backup creation plus isolated PostgreSQL `17.12` UTF-8 restoration, `HOSSTOR1` verification/extraction, least-privilege role/grant recovery (`028`–`031`), and repeatable DR verification ([BACKUP_AND_DISASTER_RECOVERY.md](./BACKUP_AND_DISASTER_RECOVERY.md)).

---

## 3. What Is Still Outstanding

1. **Apply Migration `032` to Production Supabase** *(isolated PG `17.12` parity verified cleanly in `tests/migration-032-parity.test.ts`; live execution awaits explicit owner approval)*.
2. **Resolve Uncommitted Local Changes (`15` non-gitignore entries + helpers/docs + `tsconfig.tsbuildinfo`):**
   - Modified (`10` + `tsconfig.tsbuildinfo` + `vitest.config.ts` + docs): `src/app/api/auth/reset-password/route.ts`, `src/lib/auth/otp.ts`, `src/lib/db/client.ts`, `src/lib/email/centre.ts`, `src/lib/email/mailer.ts`, `tests/email-otp-auth.test.ts`, `tests/final-blocker-remediation.test.ts`, `tests/hos-app-pool-runtime.test.ts`, `tests/official-contact-and-email.test.ts`, `tests/pg-schema-029-readiness.test.ts`, `tests/security-defect-remediation.test.ts`, `vitest.config.ts`, `docs/BACKUP_AND_DISASTER_RECOVERY.md`, `tsconfig.tsbuildinfo`.
   - Untracked (`9` + docs/helpers): `supabase/migrations/032_scope_customer_notification_inserts.sql`, `scripts/secure-production-backup.mjs`, `scripts/secure-production-restore.mjs`, `tests/backup-disaster-recovery.test.ts`, `tests/email-centre-transaction-context.test.ts`, `tests/migration-032-parity.test.ts`, `tests/helpers/pg17-harness.ts`, `production-cutover-025-029-runbook.md`, `production-migration-runbook.md`, `production-preflight-readonly.sql`, `docs/FINAL-PRODUCTION-READINESS-REPORT.md`.
3. **Bootstrap Production Root Admin (`platform_role = 'root_admin'`)** via `scripts/bootstrap-root-admin.mjs` (`ALLOW_ROOT_ADMIN_BOOTSTRAP=true` temporarily), enrol TOTP + save offline recovery codes, test login & revocation, and immediately disable bootstrap permission.
4. **Verify Live Customer Onboarding & Email Delivery** using an owner-approved test account (OTP email, customer registration, login, password reset, trial business registration, and clean-up of test data if authorized).
5. **Complete Remaining Off-Site DR & Storage Re-Upload Operational Items:** Replicate `2026-12-28T09-44-12Z` encrypted archives off-site to Google Drive, copy recovery keys to external password vault/KMS, confirm Supabase Dashboard PITR/daily backup status, and keep Supabase Storage bucket re-upload credentials strictly outside automated test tooling.
6. **Align Vercel Preview & Local `.env` Hygiene:** Remove legacy `PAYSTACK_SECRET_KEY` and old DB URL from Vercel `Preview`; align local `.env` `NEXT_PUBLIC_APP_URL` and clean up `PAYSTACK_SECRET_KEY` if local runtime testing uses production Supabase.

---

## 4. Audit Findings & Verification Matrix

| Area & Check | Status | Severity | Evidence / Notes |
| --- | --- | --- | --- |
| **Application Integrity — Multi-portal architecture, RBAC, restaurant-only flow** | **VERIFIED PASS** | — | Inspected [register/route.ts](../src/app/api/businesses/register/route.ts) (`category === 'Restaurants'` seeds Kitchen/Bar only, no mandatory rooms) and [b/[slug]/page.tsx](../src/app/b/%5Bslug%5D/page.tsx) (gracefully handles 0 hotel rooms). Verified all portal routes compile (`145/145` routes in `next build`). |
| **Application Integrity — Live `032` Readiness Gate Compatibility** | **VERIFIED FAIL** | **Critical** | Uncommitted [client.ts](../src/lib/db/client.ts) rejects live production DB because `policy:032:notifications.customer_self_notifications_insert` does not exist in Supabase yet. |
| **Application Integrity — Live Email OTP, Login & Customer Onboarding E2E** | **NOT VERIFIED** | **High** | Mocked Vitest email/OTP tests pass (`tests/email-otp-auth.test.ts`), but live SMTP/Resend OTP delivery, password reset, and live business registration on `www.hospitalityos.ng` were not executed. |
| **Database & Security — Migrations `001`–`031` RLS & `FORCE RLS`** | **VERIFIED PASS** | — | Live Supabase PG `17.12` query confirmed `124 / 124` tables with `rls = true` and `force_rls = true`; `0` `{public}` policies. |
| **Database & Security — Migration `032` Isolated PG `17.12` Parity** | **VERIFIED PASS** *(Isolated PG 17.12)* | — | [migration-032-parity.test.ts](../tests/migration-032-parity.test.ts) reproduces `001`–`031` in UTF-8 PG `17.12`, applies `032` cleanly once (duplicate fails `42710` as intended), passes `evaluatePgReadiness() == true` via `hos_app_pool`, allows self/order/reservation/folio customer inserts, blocks cross-user/cross-tenant/role-spoof/anon/bare-pool access, preserves tenant/admin & `trg_notifications_recipient_fields_guard` workflows, and proves `FORCE RLS`. |
| **Database & Security — Migration `032` Live Production Execution** | **VERIFIED FAIL** *(Not Yet Applied)* | **Critical** | `032_scope_customer_notification_inserts.sql` has not yet been applied in production (`0` policies). Customer `INSERT INTO notifications` inside `withCustomerTransaction` remains blocked under live `031` until authorized production cutover applies `032`. |
| **Database & Security — Root Admin Bootstrap (`platform_role = 'root_admin'`)** | **VERIFIED FAIL** | **High** | `SELECT COUNT(*) FROM public.users WHERE platform_role='root_admin'` on production returned `0`. Level 1 governance account does not exist yet. |
| **Database & Security — Archived Business Restrictions** | **VERIFIED PASS** | — | `biz_e0e51d73e236434c` & `biz_14f229437b414bbf` remain `archived` / unpublished in DB; uncached `/`, `/explore`, `/api/customer/marketplace`, and `/api/public/businesses/[slug]` returned `404` / zero archived data. |
| **Database & Security — Restricted Runtime Role Verification on Live Serverless** | **NOT VERIFIED** | **Medium** | Vercel Production env names include `DATABASE_URL` & `ENFORCE_RESTRICTED_DB_ROLE`, live `/api/health` returns `200`, and local `hos_app_pool.<ref>` connection passed `031` checks (failing only `032`), but authenticated `GET /api/super-admin/health` runtime `databaseRole` output was not checked. |
| **Payments & Subscriptions — Paystack Architecture, Tenant Separation & Idempotency** | **VERIFIED PASS** *(Code & Live Signature Reject)* | — | Inspected [payments webhook](../src/app/api/webhooks/payments/%5Bprovider%5D/route.ts), [subscription webhook](../src/app/api/webhooks/subscription/%5Bprovider%5D/route.ts), [business-config.ts](../src/lib/payments/business-config.ts), and [subscriptions.ts](../src/lib/saas/subscriptions.ts): strict `scope` separation, per-business encrypted keys, `payment_webhook_events` deduplication, and `admin_status_locked`/`archived`/`suspended` non-reactivation guard verified. Live unauthenticated webhook requests failed closed (`401`). |
| **Payments & Subscriptions — Flutterwave Integration** | **NOT APPLICABLE** | — | Flutterwave is intentionally disabled/unsupported (`GatewayProviderId = 'paystack'`; `/api/webhooks/payments/flutterwave` returns `HTTP 400`). |
| **Payments & Subscriptions — Live `charge.success` / Paid Renewal Settlement** | **NOT VERIFIED** | **Low** | Live paid webhook settlement and real charges were intentionally not executed per audit rules. |
| **Infrastructure — Domain, HTTPS, Security Headers, Crons & Storage** | **VERIFIED PASS** | — | `hospitalityos.ng` `308` -> `https://www.hospitalityos.ng` (`200`, HSTS + nonce CSP). Vercel Production has `RESEND_WEBHOOK_SECRET`, `LICENCE_SIGNING_SECRET`, `LICENCE_SIGNING_SECRET_PREVIOUS`, `ENFORCE_RESTRICTED_DB_ROLE`, and `PAYSTACK_SECRET_KEY` removed. `vercel.json` schedules 6 daily crons including `/api/cron/refund-recovery`. |
| **Infrastructure — Vercel Preview & Local `.env` Config Parity** | **VERIFIED FAIL** | **Medium** | Vercel `Preview` still lists `PAYSTACK_SECRET_KEY` and older env settings (`9d ago`). Local `.env` uses `postgres.*` `DATABASE_URL`, `NEXT_PUBLIC_APP_URL="https://hospitalityos.ng"`, `RESEND_HOSPITALITYOS_VERIFIED="false"`, and legacy `PAYSTACK_SECRET_KEY`. |
| **Backup & DR — Fresh `2026-12-28` Encrypted Backups Created** | **VERIFIED PASS** | — | Manifests confirm `hos-db-current-prod-2026-12-28T09-44-12Z.dump.enc` (`1,223,372` B, AES-256-GCM) and `hos-storage-current-prod-2026-12-28T09-44-12Z.bundle.enc` (`302,184` B, `5` objects, `3` buckets) created with keys separated in `%USERPROFILE%\.hospitality-os-keys`. |
| **Backup & DR — Automated Restore Tooling, Privilege Recovery & Runbook** | **VERIFIED PASS** *(Off-Site Copy Pending)* | **Low** | [secure-production-restore.mjs](../scripts/secure-production-restore.mjs), [BACKUP_AND_DISASTER_RECOVERY.md](./BACKUP_AND_DISASTER_RECOVERY.md), and [backup-disaster-recovery.test.ts](../tests/backup-disaster-recovery.test.ts) (`6/6` tests) implement and verify GCM/SHA-256 checks, UTF-8 PG `17.12` `--schema=public` restore (`124` tables, `1,381` rows), `HOSSTOR1` extraction (`5/5` objects), reviewed `028`–`031` privilege recovery, and `hos_app_pool` role-switch verification. |
| **Backup & DR — `2026-12-28` Off-Site Google Drive Replication** | **VERIFIED PASS** | — | Read-only verification via `gdrive` CLI (`hospitalityos.ng@gmail.com`) located all 4 uploaded Dec 28 files (`Copy of hos-db-current-prod-2026-12-28T09-44-12Z.*` & `Copy of hos-storage-current-prod-2026-12-28T09-44-12Z.*`), downloaded fresh copies to `C:\Backups\verify-google-drive-2026-12-28`, matched exact SHA-256 checksums (`6283342e...` and `01e980c1...`) + manifest JSON readability (`847` B & `2,680` B), and confirmed all 4 Dec 26 backups remain untouched. |
| **Backup & DR — Vault Key Custody & Supabase Dashboard PITR** | **NOT VERIFIED / PENDING** | **Medium** | Zero `.key` files exist in backups, Google Drive, or the repository, but both `2026-12-28` keys still reside only on local disk (`%USERPROFILE%\.hospitality-os-keys`, not yet stored in an external KMS/password vault), and Supabase Dashboard PITR/retention remains unconfirmed. |
| **Testing — `git diff --check`, `npm run typecheck`, `npm run build`** | **VERIFIED PASS** | — | All three exited `0` (`145/145` routes built cleanly). *(Note: `next build` logged expected DB advisories when reading `.env`.)* |
| **Testing — `npm test` (`vitest run`)** | **VERIFIED PASS** | — | **55/55 test files passed**, **311/311 tests passed**, 0 failed, 0 skipped (`exit 0`) including PostgreSQL `17.12` Migration `032` parity and DR failure-mode tests. |

---

## 5. Database Migration Verification Status

- **Local Migration Files Present:** `001` through `032` (`32` SQL files).
- **Production Verified Applied:** `001` through `031` (`124` public tables, `124/124` RLS + `FORCE RLS`, `0` `{public}` policies).
- **Production Pending / Missing:** `032_scope_customer_notification_inserts.sql` (`0` matching policies on `public.notifications`). Isolated PG `17.12` parity verification **PASSED** (`tests/migration-032-parity.test.ts`); **do NOT push/deploy current local [client.ts](../src/lib/db/client.ts) until `032` is applied to production via `DIRECT_URL` with owner approval.**

---

## 6. Vercel & Environment Verification Status

- **Vercel Production (`gnv-hospitality-os`, `dub1` region):** Deployed `dpl_7wQLCAx7nUwVVKacnGXeMyKYbrU5` (`● Ready`). Required secret names verified via `vercel env ls`: `DATABASE_URL`, `DIRECT_URL`, `ENFORCE_RESTRICTED_DB_ROLE`, `AUTH_SECRET`, `PAYMENT_ENCRYPTION_KEY`, `LICENCE_SIGNING_SECRET`, `LICENCE_SIGNING_SECRET_PREVIOUS`, `CRON_SECRET`, `NEXT_PUBLIC_APP_URL`, `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `GNV_PAYSTACK_PUBLIC_KEY`, `GNV_PAYSTACK_SECRET_KEY`, `GNV_PAYSTACK_WEBHOOK_SECRET`, `RESEND_API_KEY`, `RESEND_WEBHOOK_SECRET`, `EMAIL_FROM`, `SMTP_*`, `GNV_BANK_*`, `*_STORAGE_BUCKET`. Legacy `PAYSTACK_SECRET_KEY` is absent in `Production` (`VERIFIED PASS`), but still present in `Preview` (`VERIFIED FAIL`).
- **Node Engine Version:** `26.x` on Vercel (`package.json` cleanly targets Next `15.3.3` / React `19.1.0`).

---

## 7. Payment and Webhook Verification Status

- **Supported Gateway:** Paystack only (`pk_live_` / `sk_live_` configured for GNV platform subscriptions; tenant gateways encrypted via AES-256-GCM in `payment_provider_configs`).
- **Flutterwave:** Removed/disabled at adapter and webhook layers (`HTTP 400`).
- **Ownership & Security Controls (`VERIFIED PASS` in code + unauthenticated live rejection):**
  - Customer checkout webhook (`/api/webhooks/payments/paystack`) blocks `scope === 'gnv_subscription'`, verifies HMAC against the specific tenant's decrypted secret, cross-checks order/reservation ownership inside `withTenantTransaction`, and deduplicates via `payment_webhook_events`.
  - Platform subscription webhook (`/api/webhooks/subscription/paystack`) blocks `scope === 'business_customer'`, verifies HMAC against GNV credentials, validates paid amount/currency invariants, deduplicates, and preserves `archived`/`suspended`/`admin_status_locked` business states.

---

## 8. Backup and Recovery Status *(Verified 2026-12-28)*

- **Target Archives (`2026-12-28T09-44-12Z`):** Created by [scripts/secure-production-backup.mjs](../scripts/secure-production-backup.mjs) in `C:\Backups\hospitality-os\`, with separate keys in `%USERPROFILE%\.hospitality-os-keys\`:
  - **Database Archive:** `hos-db-current-prod-2026-12-28T09-44-12Z.dump.enc` (`1,223,372` bytes). Ciphertext SHA-256 (`6283342e773975cd2fa441e27e717fb055c92c67210f0401ff92705c75b1c64f`), AES-256-GCM auth tag, plaintext size (`1,223,372` bytes), plaintext SHA-256 (`bfa38610b0a3775cdc80c542f846d308eff2eaed01acf38387855ca017723c92`), and key availability/format (32-byte hex, contents unexposed) **verified PASS**.
  - **Storage Archive:** `hos-storage-current-prod-2026-12-28T09-44-12Z.bundle.enc` (`302,184` bytes). Ciphertext SHA-256 (`01e980c17f557912d55ca39df60ac02db09d6fce7ad694f36bc6888f7243e8d6`), AES-256-GCM auth tag, plaintext size (`302,184` bytes), plaintext SHA-256 (`d5a96db070c35a88848bc5f1bc9473f70f09c3067ce45328c64764c3cee28449`), and key availability/format (32-byte hex, contents unexposed) **verified PASS**.
- **Isolated PostgreSQL `17.12` Database Restore Drill (`VERIFIED PASS` & REPEATABLE with `--schema=public` + `UTF8`):**
  - **Environment Identified:** PostgreSQL `17.12` client tools (`C:\Program Files\PostgreSQL\17\bin\pg_restore.exe` / `psql.exe` `17.12`) paired with an isolated ephemeral PostgreSQL `17.12` server (`postgres (PostgreSQL) 17.12` via `@embedded-postgres/windows-x64` under `runas.exe /trustlevel:0x20000` on an ephemeral `127.0.0.1` port). Never connected to production Supabase.
  - **TOC Scope (`pg_restore --list`):** `1,874` TOC items across `public` (`714`), `auth` (`182`), `storage` (`77`), `realtime` (`56`), `extensions` (`10`), `graphql_public` (`1`), and `pgbouncer` (`1`).
  - **Restore Execution:** Restored twice cleanly (`dr_public_schema` and `dr_public_repeat`, both `exit 0`, zero stderr errors) using `pg_restore --no-owner --no-privileges --schema=public --exit-on-error` into isolated `ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C' TEMPLATE template0` databases pre-provisioned with baseline Supabase roles (`anon`, `authenticated`, `service_role`, `hospitality_rls_enforced`, `hos_app_pool`) and `auth.uid()`/`auth.role()` stubs.
  - **Verified Restored Schema & Constraints (`public`):** `124/124` tables restored, `124/124` `ENABLE ROW LEVEL SECURITY`, `124/124` `FORCE ROW LEVEL SECURITY`, `367` indexes, `124` primary keys, `431` foreign keys, `68` unique constraints, `166` check constraints, `183` RLS policies (`0` targeting `{public}`), `8` non-internal triggers, and `32` functions. Confirmed `0` `customer_self_notifications_insert` policies (matching pre-`032` baseline `031`).
  - **Verified Restored Data Counts:** `1,381` total rows across `56` populated `public` tables (`68` empty), including `businesses = 2` (both `biz_e0e51d73e236434c` & `biz_14f229437b414bbf` preserved as `status = 'archived'`, `is_marketplace_published = 0`), `branches = 3`, `departments = 9`, `users = 10` (`root_admins = 0`, `super_admins = 1`), `platform_staff_profiles = 2`, `employees = 6`, `subscriptions = 2`, `subscription_invoices = 6`, `subscription_payments = 5`, `licences = 2`, `audit_logs = 95`, `notifications = 32`, `orders = 2`, `payments = 1`, `folio_charges = 4`, `global_food_catalogue = 249`, `email_webhook_events = 654`, `support_sla_policies = 10`, `platform_roles = 6`, `subscription_plans = 4`.
- **`HOSSTOR1` Storage Extraction Verification (`VERIFIED PASS` & REPEATABLE):**
  - Parsed decrypted `HOSSTOR1` stream (`0` trailing bytes, valid `end` frame `objectCount: 5`), safely extracted all objects to an isolated temporary directory (immediately wiped in `finally`), and verified `5/5` paths, byte sizes, content types, and SHA-256 digests against `hos-storage-current-prod-2026-12-28T09-44-12Z.manifest.json` (`business-assets-public`: `3`, `private-docs`: `2`, `guest-ids-private`: `0`).
- **Automated Tooling & Remaining Operational Gaps:**
  1. **Automated CLI Recovery & Privilege Restoration (`IMPLEMENTED & VERIFIED`):** [scripts/secure-production-restore.mjs](../scripts/secure-production-restore.mjs) (`--confirm-recovery`) performs full checksum/GCM validation, TOC inspection, isolated UTF-8 PG `17.12` `--schema=public` restoration, least-privilege role/grant/append-only restoration from reviewed Migrations `028`–`031`, post-restore verification (`124/124` RLS + `FORCE RLS`, `hos_app_pool` `SET LOCAL ROLE hospitality_rls_enforced`), and `HOSSTOR1` extraction + cleanup. Covered by `6/6` automated tests in [tests/backup-disaster-recovery.test.ts](../tests/backup-disaster-recovery.test.ts).
  2. **Runbook Updated (`IMPLEMENTED`):** [BACKUP_AND_DISASTER_RECOVERY.md](./BACKUP_AND_DISASTER_RECOVERY.md) now documents `001`–`032` migrations, `UTF8` + `--schema=public` invariants, post-restore privilege recovery, `HOSSTOR1` verification, recovery failure responses, and quarterly drill responsibilities.
  3. **Off-Site Google Drive Replication (`VERIFIED PASS` — December 28 Download & Hash Check Complete):**
     - **Google Drive Account & Folder:** Verified read-only via Antigravity `gdrive` plugin CLI (`hospitalityos.ng@gmail.com`) in Drive folder `11VR4ovYP1HNCJAYi-7ZvC-LLAbJOv-UN`.
     - **Four Dec 28 Files Downloaded & Verified (`C:\Backups\verify-google-drive-2026-12-28\`):**
       - `Copy of hos-db-current-prod-2026-12-28T09-44-12Z.dump.enc` (`1,223,372` B): Downloaded SHA-256 = `6283342e773975cd2fa441e27e717fb055c92c67210f0401ff92705c75b1c64f` (**EXACT MATCH**).
       - `Copy of hos-db-current-prod-2026-12-28T09-44-12Z.manifest.json` (`847` B): Readable JSON (`projectRef: jrrkaausdithhswlwbtt`, `backupType: current-production-database`, **PASS**).
       - `Copy of hos-storage-current-prod-2026-12-28T09-44-12Z.bundle.enc` (`302,184` B): Downloaded SHA-256 = `01e980c17f557912d55ca39df60ac02db09d6fce7ad694f36bc6888f7243e8d6` (**EXACT MATCH**).
       - `Copy of hos-storage-current-prod-2026-12-28T09-44-12Z.manifest.json` (`2,680` B): Readable JSON (`projectRef: jrrkaausdithhswlwbtt`, `objectCount: 5`, **PASS**).
     - **Original Dec 26 Backups Untouched (`PASS`):** Both remote Drive (`modifiedTime: 2026-12-26T07:42:09Z–13Z`, sizes `1,041,993` / `3,717` / `404,362` / `2,871`) and local `C:\Backups\hospitality-os` + `C:\Backups\verify-google-drive` Dec 26 files remain completely untouched.
     - **Key Custody Separation (`VERIFIED PASS` locally, `PENDING` Vault Migration):** Zero `.key` files exist inside Google Drive, `C:\Backups\`, or the repository; both `hos-db-current-prod-2026-12-28T09-44-12Z.key` and `hos-storage-current-prod-2026-12-28T09-44-12Z.key` reside solely in `%USERPROFILE%\.hospitality-os-keys\` (`65` bytes each) and have not yet been copied into an external password manager / KMS.
  4. **Supabase Backup & PITR Dashboard Verification Checklist (`NOT VERIFIED`):** Requires signed-in inspection of `jrrkaausdithhswlwbtt` in **Supabase Dashboard -> Project Settings -> Billing / Database -> Backups**: confirm active plan tier (Free vs Pro + PITR add-on), whether **Point-in-Time Recovery (PITR)** is enabled (`WAL` archiving active + earliest/latest recoverable timestamp), automated daily backup health/timestamp, and configured retention window.
  - **Repeatability Verdict:** Encrypted verification, `HOSSTOR1` extraction (`5/5` objects), isolated UTF-8 PostgreSQL `17.12` `public` restoration (`124` tables, `1,381` rows), and reviewed role/grant recovery (`hos_app_pool` / `hospitality_rls_enforced`) are **VERIFIED AUTOMATED AND REPEATABLE** via [scripts/secure-production-restore.mjs](../scripts/secure-production-restore.mjs).

---

## 9. Test Results and Build Results

| Command | Result | Details |
| --- | --- | --- |
| `git diff --check` | `VERIFIED PASS` (`exit 0`) | Clean (`0` conflict markers or whitespace errors; standard CRLF notices). |
| `npm run typecheck` | `VERIFIED PASS` (`exit 0`) | `tsc --noEmit` completed with `0` errors. *(Updates git-tracked `tsconfig.tsbuildinfo`.)* |
| `npm run build` | `VERIFIED PASS` (`exit 0`) | `next build` compiled & built `145/145` routes; logged expected `.env` advisories (`postgres` role & missing `032`). |
| `npm test` (`vitest run`) | `VERIFIED PASS` (`exit 0`) | **55/55 test files**, **311/311 tests** passed (`0` failed, `0` skipped) including [migration-032-parity.test.ts](../tests/migration-032-parity.test.ts) & [backup-disaster-recovery.test.ts](../tests/backup-disaster-recovery.test.ts). |
| `scripts/secure-production-restore.mjs` (`2026-12-28` archive CLI run) | `VERIFIED PASS` (`ISOLATED_RECOVERY_PASS`) | Isolated UTF-8 PG `17.12` `--schema=public` restore + `028`–`031` privilege recovery + `HOSSTOR1` (`5/5` objects): `124` tables, `1,381` rows, `124/124` RLS + `FORCE RLS`, `hos_app_pool` `roleSwitchVerified = true`. |
| Live `evaluatePgReadiness()` via `hos_app_pool` | `VERIFIED FAIL` (`exit 1`) | Confirmed live Supabase fails `policy:032:notifications.customer_self_notifications_insert`. |

---

## 10. Priority-Ordered Actions Required Before Deployment

1. **Store Dec 28 Recovery Keys in Vault/KMS & Confirm Supabase PITR:** Google Drive replication of all four `2026-12-28` files is verified **PASS**; remaining DR items are storing both recovery keys in an external KMS/password manager and confirming Supabase Dashboard PITR/daily snapshots.
2. **Apply Migration `032` to Production Supabase (`DIRECT_URL`, `ON_ERROR_STOP=1`):** Verify `customer_self_notifications_insert` exists and `evaluatePgReadiness()` returns `ready: true` via `hos_app_pool` *(isolated PG `17.12` parity already verified PASS)*.
3. **Commit Reviewed Application & Migration Changes, Push to `main`, and Deploy to Vercel:** Ensure `tsconfig.tsbuildinfo` is cleanly excluded/restored and local uncommitted fixes (`032`, `otp.ts`, `mailer.ts`, `centre.ts`, `client.ts`, DR tooling/docs, tests) are committed and deployed together, keeping `vercel.json` and `Production` env intact; clean up legacy `PAYSTACK_SECRET_KEY` / outdated DB URL in Vercel `Preview` and local `.env`.
4. **Bootstrap Production Root Admin (`root_admin`) Safely:** Run `scripts/bootstrap-root-admin.mjs` with `ALLOW_ROOT_ADMIN_BOOTSTRAP=true` for the owner account, verify TOTP MFA enrollment, recovery codes, login, and session revocation, verify public registration cannot elevate to `root_admin`, and immediately unset `ALLOW_ROOT_ADMIN_BOOTSTRAP`.
5. **Execute Controlled Live Onboarding & Health Sign-Off:** Using one owner-approved test account, verify live OTP delivery, email verification, customer login, password reset, trial business registration, and authenticated `GET /api/super-admin/health` (`restrictedRuntimeCompliant === true`, `verdict === "GO"`) — then remove test account data if authorized.
