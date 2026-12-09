# Supabase Bootstrap Guide (Plane 2)

This guide explains how to initialize the TransMiTracker database on Supabase Postgres Free (500 MB storage cap), authorize the primary owner account, and manage multi-tenant member accounts with strict Row-Level Security (RLS).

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
9. `supabase/migrations/0009_multi_tenant_rls.sql`
10. `supabase/migrations/0010_invite_portal_and_telegram_tokens.sql`
11. `supabase/migrations/0011_commute_schedule_mode.sql`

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
10. Paste and execute the full contents of `supabase/migrations/0009_multi_tenant_rls.sql`.
11. Paste and execute the full contents of `supabase/migrations/0010_invite_portal_and_telegram_tokens.sql`.
12. Paste and execute the full contents of `supabase/migrations/0011_commute_schedule_mode.sql`.

## 3. Authorize the Owner and Optional Member Accounts

All tables in `public` are protected by PostgreSQL double-gate security (least-privilege `GRANT`s + Row-Level Security backed by `app_private.is_authorized_user()` and `app_private.is_owner()`).

- **Shared global tables** (`gtfs_snapshots`, `tracked_routes`, `tracked_stops`, `tracked_route_patterns`, `route_leg_profiles`, `gtfsrt_leg_telemetry`): read-only (`SELECT`) for all active authorized users (`owner` and `member`).
- **Per-user tables** (`commutes`, `commute_legs`, `holiday_overrides`, `notification_channels`, `telegram_pair_tokens`, `commute_plans_today`, `trip_checkins`, `leg_observations`, `leg_calibration_state`, `notification_outbox`): strictly isolated per `user_id = auth.uid()`.
- **Closed-beta waitlist** (`access_requests`): any signed-in Google user can submit and read their own `'pending'` request; only an active `owner` can list and review all requests atomically via `public.review_access_request(...)`.
- **Ops telemetry** (`worker_heartbeats`): read-only (`SELECT`) strictly for active `owner` accounts (rendered exclusively in `/admin`).

When upgrading an existing single-owner database, migration `0009_multi_tenant_rls.sql` automatically backfills `user_id` on all existing rows from `app_private.authorized_accounts` / `auth.users` and seeds `public.authorized_users` with `role = 'owner'` without losing any commutes or EWMA/MAD calibration state.

For a fresh deployment, authorize your primary owner email in `app_private.authorized_accounts` (auto-binds into `public.authorized_users` on first Google OAuth login via `public.ensure_authorized_user_binding()`) or insert directly into `public.authorized_users` once the user exists in `auth.users`:

```sql
INSERT INTO app_private.authorized_accounts (email, display_name, active)
VALUES ('owner@example.com', 'Primary Owner', true)
ON CONFLICT (email) DO UPDATE SET
  display_name = EXCLUDED.display_name,
  active = true;
```

To register or update a member account directly in `public.authorized_users` (using their `auth.users.id` UUID):

```sql
INSERT INTO public.authorized_users (user_id, email, role, status, max_commutes)
VALUES ('<SUPABASE-AUTH-USER-UUID>', 'member@example.com', 'member', 'active', 5)
ON CONFLICT (user_id) DO UPDATE SET
  role = EXCLUDED.role,
  status = EXCLUDED.status,
  max_commutes = EXCLUDED.max_commutes,
  updated_at = now();
```

To temporarily suspend an account without deleting their data:

```sql
UPDATE public.authorized_users
SET status = 'suspended', updated_at = now()
WHERE email = 'member@example.com';
```

## 4. Verify Pooler Connection Profiles

Configure your runtime environment variables (see `.env.example`):

- **Plane 1 (`apps/web` on Vercel Hobby)**: Use the Supavisor **Transaction Pooler** (`:6543`) via `DATABASE_URL_TRANSACTION` with `profile: "transaction"` (`prepare: false`).
- **Plane 3 (`apps/worker` on Ubuntu Docker)**: Use the Supavisor **Session Pooler** (`:5432`) via `DATABASE_URL_SESSION` with `profile: "session"` and a role with `service_role` / table owner privileges so worker queue functions (`public.claim_outbox_batch` and `public.requeue_stale_outbox`) can execute atomically.

## 5. Post-Bootstrap Verification Checklist

Run the following checks in the SQL Editor (as `postgres`) after applying migrations:

```sql
-- Confirm RLS is enabled on all 19 public tables (including access_requests and telegram_pair_tokens from 0010)
SELECT tablename, rowsecurity
FROM pg_tables
WHERE schemaname = 'public'
ORDER BY tablename;

-- Confirm partial outbox index exists
SELECT indexname, indexdef
FROM pg_indexes
WHERE schemaname = 'public'
  AND tablename = 'notification_outbox';

-- Confirm whoami, binding, atomic commute save, and owner admin RPCs exist with expected security types
SELECT routine_schema, routine_name, security_type
FROM information_schema.routines
WHERE routine_schema = 'public'
  AND routine_name IN (
    'is_current_user_authorized',
    'ensure_authorized_user_binding',
    'save_commute_with_legs',
    'review_access_request',
    'admin_list_authorized_users'
  )
ORDER BY routine_name;

-- Confirm per-commute alert timing (0007) and schedule mode (0011) columns exist on public.commutes
SELECT column_name, data_type, is_nullable, column_default
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name = 'commutes'
  AND column_name IN ('alert_lead_min', 'alert_fixed_sec', 'schedule_mode', 'target_departure_sec')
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
