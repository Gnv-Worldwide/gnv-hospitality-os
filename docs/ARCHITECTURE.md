# HOSPITALITY OS — System Architecture

## 1. Architectural Overview & Stack Rationale

HOSPITALITY OS is designed as a multi-tenant, offline-capable SaaS platform using a unified full-stack Next.js (App Router) + TypeScript + Tailwind CSS architecture backed by a relational ACID SQL engine.

### Stack Selection & Rationale
- **Frontend & API Layer**: **Next.js 15 (App Router)**, **React 19**, **TypeScript**, **Tailwind CSS v4**.
  - Provides unified SSR/CSR rendering, clean modular API route handlers (`/api/**`), type-safe shared domain contracts, and a single deployable service.
- **Database Engine**:
  - **Local / Zero-Config Production Runtime**: Built-in Node.js `node:sqlite` (`DatabaseSync`) configured with `PRAGMA journal_mode = WAL`, `PRAGMA foreign_keys = ON`, and `BEGIN IMMEDIATE` ACID transactions for atomic sales, payments, room reservations, and stock deductions.
  - **PostgreSQL / Supabase Production Migration Path**: Full PostgreSQL DDL + Row-Level Security (RLS) policies provided in [`supabase/migrations/`](../supabase/migrations/) with identical relational entities, constraints, and indexes. *Why this dual-ready approach?* Local environments without Docker or a running Postgres daemon can run the real ACID relational database immediately with zero external dependencies, while cloud deployments to Supabase/PostgreSQL execute the exact same relational schema and RLS isolation.
- **Authentication & Security**:
  - Salted `scrypt` password hashing (`node:crypto`) + timing-safe verification.
  - HMAC-SHA256 signed HTTP-only session cookies backed by a persistent `sessions` table (supports immediate revocation, staff suspension enforcement, device metadata, and role/branch/department context).
  - Strict server-side RBAC, department access guards, and tenant isolation (`business_id` resolved exclusively from verified server session for staff/management endpoints).
- **Offline-First PWA**:
  - Web App Manifest (`/manifest.webmanifest`) + Service Worker (`/sw.js`) for installability and shell/asset caching.
  - IndexedDB (`src/lib/offline/idb.ts`) storing authorized read caches (products, rooms, tables, categories) and an idempotent `pending_sync_queue` keyed by `client_tx_id`.
  - Server-side `POST /api/sync/batch` endpoint that validates stock, room availability, and permissions before committing, preventing duplicate sales/deductions and reporting conflicts clearly.
- **Server-Side Shift Closing Scheduler**:
  - Registered via `src/instrumentation.ts` on server boot (`setInterval` every 60 seconds, independent of any browser).
  - Evaluates each branch's IANA timezone and configured closing time (default `00:00`, e.g., `05:00` for nightclubs) and automatically closes overdue open shifts, labeling reports `AUTOMATICALLY CLOSED` and generating Loss Prevention alerts if sales occurred without staff closing.
- **Reporting & Payment Providers**:
  - Server/client-compatible **PDF** (`jspdf` + `jspdf-autotable`) and **Excel** (`exceljs`) exports.
  - Pluggable payment provider abstraction (`src/lib/payments/`) supporting Paystack, Flutterwave, Cash, POS/Card, Bank Transfer, Split Payments, Deposits, and Refunds.

---

## 2. Multi-Tenant Isolation Model

Every tenant-owned table includes `business_id` (and `branch_id` where branch-scoped):
1. **Authentication Boundary**: Every authenticated staff/CEO request resolves `session.userId`, `session.businessId`, `session.branchId`, `session.departmentId`, `session.role`, and `session.permissions` from the database `sessions` + `employees` tables.
2. **Query Scoping**: All repository queries require `business_id` as a mandatory parameter. Client-supplied `businessId` parameters are ignored or verified against `session.businessId` on private routes; cross-tenant access attempts return `403 Forbidden` and emit a `cross_tenant_attempt` security alert in `loss_prevention_alerts` and `audit_logs`.
3. **Public Directory Projection**: Only explicitly published fields of active businesses (`businesses`, `business_profiles`, `branches`, `rooms`, `products`, `departments`) are exposed on public `/api/public/**` endpoints; internal costs (`purchase_price`), staff records, financials, and customer PII are never exposed.

---

## 3. Portal & Navigation Topology

- **Public & Auth Routes**: `/`, `/explore`, `/b/[slug]`, `/login`, `/staff/login`, `/register`, `/register-business`, `/forgot-password`, `/reset-password`
- **Customer Portal (`/customer/**`)**: Overview, Explore/Search, My Bookings, My Orders (with split-department live tracking & receipts), Notifications, Profile.
- **Staff Portal (`/staff/**`)**: Dynamic navigation filtered by employee role & department permissions:
  - **Reception**: Room grid, Walk-in & Online Reservations, Check-In, Check-Out, Extensions, Folio Payments & Receipts.
  - **Kitchen**: Food Order Queue (real-time polling), Status transitions, Menu availability, Recipe-based Ingredient Stock & Wastage.
  - **Bar**: Drinks Order Queue, Bottle/Glass/Shot fractional serving sales, Partial bottle tracking, Wastage/Complimentary/Damaged logs.
  - **Custom Departments** (Laundry, Housekeeping, Spa, Event Centre, Pool, etc.): Department queue, service/stock ledger, transactions.
  - **Shared Staff Tools**: End Sales / Close Shift workflow, Offline Sync Queue indicator, Department Reports, Profile.
- **CEO / Manager Portal (`/manager/**`)**: Executive Overview & Comparative Charts, Businesses/Branches, Departments, Employees & Permissions, Centralized Inventory & Suppliers/POs, Sales, Bookings, Orders, Expenses, Accounting & P&L, Downloadable Reports (PDF/Excel), Loss Prevention Alert Centre & Immutable Audit Log, Notifications, Settings (closing times, tax, payment providers).

---

## 4. Core Transactional Engines

1. **Order Routing & Splitting Engine (`src/lib/domain/orders.ts`)**:
   - Accepts a unified cart containing items from multiple departments (e.g., Jollof Rice → Kitchen, Hennessy Shot → Bar, Laundry Press → Laundry).
   - Creates one `orders` master record (`order_reference`) and splits line items into `department_orders` grouped by `department_id`.
   - Validates stock & availability atomically inside a single `BEGIN IMMEDIATE` transaction.
2. **Recipe & Fractional Inventory Engine (`src/lib/domain/inventory.ts`)**:
   - **Standard Units**: Converts compatible units (`g` ↔ `kg`, `mL` ↔ `L`) when deducting recipe ingredients on food sale.
   - **Fractional Serving (Bar/Lounge)**: Converts bottle openings (`1 bottle = 750 mL`) into partial remaining volume (`open_volume_ml`) and deducts exact `serving_volume_ml` per glass/shot sold.
   - **Immutable Ledger**: Every mutation writes a `stock_movements` row (`opening/prev`, `delta`, `new_qty`, `movement_type`, `actor_user_id`, `reference`) and checks `min_stock_level` to emit low-stock alerts.
3. **Shift Closing & Reconciliation Engine (`src/lib/domain/shifts.ts`)**:
   - Locks shift (`status = 'closed'`), aggregates payment channels, refunds, returns, damaged/complimentary/wastage, opening/received/issued/sold/expected/actual stock, variance, and writes an immutable `daily_closing_reports` snapshot (`STAFF CLOSED` or `AUTOMATICALLY CLOSED`).
4. **Loss Prevention & Audit Engine (`src/lib/domain/loss-prevention.ts`)**:
   - Evaluates rules on shift close, stock counts, cancellations, refunds, discounts, price changes, and access violations; generates evidence-backed alerts (`low` | `medium` | `high` | `critical`) without accusatory language.
