# HOSPITALITY OS — Multi-Tenant Hotel, Restaurant, Bar, Lounge & Club Platform

HOSPITALITY OS is a commercial-grade, multi-tenant hospitality operations, inventory control, financial accounting, and loss-prevention SaaS platform built with **Next.js 15 (App Router)**, **React 19**, **TypeScript**, **Tailwind CSS**, and an ACID relational SQL engine (`node:sqlite` locally, with production PostgreSQL/Supabase migration SQL in [`supabase/migrations/`](./supabase/migrations/001_initial_schema.sql)).

---

## Core Capabilities

- **Three Dedicated Portals with Role-Based Routing**:
  - **Customer Portal (`/customer`, `/explore`, `/b/[slug]`)**: Searchable business directory, room availability & reservations, food/drink/service ordering with automatic multi-department cart splitting, live order status tracking, receipts/invoices, and reviews.
  - **Staff Portal (`/staff`, `/staff/login`)**: Individual employee logins with department isolation (**Reception**, **Kitchen**, **Bar**, **Laundry/Housekeeping**, and custom departments), recipe-based ingredient deductions, fractional bottle-to-glass/shot bar tracking, and **END SALES / CLOSE SHIFT** reconciliation.
  - **CEO / Manager Portal (`/manager`)**: Multi-branch executive overview, comparative charts, department & employee RBAC management, centralized inventory & purchase orders, operating expenses & P&L, downloadable **PDF & Excel** reports, **Loss Prevention Alert Centre**, and **Immutable Audit Trail**.
- **Automatic Shift Closing Scheduler**: Server-side cron sweep (`src/instrumentation.ts`) closes unclosed shifts at each branch's configured cutoff time (default `00:00`, or e.g. `05:00` for nightclubs) in its local timezone, labeling them `AUTOMATICALLY CLOSED` vs `STAFF CLOSED`.
- **Offline-Capable PWA**: Installable manifest + service worker + IndexedDB transaction queue (`src/lib/offline/idb.ts`) with idempotent server synchronization (`POST /api/sync/batch`) preventing duplicate sales and duplicate stock deductions.

---

## Quick Start (Local Development)

### Prerequisites
- **Node.js 22+** (verified on Node v26.13.0 with built-in `node:sqlite`)
- **npm 10+**

### 1. Install Dependencies
```bash
npm install
```

### 2. Optional: Seed Development Demo Data
The application works immediately with zero seeded hotels — new companies can register via `/register-business`.  
If you want sample multi-tenant venues (**Aurelia Grand Hotel** & **Velvet Ember Lounge**) for local testing:
```powershell
$env:NODE_ENV = 'development'
$env:ENABLE_DEMO_SEEDING = 'true'
npm run db:seed
```
Demo seeding requires an explicit non-production `NODE_ENV` and `ENABLE_DEMO_SEEDING=true`; it fails closed on production and Vercel Production. Demo credentials are for local testing only. Never reuse them or run demo seed data against a production database.

### 3. Run Development Server
```bash
npm run dev
```
Open [http://localhost:3000](http://localhost:3000).

### 4. Run Automated Tests & Typecheck
```bash
npm run typecheck
npm test
```

### 5. Production Build
```bash
npm run build
npm run start
```

---

## Environment Variables & Payment Credentials

Edit `.env` (already created in the project root, gitignored via `.gitignore`, and templated in `.env.example`):

```env
# Supabase Database & API (paste your Supabase DB password & connection string)
SUPABASE_DB_PASSWORD=""
DATABASE_URL="postgresql://postgres.[PROJECT-REF]:[PASSWORD]@aws-0-[REGION].pooler.supabase.com:6543/postgres?pgbouncer=true"
DIRECT_URL="postgresql://postgres.[PROJECT-REF]:[PASSWORD]@aws-0-[REGION].pooler.supabase.com:5432/postgres"
NEXT_PUBLIC_SUPABASE_URL="https://[PROJECT-REF].supabase.co"
NEXT_PUBLIC_SUPABASE_ANON_KEY=""
SUPABASE_SERVICE_ROLE_KEY=""

# Session signing & AES-256-GCM payment encryption secrets
AUTH_SECRET=replace-with-a-64-char-random-secret
PAYMENT_ENCRYPTION_KEY=replace-with-a-64-char-random-encryption-secret

# Local SQLite database path (active local runtime via node:sqlite)
HOSPITALITY_DB_PATH=./data/hospitality.db

# Optional Payment Gateways (each business configures its own in CEO -> Payment Settings)
PAYSTACK_SECRET_KEY=
FLUTTERWAVE_SECRET_KEY=

# Optional SMTP for email notifications & password reset emails
SMTP_HOST=smtp.example.com
SMTP_PORT=587
SMTP_USER=
SMTP_PASS=
```

---

## Production Deployment & PostgreSQL / Supabase Migration

1. **Database**:
   - Local single-node deployments use WAL-mode SQLite (`./data/hospitality.db`) with scheduled filesystem snapshots/backups.
   - Multi-region / managed cloud deployments can apply `supabase/migrations/001_initial_schema.sql` to PostgreSQL/Supabase with Row-Level Security (RLS) policies enabled per `business_id`.
2. **Hosting**:
   - Deploy as a persistent Node.js service (Render, Railway, Fly.io, AWS ECS, or Docker) so `src/instrumentation.ts` runs the 60-second automatic shift-closing scheduler continuously without depending on open browsers.
   - If deploying to serverless platforms (e.g. Vercel), configure a platform Cron Job calling `GET /api/cron/closing` every 5 minutes. The cron route requires the configured `CRON_SECRET`; `/api/health` is read-only and must not be used to trigger background work.
3. **Administrator & Staff Setup**:
   - Business owners register at `/register-business` to provision their private tenant workspace and CEO account.
   - Inside `/manager`, the CEO creates Branches, Departments, Staff Accounts (each with a unique email and granular permissions), Products, Recipes, and Rooms.
