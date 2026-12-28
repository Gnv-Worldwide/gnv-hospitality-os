# HOSPITALITY OS — Backup & Disaster Recovery Runbook

> **Operational Status Notice:** Automated AES-256-GCM database + `HOSSTOR1` Storage backup creation ([scripts/secure-production-backup.mjs](../scripts/secure-production-backup.mjs)) and isolated PostgreSQL `17.12` recovery/verification tooling ([scripts/secure-production-restore.mjs](../scripts/secure-production-restore.mjs)) are implemented and verified in this repository. Automated Supabase infrastructure snapshots and Point-in-Time Recovery (PITR) still depend on your active **Supabase Project Plan & Dashboard settings** and must be confirmed in the Supabase Dashboard.

---

## 1. Recovery Objectives & Responsibilities

| Metric / Role | Target / Ownership | Notes |
| --- | --- | --- |
| **Database RPO (Recovery Point Objective)** | `<= 24 hours` *(encrypted scheduled logical backups + Supabase daily snapshot)*; `<= 5 minutes` with Supabase Pro PITR | Target scheduled encrypted exports via `secure-production-backup.mjs`; verify Supabase PITR status in Dashboard. |
| **Application & Schema RTO (Recovery Time Objective)** | `<= 30 minutes` *(Vercel instant promote/rollback + Git redeploy)*; `< 15 minutes` for `public` schema/data recovery via `pg_restore` + privilege re-application | Verified isolated PG `17.12` recovery of `124` tables + `1,381` rows completes in ~11 seconds locally. |
| **Platform Owner / Root Admin** | Authorizes production recovery windows, maintains off-site encrypted archive replication, holds external KMS / password-vault recovery keys, verifies post-recovery Root Admin & MFA state | Never commits keys or runs unconfirmed recovery commands. |
| **Release / Database Operator** | Executes backup creation, SHA-256 + GCM verification, isolated PostgreSQL `17.12` restore drills, privilege recovery, and post-restore validation | Must never point `secure-production-restore.mjs` at production Supabase (`jrrkaausdithhswlwbtt`). |

---

## 2. Backup Creation Procedure

1. **Tooling & Environment:** Requires Windows workstation PostgreSQL `17.12` client tools (`C:\Program Files\PostgreSQL\17\bin\pg_dump.exe`) and valid `DIRECT_URL` + `NEXT_PUBLIC_SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` in local `.env`.
2. **Command:**
   ```bash
   node scripts/secure-production-backup.mjs --execute
   ```
3. **What It Produces (Non-Overwriting `wx` Exclusive Writes):**
   - **Database archive:** `C:\Backups\hospitality-os\hos-db-current-prod-<timestamp>.dump.enc` + `.manifest.json` (`pg_dump --format=custom --no-owner --no-privileges --compress=6` streamed directly through AES-256-GCM without touching plaintext disk).
   - **Storage archive:** `C:\Backups\hospitality-os\hos-storage-current-prod-<timestamp>.bundle.enc` + `.manifest.json` (`HOSSTOR1` framed binary stream containing all objects across `business-assets-public`, `private-docs`, and `guest-ids-private`, each followed by its 32-byte SHA-256 digest).
4. **Source Code, Migrations & Configuration:**
   - Application source and database migrations **`001`–`032`** live in Git (`supabase/migrations/`).
   - Production runtime secrets live in **Vercel Project Settings -> Environment Variables** and GNV Worldwide's external password vault (never committed to Git).

---

## 3. Encryption & Key Management

- **Algorithm:** Authenticated **AES-256-GCM** with a unique 256-bit (32-byte) CSPRNG key, 12-byte random IV (`ivHex`), and 16-byte authentication tag (`authTagHex`) per archive.
- **Integrity Dual-Hashing:** Manifests record both `ciphertextSha256` + `ciphertextBytes` and `plaintextSha256` + `plaintextBytes`.
- **Key Custody Rules:**
  - Keys are written separately with restrictive file mode (`0o600`) under `%USERPROFILE%\.hospitality-os-keys\<archive>.key` (never inside the repository and never alongside backup archives in `C:\Backups\hospitality-os` or cloud drive folders).
  - Replicate recovery keys into GNV Worldwide's external password manager / hardware vault separately from encrypted `.dump.enc` / `.bundle.enc` files.
  - Scripts must zeroize key buffers (`key.fill(0)`) immediately after cipher/decipher completion and must never log or print keys, tokens, or connection strings.

---

## 4. Off-Site Replication

1. Upload only the encrypted `.dump.enc`, `.bundle.enc`, and `.manifest.json` files to GNV Worldwide's designated off-site backup storage (e.g. Google Drive DR folder). **Never upload `.key` files or plaintext dumps to the same location.**
2. Re-download and compare SHA-256 hashes of the remote copies against each manifest's `ciphertextSha256` before marking a backup cycle complete.
3. Verify current snapshot coverage: after every production migration or data milestone, run a fresh backup and replicate that dated snapshot off-site (do not rely solely on earlier `2026-12-26` off-site archives).

---

## 5. Isolated Database Restoration Procedure

1. **Preconditions & Target Safety:**
   - Requires explicit operator confirmation flag (`--confirm-recovery`).
   - Hard-blocks execution against production Supabase (`jrrkaausdithhswlwbtt`, `*.supabase.co`, `*.pooler.supabase.com`) and requires loopback target hosts (`127.0.0.1` / `localhost`) for isolated recovery.
   - Uses an isolated PostgreSQL **`17.12`** cluster (`@embedded-postgres/windows-x64` under Windows Basic User trust level `runas.exe /trustlevel:0x20000`) and `C:\Program Files\PostgreSQL\17\bin\pg_restore.exe`.
2. **Command:**
   ```bash
   node scripts/secure-production-restore.mjs --confirm-recovery \
     --db-manifest "C:\Backups\hospitality-os\hos-db-current-prod-<timestamp>.manifest.json" \
     --storage-manifest "C:\Backups\hospitality-os\hos-storage-current-prod-<timestamp>.manifest.json"
   ```
   *(Pass `--verify-only` to validate checksums, GCM tags, `pg_restore --list` TOC, and temporary `HOSSTOR1` extraction without booting PostgreSQL.)*
3. **Mandatory Flags & Encoding Invariants:**
   - Create target databases strictly with **`ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C' TEMPLATE template0`**. Restoring into Windows default `WIN1252` template encoding fails on UTF-8 characters (e.g. `→` / `0xe2 0x86 0x92` in `public.folio_charges`).
   - Restore strictly with **`pg_restore --no-owner --no-privileges --schema=public --exit-on-error`**. Unfiltered full-dump restoration fails on `CREATE SCHEMA auth;` because Supabase-managed schemas (`auth`, `storage`, `realtime`, `extensions`) exist outside application `public` control.
   - Decrypted temporary `.dump` files are created with `wx` + `0o600` inside `os.tmpdir()` and securely removed in `finally`. Original archives are read-only inputs and are never overwritten.

---

## 6. Database Privilege & Role Recovery Procedure

Because `pg_dump` uses `--no-owner --no-privileges` (and untrusted dump ACLs must never be blindly executed), **`hospitality_rls_enforced` and `hos_app_pool` have zero table grants immediately after `pg_restore`**.

After restoring `public`, `applyPostRestorePrivileges()` executes this exact least-privilege recovery sequence using reviewed repository architecture and migrations:

1. **Provision Restricted Roles (`NOSUPERUSER`, `NOBYPASSRLS`, `NOINHERIT`):**
   - `hospitality_rls_enforced` (`NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS NOREPLICATION`)
   - `hos_app_pool` (`LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS NOREPLICATION`, member of `hospitality_rls_enforced` via `NOINHERIT`, switching ONLY per-transaction via `SET LOCAL ROLE hospitality_rls_enforced`)
2. **Revoke Ambient Privileges:**
   - `REVOKE CREATE ON SCHEMA public FROM PUBLIC, hospitality_rls_enforced, hos_app_pool;`
   - `REVOKE ALL ON SCHEMA public`, `ALL TABLES`, `ALL SEQUENCES`, `ALL FUNCTIONS` from `PUBLIC`, `hos_app_pool`, `anon`, `authenticated`, and `service_role`.
3. **Grant Baseline Tenant Role DML + Re-Apply Reviewed Security Migrations:**
   - Grant `USAGE ON SCHEMA public`, table DML, and sequence usage to `hospitality_rls_enforced`.
   - Execute reviewed idempotent migrations **`028_force_rls_hardening.sql`**, **`029_nobypassrls_runtime_role_and_preauth.sql`**, **`030_production_rls_policy_parity_and_context_hardening.sql`**, and **`031_complete_database_rls_and_workflow_security.sql`** directly from `supabase/migrations/`.
4. **Re-Enforce Append-Only Immutability (`020`–`027`):**
   - Revoke `UPDATE, DELETE, TRUNCATE` from `hospitality_rls_enforced` on `audit_logs`, `support_ticket_events`, `platform_staff_team_transfers`, `platform_incident_events`, `platform_health_snapshots` (`SELECT, INSERT` only).
   - Revoke `DELETE, TRUNCATE` from `hospitality_rls_enforced` on `business_verification_history` and `platform_subscription_ledger`.

> **Never grant runtime table/function privileges to `PUBLIC` and never grant `SUPERUSER` or `BYPASSRLS` to `hos_app_pool` or `hospitality_rls_enforced`.** For a Supabase project rebuild beyond isolated staging, apply migrations `001`–`032` via `DIRECT_URL` (`postgres`) and reprovision `hos_app_pool` credentials out of band.

---

## 7. Storage Restoration Procedure (`HOSSTOR1`)

1. `secure-production-restore.mjs` verifies `ciphertextSha256`, AES-256-GCM auth tag, and `plaintextSha256` of `.bundle.enc`.
2. It parses the `HOSSTOR1` binary stream:
   - Confirms 8-byte magic `HOSSTOR1` and trailing `{ "type": "end", "objectCount": N }` with zero trailing bytes.
   - Rejects unsafe/traversal paths (`..`, `\`, absolute roots) and refuses to overwrite existing files (`wx`).
   - Extracts payloads into an ephemeral `0o600` directory and validates each object's path, `bucket`, `contentType`, `sizeBytes`, trailing 32-byte SHA-256, and re-read SHA-256 against `manifest.objectSummaries`.
3. For full Storage bucket reconstruction in a new recovery Supabase project:
   - Recreate the three buckets (`business-assets-public` [public], `private-docs` [private], `guest-ids-private` [private]).
   - Stream extracted objects using `SUPABASE_SERVICE_ROLE_KEY` into matching bucket paths with original `contentType`, then immediately delete local temporary extracted files (especially private KYC and guest ID documents).

---

## 8. Post-Restore Verification Checklist

Before declaring any restore drill or staging recovery healthy, verify all automated checks pass:

- [ ] Archive `ciphertextSha256`, AES-256-GCM auth tag, and `plaintextSha256` match manifest (`verifyAndDecryptArchive`).
- [ ] Restored `public` table count matches baseline (`124/124`), with **`100%` `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY`**, `0` `{public}` policies, and expected PK/FK/UNIQUE/CHECK/trigger/function counts.
- [ ] Total row count (`SELECT COUNT(*)`) across non-empty `public` tables matches expected production baseline and preserves archived business states (`status = 'archived'`, `is_marketplace_published = 0`).
- [ ] `pg_roles` confirms `rolsuper = false` and `rolbypassrls = false` on `hos_app_pool` and `hospitality_rls_enforced`; `information_schema.role_table_grants` shows `0` grants to `PUBLIC`.
- [ ] Restricted pool check confirms `hos_app_pool` can execute `BEGIN; SET LOCAL ROLE hospitality_rls_enforced;` and sees `0` rows on unscoped `public.users` / `public.audit_logs`.
- [ ] `HOSSTOR1` object count, MIME types, sizes, and SHA-256 digests match manifest (`5/5` on `2026-12-28` snapshot) and temp extraction directory is cleaned up.
- [ ] Automated tests confirm error rejection: bad checksum, wrong key, corrupted archive, bad PG restore, storage digest mismatch, missing grants, and repeatable recovery.

---

## 9. Recovery Failure Procedures

| Failure Condition | Required Response |
| --- | --- |
| **Checksum mismatch or GCM auth failure** | **STOP immediately.** Do not attempt to bypass authentication or pass partially decrypted files to `pg_restore`. Retain original `.enc` untouched; pull verified off-site copy from cloud backup and re-verify SHA-256 against manifest. |
| **Missing or invalid recovery key** | Retrieve the matching `<archive>.key` backup from GNV Worldwide's external password vault. Never copy keys into Git or workspace directories. |
| **`pg_restore --exit-on-error` failure** | Check encoding (`must be UTF8 TEMPLATE template0`) and `--schema=public` flags. Drop and recreate a clean empty isolated DB rather than re-restoring into a dirty partial schema. |
| **Privilege or RLS verification failure** | **Do not open application traffic.** Inspect `pg_roles`, `role_table_grants`, and `pg_class` RLS flags; re-run `applyPostRestorePrivileges()` against the clean `public` schema and re-verify. |
| **Storage object SHA-256 mismatch or partial extract** | Discard the temporary extraction directory immediately; re-verify `.bundle.enc` ciphertext hash or pull off-site `.bundle.enc` copy. |

---

## 10. Drill Cadence & Operational Schedule

- Run `node scripts/secure-production-restore.mjs --confirm-recovery ...` at least **quarterly** (and before every major production migration cutover) against the latest encrypted snapshot in an isolated environment.
- Log completed drill dates, verified table/row/object counts, and any runbook updates in GNV Administrative Audit Logs.
