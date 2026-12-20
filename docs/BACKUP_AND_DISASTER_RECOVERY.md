# HOSPITALITY OS — Backups & Disaster Recovery Runbook

> **Honesty & Operational Status Notice:** Application-layer database migrations and export tools are implemented in this repository; however, automated infrastructure-level PostgreSQL snapshots and Point-in-Time Recovery (PITR) depend on your active **Supabase Project Plan & Dashboard configuration** and must be verified inside the Supabase Dashboard before commercial launch.

## 1. Recovery Objectives (Target)
- **Database RPO (Recovery Point Objective)**: `<= 24 hours` on Supabase Free/Standard daily backups; `<= 5 minutes` when **Supabase Pro PITR (Point-in-Time Recovery)** is enabled in the Supabase Dashboard.
- **Application RTO (Recovery Time Objective)**: `<= 30 minutes` using Vercel instant deployment rollback + Git repository redeploy.

## 2. Backup Layers
1. **Primary Database (Supabase PostgreSQL)**:
   - Enable automated daily logical backups (and **PITR** on Supabase Pro) inside **Supabase Dashboard -> Database -> Backups**.
   - Never run destructive `DROP`/`TRUNCATE` commands against production. All schema changes must ship as additive, idempotent files in `supabase/migrations/`.
   - Monthly off-site logical export verification:
     ```bash
     pg_dump "$DIRECT_URL" --format=custom --no-owner --no-privileges -f hospitality-os-backup-$(date +%F).dump
     ```
2. **File Storage (Supabase Storage)**:
   - Buckets: `business-assets-public`, `private-docs`, `guest-ids-private`.
   - Maintain an encrypted quarterly archive or S3/bucket sync for non-ephemeral assets.
   - Guest identity documents follow the automated retention purge job (`/api/cron/retention`).
3. **Source Code & Configuration (GitHub & Vercel)**:
   - Application code and migrations (`001`–`013`) are versioned in Git (`origin`).
   - `.env` and production secrets live exclusively in **Vercel Project Settings -> Environment Variables** (never committed to Git).
   - Store an encrypted copy of Vercel env keys in GNV Worldwide's password vault for rapid disaster recovery.

## 3. Restoration & Verification Procedure
1. **Code / Deployment Regression**:
   - In **Vercel Dashboard -> Deployments**, click **Promote to Production** on the last known healthy deployment (`RTO < 2 min`).
2. **Database Recovery**:
   - Restore to a staging/recovery Supabase project first using Supabase PITR/Daily Backup restore or `pg_restore --no-owner --role=postgres -d "$RECOVERY_DIRECT_URL" hospitality-os-backup.dump`.
   - Run verification checks against the restored instance:
     - `SELECT COUNT(*) FROM businesses;`
     - `SELECT COUNT(*) FROM payments;`
     - Confirm RLS is enabled on all tenant tables (`rowsecurity = true`) and verify `/api/health` returns `dialect: "postgres"` and `ok: true`.
3. **Quarterly Recovery Drill**:
   - Once per quarter, restore the latest backup into a non-production database, run read/balance spot checks on sample folio/payment totals, and log drill sign-off in GNV Administrative Audit Logs.
