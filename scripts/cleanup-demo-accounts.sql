-- Safe-by-default cleanup for only the three known development seed tenants.
-- Dry-run is the default. To execute: psql "$DATABASE_URL" -v confirm_demo_cleanup=true -f scripts/cleanup-demo-accounts.sql
\set ON_ERROR_STOP on
\if :{?confirm_demo_cleanup}
\else
\set confirm_demo_cleanup false
\endif

BEGIN;

CREATE TEMP TABLE demo_cleanup_targets ON COMMIT DROP AS
SELECT id, slug
FROM public.businesses
WHERE (id, slug) IN (
  ('biz_aurelia', 'aurelia-grand-hotel'),
  ('biz_velvet', 'velvet-ember-lounge'),
  ('biz_lagos_spice', 'lagos-spice-kitchen')
);

CREATE TEMP TABLE demo_cleanup_users ON COMMIT DROP AS
SELECT DISTINCT user_id AS id
FROM public.employees
WHERE business_id IN (SELECT id FROM demo_cleanup_targets)
UNION
SELECT DISTINCT user_id
FROM public.customers
WHERE business_id IN (SELECT id FROM demo_cleanup_targets)
  AND user_id IS NOT NULL
UNION
SELECT id
FROM public.users
WHERE LOWER(email) IN (
  'guest@hospitality.demo',
  'ceo@aurelia.demo',
  'reception@aurelia.demo',
  'kitchen@aurelia.demo',
  'bar@aurelia.demo',
  'laundry@aurelia.demo',
  'accountant@aurelia.demo',
  'ceo@velvet.demo'
);

SELECT 'DRY RUN TARGET TENANTS' AS action, id, slug FROM demo_cleanup_targets ORDER BY id;
SELECT COUNT(*) AS candidate_app_users FROM demo_cleanup_users;

\if :confirm_demo_cleanup
DELETE FROM public.businesses
WHERE id IN (SELECT id FROM demo_cleanup_targets);

-- Tenant-owned records cascade from businesses first. Remove only seed users
-- now unreferenced by any remaining tenant; cascades handle their sessions/OTPs.
DELETE FROM public.users u
WHERE u.id IN (SELECT id FROM demo_cleanup_users)
  AND NOT EXISTS (SELECT 1 FROM public.employees e WHERE e.user_id = u.id)
  AND NOT EXISTS (SELECT 1 FROM public.customers c WHERE c.user_id = u.id)
  AND u.portal_type <> 'platform_admin';

COMMIT;
\echo 'Demo cleanup committed. Review Supabase Auth users and Storage separately.'
\else
ROLLBACK;
\echo 'Dry run only. Re-run with -v confirm_demo_cleanup=true to commit the listed tenant cleanup.'
\endif
