# Supabase Bootstrap Guide (Plane 2)

This guide explains how to initialize the TransMiTracker database on Supabase Postgres Free (500 MB storage cap) and authorize the single owner account.

## 1. Prerequisites

- A Supabase project on the Free tier.
- Either the Supabase CLI (`supabase`) linked to your project, or access to the Supabase Dashboard SQL Editor.
- Your single-owner login email already enabled in Supabase Auth (Google OAuth PKCE).

## 2. Apply SQL Migrations in Order

Apply the files under `supabase/migrations/` strictly in numeric order:

1. `supabase/migrations/0001_initial_schema.sql`
2. `supabase/migrations/0002_rls_and_outbox_functions.sql`
3. `supabase/migrations/0003_route_patterns.sql`
4. `supabase/migrations/0004_trip_checkins.sql`
5. `supabase/migrations/0005_whoami_rpc.sql`
6. `supabase/migrations/0006_commute_builder_and_grants.sql`
7. `supabase/migrations/0007_commute_alert_timing.sql`
8. `supabase/migrations/0008_gtfsrt_leg_telemetry.sql`

### Option A: Supabase CLI (Recommended)

```bash
supabase login
supabase link --project-ref <YOUR-PROJECT-REF>
supabase db push
```

### Option B: Supabase Dashboard SQL Editor

1. Open **SQL Editor** in your Supabase project dashboard.
2. Paste and execute the full contents of `supabase/migrations/0001_initial_schema.sql`.
3. Paste and execute the full contents of `supabase/migrations/0002_rls_and_outbox_functions.sql`.
4. Paste and execute the full contents of `supabase/migrations/0003_route_patterns.sql`.
5. Paste and execute the full contents of `supabase/migrations/0004_trip_checkins.sql`.
6. Paste and execute the full contents of `supabase/migrations/0005_whoami_rpc.sql`.
7. Paste and execute the full contents of `supabase/migrations/0006_commute_builder_and_grants.sql`.
8. Paste and execute the full contents of `supabase/migrations/0007_commute_alert_timing.sql`.
9. Paste and execute the full contents of `supabase/migrations/0008_gtfsrt_leg_telemetry.sql`.

## 3. Authorize the Single Owner Account

All tables in `public` are protected by Row-Level Security (RLS) backed by `app_private.is_authorized_owner()`. Until an active account is registered in `app_private.authorized_accounts`, every `anon` and `authenticated` request returns zero rows and cannot write.

Run the following SQL as `postgres` in the Supabase SQL Editor, replacing the placeholder email with your real Supabase Auth email:

```sql
INSERT INTO app_private.authorized_accounts (email, display_name, active)
VALUES ('owner@example.com', 'Primary Owner', true)
ON CONFLICT (email) DO UPDATE SET
  display_name = EXCLUDED.display_name,
  active = true;
```

To temporarily revoke access without deleting the record:

```sql
UPDATE app_private.authorized_accounts
SET active = false
WHERE email = 'owner@example.com';
```

## 4. Verify Pooler Connection Profiles

Configure your runtime environment variables (see `.env.example`):

- **Plane 1 (`apps/web` on Vercel Hobby)**: Use the Supavisor **Transaction Pooler** (`:6543`) via `DATABASE_URL_TRANSACTION` with `profile: "transaction"` (`prepare: false`).
- **Plane 3 (`apps/worker` on Ubuntu Docker)**: Use the Supavisor **Session Pooler** (`:5432`) via `DATABASE_URL_SESSION` with `profile: "session"` and a role with `service_role` / table owner privileges so worker queue functions (`public.claim_outbox_batch` and `public.requeue_stale_outbox`) can execute atomically.

## 5. Post-Bootstrap Verification Checklist

Run the following checks in the SQL Editor (as `postgres`) after applying migrations:

```sql
-- Confirm RLS is enabled on all 16 public tables
SELECT tablename, rowsecurity
FROM pg_tables
WHERE schemaname = 'public'
ORDER BY tablename;

-- Confirm partial outbox index exists
SELECT indexname, indexdef
FROM pg_indexes
WHERE schemaname = 'public'
  AND tablename = 'notification_outbox';

-- Confirm whoami and atomic commute save RPCs exist with expected security types
SELECT routine_schema, routine_name, security_type
FROM information_schema.routines
WHERE routine_schema = 'public'
  AND routine_name IN ('is_current_user_authorized', 'save_commute_with_legs')
ORDER BY routine_name;

-- Confirm per-commute alert timing columns exist on public.commutes (0007)
SELECT column_name, data_type, is_nullable, column_default
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name = 'commutes'
  AND column_name IN ('alert_lead_min', 'alert_fixed_sec')
ORDER BY column_name;

-- Confirm compact GTFS-RT telemetry table and SELECT grant exist (0008)
SELECT tablename, rowsecurity
FROM pg_tables
WHERE schemaname = 'public'
  AND tablename = 'gtfsrt_leg_telemetry';

SELECT grantee, privilege_type
FROM information_schema.role_table_grants
WHERE table_schema = 'public'
  AND table_name = 'gtfsrt_leg_telemetry'
  AND grantee IN ('anon', 'authenticated')
ORDER BY grantee, privilege_type;
```
