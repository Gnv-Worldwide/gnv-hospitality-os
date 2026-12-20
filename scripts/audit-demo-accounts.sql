-- Read-only audit for the known development seed tenants and their accounts.
-- Run against the production Supabase database before any cleanup.
WITH candidate_businesses AS (
  SELECT id, slug, name
  FROM public.businesses
  WHERE (id, slug) IN (
    ('biz_aurelia', 'aurelia-grand-hotel'),
    ('biz_velvet', 'velvet-ember-lounge'),
    ('biz_lagos_spice', 'lagos-spice-kitchen')
  )
),
candidate_users AS (
  SELECT DISTINCT u.id, u.email, u.full_name, u.portal_type, e.business_id
  FROM public.users u
  LEFT JOIN public.employees e ON e.user_id = u.id
  LEFT JOIN public.customers c ON c.user_id = u.id
  WHERE e.business_id IN (SELECT id FROM candidate_businesses)
     OR c.business_id IN (SELECT id FROM candidate_businesses)
     OR LOWER(u.email) IN (
       'guest@hospitality.demo',
       'ceo@aurelia.demo',
       'reception@aurelia.demo',
       'kitchen@aurelia.demo',
       'bar@aurelia.demo',
       'laundry@aurelia.demo',
       'accountant@aurelia.demo',
       'ceo@velvet.demo'
     )
)
SELECT 'business' AS record_type, b.id AS record_id, b.name AS label, b.slug AS tenant
FROM candidate_businesses b
UNION ALL
SELECT 'user', u.id, u.email || ' (' || u.full_name || ')', COALESCE(u.business_id, 'seed customer or unattached')
FROM candidate_users u
ORDER BY record_type, record_id;

-- Counts for direct tenant-owned rows. Cascading descendants are removed only
-- when the cleanup script is explicitly confirmed.
WITH candidate_businesses AS (
  SELECT id
  FROM public.businesses
  WHERE (id, slug) IN (
    ('biz_aurelia', 'aurelia-grand-hotel'),
    ('biz_velvet', 'velvet-ember-lounge'),
    ('biz_lagos_spice', 'lagos-spice-kitchen')
  )
)
SELECT
  (SELECT COUNT(*) FROM candidate_businesses) AS businesses,
  (SELECT COUNT(*) FROM public.employees WHERE business_id IN (SELECT id FROM candidate_businesses)) AS employees,
  (SELECT COUNT(*) FROM public.customers WHERE business_id IN (SELECT id FROM candidate_businesses)) AS tenant_customers,
  (SELECT COUNT(*) FROM public.users WHERE LOWER(email) IN (
    'guest@hospitality.demo',
    'ceo@aurelia.demo',
    'reception@aurelia.demo',
    'kitchen@aurelia.demo',
    'bar@aurelia.demo',
    'laundry@aurelia.demo',
    'accountant@aurelia.demo',
    'ceo@velvet.demo'
  )) AS known_seed_users;
