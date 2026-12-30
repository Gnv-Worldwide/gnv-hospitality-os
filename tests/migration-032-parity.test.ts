import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { evaluatePgReadiness, inspectPgRuntimeRole } from '@/lib/db/client';
import {
  DEFAULT_PG17_RUNNER_PKG,
  createIsolatedUtf8Database,
  startIsolatedPg17Cluster,
} from '../scripts/secure-production-restore.mjs';

describe('Migration 032 Isolated Production Parity Verification (PostgreSQL 17.12)', () => {
  it('verifies 001-031 baseline, 032 single-run semantics, customer/tenant/role isolation, FORCE RLS, and readiness gate', async () => {
    if (!fs.existsSync(DEFAULT_PG17_RUNNER_PKG)) {
      return;
    }

    const cluster = await startIsolatedPg17Cluster();
    const dbName = 'hos_mig032_parity';
    let ownerPool: Pool | null = null;
    let appPool: Pool | null = null;
    let anonPool: Pool | null = null;
    let authPool: Pool | null = null;

    try {
      await createIsolatedUtf8Database(cluster.adminPool, dbName);

      ownerPool = new Pool({
        host: cluster.host,
        port: cluster.port,
        user: cluster.user,
        password: cluster.password,
        database: dbName,
      });

      // 1) Create pre-migration Supabase baseline roles + auth schema stubs (distinct from production)
      await ownerPool.query(`
        DO $$
        BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
            CREATE ROLE anon LOGIN PASSWORD 'anon_parity_pw' NOSUPERUSER NOBYPASSRLS;
          ELSE
            ALTER ROLE anon WITH LOGIN PASSWORD 'anon_parity_pw' NOSUPERUSER NOBYPASSRLS;
          END IF;
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
            CREATE ROLE authenticated LOGIN PASSWORD 'auth_parity_pw' NOSUPERUSER NOBYPASSRLS;
          ELSE
            ALTER ROLE authenticated WITH LOGIN PASSWORD 'auth_parity_pw' NOSUPERUSER NOBYPASSRLS;
          END IF;
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
            CREATE ROLE service_role NOLOGIN NOSUPERUSER BYPASSRLS;
          END IF;
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hospitality_rls_enforced') THEN
            CREATE ROLE hospitality_rls_enforced NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
          END IF;
        END $$;
        CREATE SCHEMA IF NOT EXISTS auth;
        CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;
        CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT 'service_role'::text $$;
      `);

      // 2) Reproduce Migrations 001 through 031 (live production state before 032)
      const migDir = path.join(process.cwd(), 'supabase', 'migrations');
      const pre032Files = fs
        .readdirSync(migDir)
        .filter((f) => /^\d+_.*\.sql$/.test(f) && Number(f.slice(0, 3)) <= 31)
        .sort();
      expect(pre032Files.length).toBe(31);
      for (const file of pre032Files) {
        await ownerPool.query(fs.readFileSync(path.join(migDir, file), 'utf8'));
      }

      // Grant LOGIN + isolated test password on hos_app_pool (mirrors DBA out-of-band provisioning)
      await ownerPool.query(
        `ALTER ROLE hos_app_pool WITH LOGIN PASSWORD 'hos_app_parity_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS NOREPLICATION`
      );

      // 3) Seed multi-tenant + multi-customer fixtures as postgres owner
      await ownerPool.query(`
        INSERT INTO users (id, email, full_name, password_hash, portal_type, is_active, email_verified, platform_role)
        VALUES
          ('usr_cust_a', 'custa@example.com', 'Customer A', 'h', 'customer', 1, 1, 'none'),
          ('usr_cust_b', 'custb@example.com', 'Customer B', 'h', 'customer', 1, 1, 'none'),
          ('usr_staff_a', 'staffa@example.com', 'Staff A', 'h', 'staff', 1, 1, 'none'),
          ('usr_pa', 'pa@hospitalityos.ng', 'Platform Admin', 'h', 'platform_admin', 1, 1, 'super_admin');

        INSERT INTO businesses (id, name, slug, category, status, is_marketplace_published, owner_user_id)
        VALUES
          ('biz_ord', 'Order Hotel', 'order-hotel', 'Hotels', 'active', 1, 'usr_staff_a'),
          ('biz_res', 'Reservation Hotel', 'res-hotel', 'Hotels', 'active', 1, 'usr_staff_a'),
          ('biz_fol', 'Folio Hotel', 'folio-hotel', 'Hotels', 'active', 1, 'usr_staff_a'),
          ('biz_unrelated', 'Unrelated Hotel', 'unrelated-hotel', 'Hotels', 'active', 1, 'usr_staff_a');

        INSERT INTO branches (id, business_id, name, code, address, city, state, country, status, is_primary)
        VALUES
          ('br_ord', 'biz_ord', 'Main', 'MAIN', '1 A', 'Lagos', 'Lagos', 'Nigeria', 'active', 1),
          ('br_res', 'biz_res', 'Main', 'MAIN', '2 B', 'Lagos', 'Lagos', 'Nigeria', 'active', 1),
          ('br_fol', 'biz_fol', 'Main', 'MAIN', '3 C', 'Lagos', 'Lagos', 'Nigeria', 'active', 1),
          ('br_unrel', 'biz_unrelated', 'Main', 'MAIN', '4 D', 'Abuja', 'FCT', 'Nigeria', 'active', 1);

        INSERT INTO room_categories (id, business_id, branch_id, name, base_price)
        VALUES ('rc_res', 'biz_res', 'br_res', 'Standard', 50000);
        INSERT INTO rooms (id, business_id, branch_id, category_id, room_number, price_per_night)
        VALUES ('rm_res', 'biz_res', 'br_res', 'rc_res', '101', 50000);

        INSERT INTO customers (id, user_id, business_id, full_name, email)
        VALUES
          ('cust_a', 'usr_cust_a', NULL, 'Customer A', 'custa@example.com'),
          ('cust_b', 'usr_cust_b', NULL, 'Customer B', 'custb@example.com');

        -- Customer A is connected strictly to: biz_ord (order), biz_res (reservation), biz_fol (folio)
        -- Customer B is connected to biz_unrelated (order)
        INSERT INTO orders (id, order_ref, business_id, branch_id, customer_id, customer_name, total_amount)
        VALUES
          ('ord_a', 'ORD-A1', 'biz_ord', 'br_ord', 'cust_a', 'Customer A', 10000),
          ('ord_b', 'ORD-B1', 'biz_unrelated', 'br_unrel', 'cust_b', 'Customer B', 20000);

        INSERT INTO reservations (id, booking_ref, business_id, branch_id, room_id, customer_id, guest_name, check_in_date, check_out_date, nights, nightly_rate, subtotal, total_amount)
        VALUES
          ('res_a', 'BKG-A1', 'biz_res', 'br_res', 'rm_res', 'cust_a', 'Customer A', '2026-12-29', '2026-12-30', 1, 50000, 50000, 50000);

        INSERT INTO customer_folios (id, folio_ref, business_id, branch_id, customer_id, customer_name)
        VALUES
          ('fol_a', 'FOL-A1', 'biz_fol', 'br_fol', 'cust_a', 'Customer A');

        -- Existing notifications readable by respective recipients / tenants
        INSERT INTO notifications (id, business_id, recipient_user_id, recipient_role, category, title, message)
        VALUES
          ('notif_b_existing', 'biz_unrelated', 'usr_cust_b', 'customer', 'order', 'B Existing', 'Secret B alert'),
          ('notif_a_existing', 'biz_ord', 'usr_cust_a', 'customer', 'order', 'A Existing', 'Initial A alert');
      `);

      appPool = new Pool({
        host: cluster.host,
        port: cluster.port,
        user: 'hos_app_pool',
        password: 'hos_app_parity_pw',
        database: dbName,
      });

      // 4) Pre-032 parity check: evaluatePgReadiness (via SET LOCAL ROLE hospitality_rls_enforced, matching ensurePgReady)
      //    detects missing Migration 032, and customer INSERT fails RLS on 031 baseline
      const roleDiag = await inspectPgRuntimeRole(appPool);
      expect(roleDiag.restrictedRuntimeCompliant).toBe(true);

      const checkReadinessAsRuntime = async (scope: '032' | '033' = '032') => {
        const mc = await appPool!.connect();
        try {
          await mc.query('BEGIN READ ONLY');
          await mc.query('SET LOCAL ROLE hospitality_rls_enforced');
          const res = await evaluatePgReadiness(mc, { scope });
          await mc.query('COMMIT');
          return res;
        } finally {
          mc.release();
        }
      };

      const beforeReadiness = await checkReadinessAsRuntime();
      expect(beforeReadiness.ready).toBe(false);
      expect(beforeReadiness.ready019).toBe(true);
      expect(beforeReadiness.extendedSchemaDiag?.failedChecks).toContain(
        'policy:032:notifications.customer_self_notifications_insert'
      );

      const preClient = await appPool.connect();
      try {
        await preClient.query('BEGIN');
        await preClient.query('SET LOCAL ROLE hospitality_rls_enforced');
        await preClient.query("SELECT set_config('app.current_user_id', 'usr_cust_a', true)");
        await preClient.query("SELECT set_config('app.current_customer_id', 'cust_a', true)");
        await expect(
          preClient.query(
            `INSERT INTO notifications (id, business_id, recipient_user_id, recipient_role, category, title, message)
             VALUES ('notif_pre032_fail', 'biz_ord', 'usr_cust_a', 'customer', 'order', 'Pre032', 'Blocked on 031')`
          )
        ).rejects.toThrow();
        await preClient.query('ROLLBACK');
      } finally {
        preClient.release();
      }

      // 5) Apply Migration 032 ONCE cleanly
      const mig032Path = path.join(migDir, '032_scope_customer_notification_inserts.sql');
      const mig032Sql = fs.readFileSync(mig032Path, 'utf8');
      await ownerPool.query(mig032Sql);

      // 6) Verify intended non-idempotent CREATE POLICY semantics (second apply fails with 42710 and leaves existing policy intact)
      await expect(ownerPool.query(mig032Sql)).rejects.toThrow(/already exists/i);

      // 7) Verify policy definition, RLS, FORCE RLS, and evaluatePgReadiness() == ready: true
      const rlsFlags = await ownerPool.query(`
        SELECT relrowsecurity, relforcerowsecurity
        FROM pg_class
        WHERE relnamespace = 'public'::regnamespace AND relname = 'notifications'
      `);
      expect(rlsFlags.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });

      const polRows = await ownerPool.query(`
        SELECT policyname, cmd, roles::text[] AS roles_arr, with_check
        FROM pg_policies
        WHERE schemaname = 'public' AND tablename = 'notifications'
        ORDER BY policyname
      `);
      expect(polRows.rows.map((r) => r.policyname)).toEqual([
        'customer_self_notifications_insert',
        'recipient_read_own_notifications',
        'recipient_update_own_notifications',
        'tenant_isolation_notifications',
      ]);
      const pol032 = polRows.rows[0];
      expect(pol032.cmd).toBe('INSERT');
      expect(pol032.roles_arr).toEqual(['hospitality_rls_enforced']);
      expect(pol032.with_check).toContain("current_setting('app.current_user_id'::text, true)");
      expect(pol032.with_check).toContain("current_setting('app.current_customer_id'::text, true)");
      expect(pol032.with_check).toContain('customer_folios');

      const afterReadiness = await checkReadinessAsRuntime('032');
      expect(afterReadiness.ready).toBe(true);
      expect(afterReadiness.reasons).toEqual([]);
      expect(afterReadiness.extendedSchemaDiag?.failedChecks).toEqual([]);

      // Strict default Migration 033 scope must still fail closed on 032-only baseline
      const readiness033On032 = await checkReadinessAsRuntime('033');
      expect(readiness033On032.ready).toBe(false);
      expect(readiness033On032.extendedSchemaDiag?.failedChecks).toContain('table:033:damaged_goods_reports');
      expect(readiness033On032.extendedSchemaDiag?.failedChecks).toContain('table:033:cron_job_executions');

      // 8) Verify unauthorized roles (PUBLIC, anon, authenticated, service_role, bare hos_app_pool)
      const privRes = await ownerPool.query(`
        SELECT
          has_table_privilege('public', 'public.notifications', 'SELECT') AS pub_sel,
          has_table_privilege('public', 'public.notifications', 'INSERT') AS pub_ins,
          has_table_privilege('anon', 'public.notifications', 'SELECT') AS anon_sel,
          has_table_privilege('anon', 'public.notifications', 'INSERT') AS anon_ins,
          has_table_privilege('authenticated', 'public.notifications', 'SELECT') AS auth_sel,
          has_table_privilege('authenticated', 'public.notifications', 'INSERT') AS auth_ins,
          has_table_privilege('service_role', 'public.notifications', 'SELECT') AS svc_sel,
          has_table_privilege('service_role', 'public.notifications', 'INSERT') AS svc_ins,
          has_table_privilege('hos_app_pool', 'public.notifications', 'SELECT') AS pool_sel,
          has_table_privilege('hos_app_pool', 'public.notifications', 'INSERT') AS pool_ins
      `);
      expect(privRes.rows[0]).toEqual({
        pub_sel: false,
        pub_ins: false,
        anon_sel: false,
        anon_ins: false,
        auth_sel: false,
        auth_ins: false,
        svc_sel: false,
        svc_ins: false,
        pool_sel: false,
        pool_ins: false,
      });

      anonPool = new Pool({ host: cluster.host, port: cluster.port, user: 'anon', password: 'anon_parity_pw', database: dbName });
      authPool = new Pool({ host: cluster.host, port: cluster.port, user: 'authenticated', password: 'auth_parity_pw', database: dbName });
      await expect(anonPool.query(`SELECT id FROM public.notifications`)).rejects.toThrow(/permission denied/i);
      await expect(
        anonPool.query(
          `INSERT INTO public.notifications (id, business_id, recipient_user_id, recipient_role, category, title, message)
           VALUES ('n_anon', NULL, 'usr_cust_a', 'customer', 'order', 'Anon', 'Anon')`
        )
      ).rejects.toThrow(/permission denied/i);
      await expect(authPool.query(`SELECT id FROM public.notifications`)).rejects.toThrow(/permission denied/i);
      await expect(appPool.query(`SELECT id FROM public.notifications`)).rejects.toThrow(/permission denied/i);

      // 9) Test permitted AND blocked customer operations through hos_app_pool + SET LOCAL ROLE hospitality_rls_enforced
      const runAsCustomer = async (
        userId: string | null,
        customerId: string | null,
        fn: (client: import('pg').PoolClient) => Promise<void>
      ) => {
        const client = await appPool!.connect();
        try {
          await client.query('BEGIN');
          await client.query('SET LOCAL ROLE hospitality_rls_enforced');
          if (userId !== null) await client.query("SELECT set_config('app.current_user_id', $1, true)", [userId]);
          if (customerId !== null) await client.query("SELECT set_config('app.current_customer_id', $1, true)", [customerId]);
          await fn(client);
          await client.query('ROLLBACK');
        } finally {
          client.release();
        }
      };

      // 9a. Permitted inserts: NULL business_id, orders-linked, reservations-linked, customer_folios-linked
      await runAsCustomer('usr_cust_a', 'cust_a', async (c) => {
        await c.query(
          `INSERT INTO notifications (id, business_id, recipient_user_id, recipient_role, category, title, message)
           VALUES
             ('n_ok_null', NULL, 'usr_cust_a', 'customer', 'system', 'Self', 'Platform self notice'),
             ('n_ok_ord', 'biz_ord', 'usr_cust_a', 'customer', 'order', 'Order', 'Order notice'),
             ('n_ok_res', 'biz_res', 'usr_cust_a', 'customer', 'booking', 'Res', 'Reservation notice'),
             ('n_ok_fol', 'biz_fol', 'usr_cust_a', 'customer', 'folio', 'Folio', 'Folio notice')`
        );
        const readOwn = await c.query(`SELECT id FROM public.notifications ORDER BY id`);
        expect(readOwn.rows.map((r) => r.id)).toEqual([
          'n_ok_fol',
          'n_ok_null',
          'n_ok_ord',
          'n_ok_res',
          'notif_a_existing',
        ]);
        // Customer CANNOT read Customer B notification
        expect((await c.query(`SELECT id FROM public.notifications WHERE id = 'notif_b_existing'`)).rows.length).toBe(0);

        // Recipient CAN mark own notification read and CANNOT delete; field-tampering UPDATE throws 42501
        await c.query(`UPDATE public.notifications SET is_read = 1 WHERE id = 'notif_a_existing'`);
        expect((await c.query(`DELETE FROM public.notifications WHERE id = 'notif_a_existing'`)).rowCount).toBe(0);
        await expect(
          c.query(`UPDATE public.notifications SET title = 'Hacked' WHERE id = 'notif_a_existing'`)
        ).rejects.toThrow(/only update is_read/i);
      });

      // 9b. Blocked: targeting another user even for own business or NULL business_id
      await runAsCustomer('usr_cust_a', 'cust_a', async (c) => {
        await expect(
          c.query(
            `INSERT INTO notifications (id, business_id, recipient_user_id, recipient_role, category, title, message)
             VALUES ('n_bad_user1', 'biz_ord', 'usr_cust_b', 'customer', 'order', 'Spam', 'Cross user')`
          )
        ).rejects.toThrow();
      });
      await runAsCustomer('usr_cust_a', 'cust_a', async (c) => {
        await expect(
          c.query(
            `INSERT INTO notifications (id, business_id, recipient_user_id, recipient_role, category, title, message)
             VALUES ('n_bad_user2', NULL, 'usr_cust_b', 'customer', 'system', 'Spam', 'Cross user null')`
          )
        ).rejects.toThrow();
      });

      // 9c. Blocked: role spoofing
      for (const badRole of ['ceo', 'manager', 'staff', 'super_admin', 'root_admin', '']) {
        await runAsCustomer('usr_cust_a', 'cust_a', async (c) => {
          await expect(
            c.query(
              `INSERT INTO notifications (id, business_id, recipient_user_id, recipient_role, category, title, message)
               VALUES ('n_bad_role', 'biz_ord', 'usr_cust_a', $1, 'order', 'Spoof', 'Role spoof')`,
              [badRole]
            )
          ).rejects.toThrow();
        });
      }

      // 9d. Blocked: unrelated business_id (even though Customer B has an order there!)
      await runAsCustomer('usr_cust_a', 'cust_a', async (c) => {
        await expect(
          c.query(
            `INSERT INTO notifications (id, business_id, recipient_user_id, recipient_role, category, title, message)
             VALUES ('n_bad_biz', 'biz_unrelated', 'usr_cust_a', 'customer', 'order', 'CrossTenant', 'Cross tenant')`
          )
        ).rejects.toThrow();
      });

      // 9e. Blocked: missing userId or missing customerId or completely unscoped session
      await runAsCustomer('usr_cust_a', null, async (c) => {
        await expect(
          c.query(
            `INSERT INTO notifications (id, business_id, recipient_user_id, recipient_role, category, title, message)
             VALUES ('n_no_cust', NULL, 'usr_cust_a', 'customer', 'system', 'NoCust', 'Missing customer setting')`
          )
        ).rejects.toThrow();
      });
      await runAsCustomer(null, 'cust_a', async (c) => {
        await expect(
          c.query(
            `INSERT INTO notifications (id, business_id, recipient_user_id, recipient_role, category, title, message)
             VALUES ('n_no_uid', NULL, 'usr_cust_a', 'customer', 'system', 'NoUid', 'Missing user setting')`
          )
        ).rejects.toThrow();
      });
      await runAsCustomer(null, null, async (c) => {
        expect((await c.query(`SELECT id FROM public.notifications`)).rows.length).toBe(0);
      });

      // 10) Unrelated application workflows remain functional: tenant & platform_admin operations + FORCE RLS table-owner check
      const tClient = await appPool.connect();
      try {
        // Tenant workflow
        await tClient.query('BEGIN');
        await tClient.query('SET LOCAL ROLE hospitality_rls_enforced');
        await tClient.query("SELECT set_config('app.current_business_id', 'biz_ord', true)");
        await tClient.query(
          `INSERT INTO notifications (id, business_id, recipient_user_id, recipient_role, category, title, message)
           VALUES ('n_tenant_staff', 'biz_ord', 'usr_staff_a', 'staff', 'ops', 'Kitchen', 'Tenant alert')`
        );
        await tClient.query(`UPDATE notifications SET title = 'Kitchen Ready' WHERE id = 'n_tenant_staff'`);
        const tRows = await tClient.query(`SELECT id FROM public.notifications ORDER BY id`);
        expect(tRows.rows.map((r) => r.id)).toEqual(['n_tenant_staff', 'notif_a_existing']);
        await expect(
          tClient.query(
            `INSERT INTO notifications (id, business_id, recipient_user_id, recipient_role, category, title, message)
             VALUES ('n_tenant_cross', 'biz_unrelated', 'usr_staff_a', 'staff', 'ops', 'X', 'Cross')`
          )
        ).rejects.toThrow();
        await tClient.query('ROLLBACK');

        // Platform admin workflow
        await tClient.query('BEGIN');
        await tClient.query('SET LOCAL ROLE hospitality_rls_enforced');
        await tClient.query("SELECT set_config('app.is_platform_admin', 'true', true)");
        await tClient.query(
          `INSERT INTO notifications (id, business_id, recipient_user_id, recipient_role, category, title, message)
           VALUES ('n_pa_ok', 'biz_unrelated', 'usr_cust_b', 'customer', 'platform', 'Admin Notice', 'Platform message')`
        );
        const paRows = await tClient.query(`SELECT id FROM public.notifications ORDER BY id`);
        expect(paRows.rows.map((r) => r.id)).toEqual(['n_pa_ok', 'notif_a_existing', 'notif_b_existing']);
        await tClient.query('ROLLBACK');
      } finally {
        tClient.release();
      }

      // Verify FORCE ROW LEVEL SECURITY blocks even a NOBYPASSRLS table owner
      await ownerPool.query(`
        CREATE ROLE nobypass_notif_owner LOGIN PASSWORD 'notif_owner_pw' NOSUPERUSER NOBYPASSRLS;
        GRANT USAGE ON SCHEMA public TO nobypass_notif_owner;
        GRANT ALL ON TABLE public.notifications TO nobypass_notif_owner;
        ALTER TABLE public.notifications OWNER TO nobypass_notif_owner;
      `);
      const nobypassOwnerPool = new Pool({
        host: cluster.host,
        port: cluster.port,
        user: 'nobypass_notif_owner',
        password: 'notif_owner_pw',
        database: dbName,
      });
      try {
        expect((await nobypassOwnerPool.query(`SELECT id FROM public.notifications`)).rows.length).toBe(0);
      } finally {
        await nobypassOwnerPool.end();
      }
    } finally {
      if (anonPool) await anonPool.end().catch(() => {});
      if (authPool) await authPool.end().catch(() => {});
      if (appPool) await appPool.end().catch(() => {});
      if (ownerPool) await ownerPool.end().catch(() => {});
      await cluster.stop();
    }
  }, 120_000);
});
