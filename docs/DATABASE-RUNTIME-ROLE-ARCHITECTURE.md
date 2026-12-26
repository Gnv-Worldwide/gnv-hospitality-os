# Dedicated `NOBYPASSRLS` Runtime Database Architecture (`hos_app_pool`)

This document specifies the least-privilege PostgreSQL runtime connection architecture for **HOSPITALITY OS** (`gnv-hospitality-os`), removing reliance on the privileged `postgres` (`BYPASSRLS`) role during normal application execution.

---

## 1. Role Hierarchy & Security Properties

| Role | Attributes | Table Ownership | Purpose |
| --- | --- | --- | --- |
| `postgres` (migrations only) | `SUPERUSER`, `BYPASSRLS` | Owns schema/migrations via `DIRECT_URL` | Out-of-band DDL migrations & DBA administration ONLY |
| `hos_app_pool` (runtime pool) | `LOGIN`, `NOSUPERUSER`, `NOCREATEDB`, `NOCREATEROLE`, `NOINHERIT`, `NOBYPASSRLS`, `NOREPLICATION` | None | Default `DATABASE_URL` pooler connection for Vercel serverless / Next.js runtime |
| `hospitality_rls_enforced` | `NOLOGIN`, `NOSUPERUSER`, `NOBYPASSRLS`, `NOINHERIT` | None | Transaction-scoped RLS execution target activated via `SET LOCAL ROLE hospitality_rls_enforced` |

Why `NOINHERIT` on `hos_app_pool`:
- Outside an explicit transaction (`withTenantTransaction`, `withPlatformAdminTransaction`, `withCustomerTransaction`, `withRiderTransaction`), the pooled session remains strictly `current_user = 'hos_app_pool'`.
- `hos_app_pool` cannot read or mutate tenant, auth (`users`, `sessions`, `email_otp_codes`), financial, PII, or audit tables directly.
- Inside a transaction wrapper, PostgreSQL executes `SET LOCAL ROLE hospitality_rls_enforced` paired with transaction-local `set_config(..., ..., true)`, which resets automatically on `COMMIT` or `ROLLBACK` before the connection returns to the Supavisor pool.

---

## 2. Environment Variable Separation (`DATABASE_URL` vs `DIRECT_URL`)

| Variable | Recommended Supabase Endpoint | PostgreSQL Role | Used By |
| --- | --- | --- | --- |
| `DATABASE_URL` | Supavisor **Transaction Pooler** (`aws-0-<region>.pooler.supabase.com:6543`, `?pgbouncer=true&sslmode=require`) | `hos_app_pool` | Next.js / Vercel Serverless Runtime (`getPgPool()`, all API routes, cron routes, webhooks) |
| `DIRECT_URL` | Direct Postgres (`db.<project-ref>.supabase.co:5432`, `?sslmode=require`) or DBA session | `postgres` (DBA CLI / CI only, NOT exposed to runtime queries) | Manual DBA migrations (`psql -v ON_ERROR_STOP=1 -f supabase/migrations/029_...sql`), backups (`pg_dump`), preflight audits |
| `ENFORCE_RESTRICTED_DB_ROLE` | `"true"` | — | Runtime fail-closed guard refusing startup if `DATABASE_URL` connects as `postgres`, `SUPERUSER`, or `BYPASSRLS` |

### Transaction Pooling Notes (Supavisor Port `6543`)
- All tenant, platform, customer, and rider contexts use transaction-local settings (`SET LOCAL ROLE` + `set_config(..., ..., true)`), which are 100% compatible with Supavisor transaction pooling on port `6543`.
- No session-level `SET` variables, prepared statement leaks, or open long transactions across external HTTP calls (`Paystack`, `Resend`, `Supabase Storage`).
- Runtime application code never executes DDL (`CREATE/ALTER/DROP`) automatically on Vercel cold start when migrations `001`–`029` are already applied.

---

## 3. Pre-Authentication & Restricted Operations Boundary

Strict `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY` is enforced on `public.users`, `public.sessions`, and `public.email_otp_codes`.
Pre-auth and token-based operations run exclusively through narrowly scoped PostgreSQL `SECURITY DEFINER` functions in `Migration 029` (`SET search_path = pg_catalog`, `public.*` table-qualified, `REVOKE ALL FROM PUBLIC, anon, authenticated, service_role, hospitality_rls_enforced`, `GRANT EXECUTE TO hos_app_pool`):

- `auth_check_email_exists(p_email)` — boolean duplicate check only
- `auth_lookup_login_user_by_email(p_email)` — credential lookup by exact lowercase email
- `auth_lookup_user_for_otp(p_email)` — minimal metadata for OTP verification/reset
- `auth_issue_email_otp(...)` — atomic cooldown enforcement + prior OTP invalidation + insertion
- `auth_get_active_email_otp(p_email, p_purpose)` & `auth_consume_or_increment_otp(p_otp_id, p_action)` — attempt throttling & single-use atomic consumption
- `auth_resolve_session_by_token_hash(p_token_hash)` — single-row session resolution (no `password_hash`)
- `auth_create_user_session(...)`, `auth_get_user_session_ttl_meta(...)`, `auth_touch_or_revoke_session(...)` — session lifecycle management
- `auth_get_user_password_state(p_user_id)`, `auth_update_user_password(...)`, `auth_mark_user_email_verified(...)`
- `auth_register_customer_account(...)`, `auth_lookup_platform_mfa_user(...)`
- `auth_record_system_audit_log(...)` — restricted strictly to `business_id IS NULL` allow-listed auth/system actions
- `auth_record_system_email_delivery_log(...)` — restricted strictly to `business_id IS NULL` transactional emails
- `onboarding_lookup_registration_receipt(p_client_tx_id)` — idempotent business registration replay lookup
- `public_get_platform_qr_domain()`, `public_resolve_qr_target(p_token)`, `public_lookup_email_contact_by_token(p_token)`, `public_update_email_preference_by_token(...)`

---

## 4. DBA Staging / Cutover Provisioning (Do Not Store Secrets in Git)

1. Run Migration `029` via `DIRECT_URL`:
   ```powershell
   psql $env:DIRECT_URL -v ON_ERROR_STOP=1 -f supabase/migrations/029_nobypassrls_runtime_role_and_preauth.sql
   ```
2. Provision login password out-of-band in vault / SQL session (never commit password):
   ```sql
   ALTER ROLE hos_app_pool LOGIN PASSWORD '<STRONG-VAULT-GENERATED-SECRET>';
   ```
3. Verify role flags in `pg_roles` (`rolsuper = false`, `rolbypassrls = false`, `rolinherit = false`, member of `hospitality_rls_enforced`).
4. Update Vercel `DATABASE_URL` to use `hos_app_pool` on Supavisor port `6543`, keep `DIRECT_URL` restricted/out-of-runtime, and set `ENFORCE_RESTRICTED_DB_ROLE=true`.
5. Confirm `GET /api/super-admin/health` reports:
   - `databaseRole.roleName === "hos_app_pool"`
   - `databaseRole.isSuperuser === false`
   - `databaseRole.hasBypassRls === false`
   - `databaseRole.restrictedRuntimeCompliant === true`

---

## 5. Emergency Rollback Strategy

If an unexpected regression occurs after switching runtime `DATABASE_URL`:
1. Temporarily set `ENFORCE_RESTRICTED_DB_ROLE=false` (if needed during emergency roll-forward/back) and restore the previous validated Vercel `DATABASE_URL` secret in Vercel environment settings + redeploy.
2. Migrations `029` objects are forward-compatible (`SECURITY DEFINER` helpers and `hospitality_rls_enforced` policies remain safe under previous configurations without dropping data or tables).
