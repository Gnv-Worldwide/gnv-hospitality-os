# Demo account audit and cleanup

Demo cleanup is intentionally limited to the exact seed tenant IDs and slugs in
[`scripts/cleanup-demo-accounts.sql`](../scripts/cleanup-demo-accounts.sql).
Run the read-only inventory first:

```sh
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/audit-demo-accounts.sql
```

The cleanup script starts a transaction and rolls it back by default. Review
the listed tenant IDs and counts before explicitly committing:

```sh
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -v confirm_demo_cleanup=true -f scripts/cleanup-demo-accounts.sql
```

The deletion begins with the seeded businesses so tenant-owned foreign-key
cascades remove dependent data in database-enforced order. The transaction
aborts if a restrictive foreign key prevents safe deletion. The script does
not delete arbitrary businesses whose names happen to contain "demo" or "test".

## Supabase Auth users

The application currently authenticates through its `public.users` and
`public.sessions` tables; do not assume every application user also has a
Supabase Auth identity.

1. In Supabase Dashboard, open **Authentication → Users** and search for each
   exact demo email reported by the SQL audit.
2. Before deleting, match the Auth user UUID to any application-side auth ID or
   `app_metadata` reference. Do not delete by a broad `@test`/`@demo` filter.
3. If an exact demo Auth user exists and has no production tenant ownership,
   select that UUID and delete it in the dashboard. Repeat only for reviewed
   seed identities.
4. If no Auth user exists, no Supabase Auth deletion is needed; the application
   user rows and sessions are handled by the transactional cleanup.
5. Review Storage buckets separately for seed uploads. Delete only objects
   proven to belong to the exact demo tenant prefixes, then verify the live
   directory, tenants, and Auth user counts.

Never run cleanup against production until the read-only report has been
reviewed and a database backup has been verified.
