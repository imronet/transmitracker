-- 0009_multi_tenant_rls.sql
-- Multi-tenant user_id isolation, per-user RLS policies, shared global GTFS catalog,
-- authorized_users directory with owner/member roles, and quota-aware save_commute_with_legs RPC.

-- ============================================================================
-- a) Multi-tenant user directory (public.authorized_users)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.authorized_users (
  user_id uuid PRIMARY KEY,
  email text NOT NULL UNIQUE,
  role text NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'member')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  max_commutes integer NOT NULL DEFAULT 5 CHECK (max_commutes >= 1 AND max_commutes <= 50),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_authorized_users_email_lower
  ON public.authorized_users (lower(email));

-- ============================================================================
-- b) Add user_id columns to all per-user tables (nullable until backfilled)
-- ============================================================================

ALTER TABLE public.commutes
  ADD COLUMN IF NOT EXISTS user_id uuid;

ALTER TABLE public.commute_legs
  ADD COLUMN IF NOT EXISTS user_id uuid;

ALTER TABLE public.commute_plans_today
  ADD COLUMN IF NOT EXISTS user_id uuid;

ALTER TABLE public.trip_checkins
  ADD COLUMN IF NOT EXISTS user_id uuid;

ALTER TABLE public.leg_observations
  ADD COLUMN IF NOT EXISTS user_id uuid;

ALTER TABLE public.leg_calibration_state
  ADD COLUMN IF NOT EXISTS user_id uuid;

ALTER TABLE public.holiday_overrides
  ADD COLUMN IF NOT EXISTS user_id uuid;

ALTER TABLE public.notification_channels
  ADD COLUMN IF NOT EXISTS user_id uuid;

ALTER TABLE public.notification_outbox
  ADD COLUMN IF NOT EXISTS user_id uuid;

-- ============================================================================
-- c) Preserve 100% of existing single-owner data via deterministic backfill
-- ============================================================================

DO $$
DECLARE
  v_legacy_placeholder_uid CONSTANT uuid := '00000000-0000-4000-8000-000000000001'::uuid;
  v_owner_email text;
  v_owner_id uuid;
  v_auth_user_email text;
  v_existing_commutes integer := 0;
  v_has_legacy_rows boolean := false;
BEGIN
  -- 1. Check if an owner is already registered in public.authorized_users
  SELECT u.user_id, u.email
  INTO v_owner_id, v_owner_email
  FROM public.authorized_users AS u
  WHERE u.role = 'owner'
    AND u.status = 'active'
  ORDER BY u.created_at ASC, u.user_id ASC
  LIMIT 1;

  -- 2. Otherwise read the legacy single owner email from app_private.authorized_accounts
  IF v_owner_email IS NULL THEN
    SELECT lower(btrim(a.email))
    INTO v_owner_email
    FROM app_private.authorized_accounts AS a
    WHERE a.active = true
    ORDER BY a.created_at ASC, a.email ASC
    LIMIT 1;
  END IF;

  -- 3. Resolve the owner's Supabase Auth UUID from auth.users when available
  IF v_owner_id IS NULL AND to_regclass('auth.users') IS NOT NULL THEN
    IF v_owner_email IS NOT NULL THEN
      EXECUTE 'SELECT id FROM auth.users WHERE lower(email) = lower($1) ORDER BY created_at ASC LIMIT 1'
        INTO v_owner_id
        USING v_owner_email;
    END IF;

    IF v_owner_id IS NULL THEN
      EXECUTE 'SELECT id, lower(btrim(email)) FROM auth.users WHERE email IS NOT NULL ORDER BY created_at ASC LIMIT 1'
        INTO v_owner_id, v_auth_user_email;
      IF v_owner_email IS NULL THEN
        v_owner_email := v_auth_user_email;
      END IF;
    END IF;
  END IF;

  -- 4. Detect whether any per-user table already has rows that require backfilling
  SELECT (
    EXISTS (SELECT 1 FROM public.commutes WHERE user_id IS NULL)
    OR EXISTS (SELECT 1 FROM public.commute_legs WHERE user_id IS NULL)
    OR EXISTS (SELECT 1 FROM public.commute_plans_today WHERE user_id IS NULL)
    OR EXISTS (SELECT 1 FROM public.trip_checkins WHERE user_id IS NULL)
    OR EXISTS (SELECT 1 FROM public.leg_observations WHERE user_id IS NULL)
    OR EXISTS (SELECT 1 FROM public.leg_calibration_state WHERE user_id IS NULL)
    OR EXISTS (SELECT 1 FROM public.holiday_overrides WHERE user_id IS NULL)
    OR EXISTS (SELECT 1 FROM public.notification_channels WHERE user_id IS NULL)
    OR EXISTS (SELECT 1 FROM public.notification_outbox WHERE user_id IS NULL)
  ) INTO v_has_legacy_rows;

  IF v_owner_id IS NULL AND v_has_legacy_rows THEN
    v_owner_id := v_legacy_placeholder_uid;
  END IF;

  -- 5. Seed public.authorized_users for the existing owner when both UUID and email are known
  IF v_owner_id IS NOT NULL AND v_owner_email IS NOT NULL THEN
    SELECT count(*)::integer INTO v_existing_commutes FROM public.commutes;

    INSERT INTO public.authorized_users (
      user_id,
      email,
      role,
      status,
      max_commutes
    )
    VALUES (
      v_owner_id,
      lower(btrim(v_owner_email)),
      'owner',
      'active',
      GREATEST(5, LEAST(50, v_existing_commutes))
    )
    ON CONFLICT (user_id) DO NOTHING;
  END IF;

  -- 6. Backfill user_id across all per-user tables preserving parent-child integrity
  IF v_owner_id IS NOT NULL THEN
    UPDATE public.commutes
    SET user_id = v_owner_id
    WHERE user_id IS NULL;

    UPDATE public.commute_legs AS cl
    SET user_id = c.user_id
    FROM public.commutes AS c
    WHERE cl.commute_id = c.id
      AND cl.user_id IS NULL;

    UPDATE public.commute_plans_today AS p
    SET user_id = c.user_id
    FROM public.commutes AS c
    WHERE p.commute_id = c.id
      AND p.user_id IS NULL;

    UPDATE public.trip_checkins AS tc
    SET user_id = p.user_id
    FROM public.commute_plans_today AS p
    WHERE tc.plan_id = p.id
      AND tc.user_id IS NULL;

    UPDATE public.leg_observations AS lo
    SET user_id = cl.user_id
    FROM public.commute_legs AS cl
    WHERE lo.leg_id = cl.id
      AND lo.user_id IS NULL;

    UPDATE public.leg_calibration_state AS lcs
    SET user_id = cl.user_id
    FROM public.commute_legs AS cl
    WHERE lcs.leg_id = cl.id
      AND lcs.user_id IS NULL;

    UPDATE public.holiday_overrides
    SET user_id = v_owner_id
    WHERE user_id IS NULL;

    UPDATE public.notification_channels
    SET user_id = v_owner_id
    WHERE user_id IS NULL;

    UPDATE public.notification_outbox AS o
    SET user_id = nc.user_id
    FROM public.notification_channels AS nc
    WHERE o.channel_id = nc.id
      AND o.user_id IS NULL;
  END IF;
END
$$;

-- ============================================================================
-- d) Enforce NOT NULL, auth.uid() defaults on user-owned tables, keys & indexes
-- ============================================================================

ALTER TABLE public.commutes
  ALTER COLUMN user_id SET DEFAULT auth.uid(),
  ALTER COLUMN user_id SET NOT NULL;

ALTER TABLE public.commute_legs
  ALTER COLUMN user_id SET DEFAULT auth.uid(),
  ALTER COLUMN user_id SET NOT NULL;

ALTER TABLE public.holiday_overrides
  ALTER COLUMN user_id SET DEFAULT auth.uid(),
  ALTER COLUMN user_id SET NOT NULL;

ALTER TABLE public.notification_channels
  ALTER COLUMN user_id SET DEFAULT auth.uid(),
  ALTER COLUMN user_id SET NOT NULL;

ALTER TABLE public.commute_plans_today
  ALTER COLUMN user_id SET NOT NULL;

ALTER TABLE public.trip_checkins
  ALTER COLUMN user_id SET NOT NULL;

ALTER TABLE public.leg_observations
  ALTER COLUMN user_id SET NOT NULL;

ALTER TABLE public.leg_calibration_state
  ALTER COLUMN user_id SET NOT NULL;

ALTER TABLE public.notification_outbox
  ALTER COLUMN user_id SET NOT NULL;

-- Scope holiday_overrides primary key per (user_id, holiday_date) instead of global holiday_date
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.holiday_overrides'::regclass
      AND conname = 'holiday_overrides_pkey'
      AND pg_get_constraintdef(oid) = 'PRIMARY KEY (holiday_date)'
  ) THEN
    ALTER TABLE public.holiday_overrides DROP CONSTRAINT holiday_overrides_pkey;
    ALTER TABLE public.holiday_overrides ADD CONSTRAINT holiday_overrides_pkey PRIMARY KEY (user_id, holiday_date);
  END IF;
END
$$;

-- Guarantee a verified active Telegram chat_id cannot collide across two users
CREATE UNIQUE INDEX IF NOT EXISTS idx_notification_channels_unique_telegram_chat
  ON public.notification_channels ((destination_json ->> 'chat_id'))
  WHERE type = 'telegram'
    AND verified = true
    AND active = true
    AND destination_json ? 'chat_id'
    AND NULLIF(btrim(destination_json ->> 'chat_id'), '') IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_commutes_user_id
  ON public.commutes (user_id);

CREATE INDEX IF NOT EXISTS idx_commutes_user_enabled
  ON public.commutes (user_id, enabled);

CREATE INDEX IF NOT EXISTS idx_commute_legs_user_id
  ON public.commute_legs (user_id);

CREATE INDEX IF NOT EXISTS idx_commute_plans_today_user_date
  ON public.commute_plans_today (user_id, service_date);

CREATE INDEX IF NOT EXISTS idx_trip_checkins_user_id
  ON public.trip_checkins (user_id);

CREATE INDEX IF NOT EXISTS idx_leg_observations_user_recorded
  ON public.leg_observations (user_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_leg_calibration_state_user_id
  ON public.leg_calibration_state (user_id);

CREATE INDEX IF NOT EXISTS idx_notification_channels_user_id
  ON public.notification_channels (user_id);

CREATE INDEX IF NOT EXISTS idx_notification_outbox_user_id
  ON public.notification_outbox (user_id);

-- ============================================================================
-- e) Multi-tenant SECURITY DEFINER authorization helpers (SET search_path = '')
-- ============================================================================

CREATE OR REPLACE FUNCTION app_private.is_authorized_user()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT
    auth.uid() IS NOT NULL
    AND (
      EXISTS (
        SELECT 1
        FROM public.authorized_users AS u
        WHERE u.user_id = auth.uid()
          AND u.status = 'active'
      )
      OR (
        NOT EXISTS (
          SELECT 1
          FROM public.authorized_users AS u
          WHERE u.user_id = auth.uid()
            OR lower(u.email) = lower(coalesce(auth.jwt() ->> 'email', ''))
        )
        AND EXISTS (
          SELECT 1
          FROM app_private.authorized_accounts AS a
          WHERE a.active = true
            AND lower(a.email) = lower(coalesce(auth.jwt() ->> 'email', ''))
        )
      )
    );
$$;

CREATE OR REPLACE FUNCTION app_private.is_owner()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT
    auth.uid() IS NOT NULL
    AND (
      EXISTS (
        SELECT 1
        FROM public.authorized_users AS u
        WHERE u.user_id = auth.uid()
          AND u.role = 'owner'
          AND u.status = 'active'
      )
      OR (
        NOT EXISTS (
          SELECT 1
          FROM public.authorized_users AS u
          WHERE u.user_id = auth.uid()
            OR lower(u.email) = lower(coalesce(auth.jwt() ->> 'email', ''))
        )
        AND EXISTS (
          SELECT 1
          FROM app_private.authorized_accounts AS a
          WHERE a.active = true
            AND lower(a.email) = lower(coalesce(auth.jwt() ->> 'email', ''))
        )
      )
    );
$$;

-- Backward-compatible alias delegating to app_private.is_owner()
CREATE OR REPLACE FUNCTION app_private.is_authorized_owner()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT app_private.is_owner();
$$;

CREATE OR REPLACE FUNCTION public.is_current_user_authorized()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT app_private.is_authorized_user();
$$;

-- First-login bootstrap helper: binds a legacy active owner from
-- app_private.authorized_accounts into public.authorized_users cleanly
-- (and migrates any placeholder UUID rows if 0009 ran before first OAuth login).
CREATE OR REPLACE FUNCTION public.ensure_authorized_user_binding()
RETURNS SETOF public.authorized_users
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_legacy_placeholder_uid CONSTANT uuid := '00000000-0000-4000-8000-000000000001'::uuid;
  v_uid uuid;
  v_email text;
  v_existing public.authorized_users%ROWTYPE;
  v_is_legacy_owner boolean := false;
  v_placeholder_exists boolean := false;
  v_email_claimed boolean := false;
BEGIN
  v_uid := auth.uid();
  IF v_uid IS NULL THEN
    RETURN;
  END IF;

  SELECT * INTO v_existing
  FROM public.authorized_users
  WHERE user_id = v_uid
  LIMIT 1;

  IF FOUND THEN
    RETURN NEXT v_existing;
    RETURN;
  END IF;

  v_email := lower(btrim(coalesce(auth.jwt() ->> 'email', '')));
  IF v_email = '' THEN
    RETURN;
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM app_private.authorized_accounts AS a
    WHERE a.active = true
      AND lower(a.email) = v_email
  ) INTO v_is_legacy_owner;

  IF NOT v_is_legacy_owner THEN
    RETURN;
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM public.authorized_users AS u
    WHERE u.user_id = v_legacy_placeholder_uid
      AND lower(u.email) = v_email
  ) INTO v_placeholder_exists;

  IF v_placeholder_exists THEN
    UPDATE public.authorized_users
    SET user_id = v_uid, updated_at = now()
    WHERE user_id = v_legacy_placeholder_uid;

    UPDATE public.commutes SET user_id = v_uid WHERE user_id = v_legacy_placeholder_uid;
    UPDATE public.commute_legs SET user_id = v_uid WHERE user_id = v_legacy_placeholder_uid;
    UPDATE public.commute_plans_today SET user_id = v_uid WHERE user_id = v_legacy_placeholder_uid;
    UPDATE public.trip_checkins SET user_id = v_uid WHERE user_id = v_legacy_placeholder_uid;
    UPDATE public.leg_observations SET user_id = v_uid WHERE user_id = v_legacy_placeholder_uid;
    UPDATE public.leg_calibration_state SET user_id = v_uid WHERE user_id = v_legacy_placeholder_uid;
    UPDATE public.holiday_overrides SET user_id = v_uid WHERE user_id = v_legacy_placeholder_uid;
    UPDATE public.notification_channels SET user_id = v_uid WHERE user_id = v_legacy_placeholder_uid;
    UPDATE public.notification_outbox SET user_id = v_uid WHERE user_id = v_legacy_placeholder_uid;
  ELSE
    SELECT EXISTS (
      SELECT 1
      FROM public.authorized_users AS u
      WHERE lower(u.email) = v_email
    ) INTO v_email_claimed;

    IF NOT v_email_claimed THEN
      INSERT INTO public.authorized_users (
        user_id,
        email,
        role,
        status,
        max_commutes
      )
      VALUES (
        v_uid,
        v_email,
        'owner',
        'active',
        5
      )
      ON CONFLICT (user_id) DO NOTHING;
    END IF;
  END IF;

  RETURN QUERY
  SELECT *
  FROM public.authorized_users
  WHERE user_id = v_uid
  LIMIT 1;
END;
$$;

-- ============================================================================
-- f) Replace single-owner RLS policies with multi-tenant per-user + shared rules
-- ============================================================================

DO $$
DECLARE
  pol record;
  tbl text;
  all_public_tables text[] := ARRAY[
    'authorized_users',
    'gtfs_snapshots',
    'tracked_routes',
    'tracked_stops',
    'tracked_route_patterns',
    'route_leg_profiles',
    'gtfsrt_leg_telemetry',
    'worker_heartbeats',
    'commutes',
    'commute_legs',
    'holiday_overrides',
    'notification_channels',
    'commute_plans_today',
    'trip_checkins',
    'leg_observations',
    'leg_calibration_state',
    'notification_outbox'
  ];
  shared_catalog_tables text[] := ARRAY[
    'gtfs_snapshots',
    'tracked_routes',
    'tracked_stops',
    'tracked_route_patterns',
    'route_leg_profiles',
    'gtfsrt_leg_telemetry'
  ];
  user_crud_tables text[] := ARRAY[
    'commutes',
    'holiday_overrides',
    'notification_channels'
  ];
  user_readonly_tables text[] := ARRAY[
    'commute_plans_today',
    'trip_checkins',
    'leg_observations',
    'leg_calibration_state',
    'notification_outbox'
  ];
BEGIN
  -- Drop all existing policies in public schema so no stale single-owner policy remains
  FOR pol IN
    SELECT tablename, policyname
    FROM pg_policies
    WHERE schemaname = 'public'
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', pol.policyname, pol.tablename);
  END LOOP;

  -- Enable RLS and deny anon across all 17 public tables
  FOREACH tbl IN ARRAY all_public_tables LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR ALL TO anon USING (false) WITH CHECK (false)',
      tbl || '_deny_anon_restrictive',
      tbl
    );
  END LOOP;

  -- 1. Shared global GTFS catalog & live transit telemetry: SELECT for all active authorized users
  FOREACH tbl IN ARRAY shared_catalog_tables LOOP
    EXECUTE format(
      'CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR SELECT TO authenticated USING ((SELECT app_private.is_authorized_user()))',
      tbl || '_authorized_select_restrictive',
      tbl
    );
    EXECUTE format(
      'CREATE POLICY %I ON public.%I AS PERMISSIVE FOR SELECT TO authenticated USING ((SELECT app_private.is_authorized_user()))',
      tbl || '_authorized_select_permissive',
      tbl
    );
  END LOOP;

  -- 2. Ops / worker health telemetry: SELECT strictly for active owner
  EXECUTE 'CREATE POLICY worker_heartbeats_owner_select_restrictive ON public.worker_heartbeats AS RESTRICTIVE FOR SELECT TO authenticated USING ((SELECT app_private.is_owner()))';
  EXECUTE 'CREATE POLICY worker_heartbeats_owner_select_permissive ON public.worker_heartbeats AS PERMISSIVE FOR SELECT TO authenticated USING ((SELECT app_private.is_owner()))';

  -- 3. User-owned CRUD tables: strictly scoped to auth.uid()
  FOREACH tbl IN ARRAY user_crud_tables LOOP
    EXECUTE format(
      'CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR ALL TO authenticated USING ((SELECT app_private.is_authorized_user()) AND user_id = auth.uid()) WITH CHECK ((SELECT app_private.is_authorized_user()) AND user_id = auth.uid())',
      tbl || '_user_crud_restrictive',
      tbl
    );
    EXECUTE format(
      'CREATE POLICY %I ON public.%I AS PERMISSIVE FOR ALL TO authenticated USING ((SELECT app_private.is_authorized_user()) AND user_id = auth.uid()) WITH CHECK ((SELECT app_private.is_authorized_user()) AND user_id = auth.uid())',
      tbl || '_user_crud_permissive',
      tbl
    );
  END LOOP;

  -- 4. User-owned commute_legs: strictly scoped to auth.uid() AND parent commute owned by auth.uid()
  EXECUTE $sql$
    CREATE POLICY commute_legs_user_crud_restrictive
      ON public.commute_legs
      AS RESTRICTIVE
      FOR ALL
      TO authenticated
      USING (
        (SELECT app_private.is_authorized_user())
        AND user_id = auth.uid()
      )
      WITH CHECK (
        (SELECT app_private.is_authorized_user())
        AND user_id = auth.uid()
        AND EXISTS (
          SELECT 1
          FROM public.commutes AS c
          WHERE c.id = commute_legs.commute_id
            AND c.user_id = auth.uid()
        )
      )
  $sql$;

  EXECUTE $sql$
    CREATE POLICY commute_legs_user_crud_permissive
      ON public.commute_legs
      AS PERMISSIVE
      FOR ALL
      TO authenticated
      USING (
        (SELECT app_private.is_authorized_user())
        AND user_id = auth.uid()
      )
      WITH CHECK (
        (SELECT app_private.is_authorized_user())
        AND user_id = auth.uid()
        AND EXISTS (
          SELECT 1
          FROM public.commutes AS c
          WHERE c.id = commute_legs.commute_id
            AND c.user_id = auth.uid()
        )
      )
  $sql$;

  -- 5. Worker-written, user-readable tables: SELECT strictly scoped to auth.uid()
  FOREACH tbl IN ARRAY user_readonly_tables LOOP
    EXECUTE format(
      'CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR SELECT TO authenticated USING ((SELECT app_private.is_authorized_user()) AND user_id = auth.uid())',
      tbl || '_user_select_restrictive',
      tbl
    );
    EXECUTE format(
      'CREATE POLICY %I ON public.%I AS PERMISSIVE FOR SELECT TO authenticated USING ((SELECT app_private.is_authorized_user()) AND user_id = auth.uid())',
      tbl || '_user_select_permissive',
      tbl
    );
  END LOOP;

  -- 6. authorized_users directory: user reads own row; owner reads/inserts/updates all rows
  EXECUTE $sql$
    CREATE POLICY authorized_users_select_restrictive
      ON public.authorized_users
      AS RESTRICTIVE
      FOR SELECT
      TO authenticated
      USING (
        ((SELECT app_private.is_authorized_user()) AND user_id = auth.uid())
        OR (SELECT app_private.is_owner())
      )
  $sql$;

  EXECUTE $sql$
    CREATE POLICY authorized_users_select_permissive
      ON public.authorized_users
      AS PERMISSIVE
      FOR SELECT
      TO authenticated
      USING (
        ((SELECT app_private.is_authorized_user()) AND user_id = auth.uid())
        OR (SELECT app_private.is_owner())
      )
  $sql$;

  EXECUTE $sql$
    CREATE POLICY authorized_users_owner_insert_restrictive
      ON public.authorized_users
      AS RESTRICTIVE
      FOR INSERT
      TO authenticated
      WITH CHECK ((SELECT app_private.is_owner()))
  $sql$;

  EXECUTE $sql$
    CREATE POLICY authorized_users_owner_insert_permissive
      ON public.authorized_users
      AS PERMISSIVE
      FOR INSERT
      TO authenticated
      WITH CHECK ((SELECT app_private.is_owner()))
  $sql$;

  EXECUTE $sql$
    CREATE POLICY authorized_users_owner_update_restrictive
      ON public.authorized_users
      AS RESTRICTIVE
      FOR UPDATE
      TO authenticated
      USING ((SELECT app_private.is_owner()))
      WITH CHECK ((SELECT app_private.is_owner()))
  $sql$;

  EXECUTE $sql$
    CREATE POLICY authorized_users_owner_update_permissive
      ON public.authorized_users
      AS PERMISSIVE
      FOR UPDATE
      TO authenticated
      USING ((SELECT app_private.is_owner()))
      WITH CHECK ((SELECT app_private.is_owner()))
  $sql$;
END
$$;

-- ============================================================================
-- g) Double-gate least-privilege GRANTs for authenticated (zero grants for anon)
-- ============================================================================

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC, anon, authenticated;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, anon, authenticated;

GRANT USAGE ON SCHEMA app_private TO authenticated;
REVOKE ALL ON ALL TABLES IN SCHEMA app_private FROM PUBLIC, anon, authenticated;

-- Shared global GTFS catalog, live telemetry, ops telemetry, and worker-written user tables: SELECT only
GRANT SELECT ON TABLE
  public.gtfs_snapshots,
  public.tracked_routes,
  public.tracked_stops,
  public.tracked_route_patterns,
  public.route_leg_profiles,
  public.gtfsrt_leg_telemetry,
  public.worker_heartbeats,
  public.commute_plans_today,
  public.trip_checkins,
  public.leg_observations,
  public.leg_calibration_state,
  public.notification_outbox
TO authenticated;

-- User-owned CRUD tables
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.commutes,
  public.commute_legs,
  public.holiday_overrides,
  public.notification_channels
TO authenticated;

-- User directory (owner can SELECT/INSERT/UPDATE; members SELECT own row via RLS)
GRANT SELECT, INSERT, UPDATE ON TABLE
  public.authorized_users
TO authenticated;

GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO authenticated;

-- Function execution grants
REVOKE ALL ON FUNCTION app_private.is_authorized_user() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION app_private.is_authorized_user() TO authenticated;

REVOKE ALL ON FUNCTION app_private.is_owner() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION app_private.is_owner() TO authenticated;

REVOKE ALL ON FUNCTION app_private.is_authorized_owner() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION app_private.is_authorized_owner() TO authenticated;

REVOKE ALL ON FUNCTION public.is_current_user_authorized() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.is_current_user_authorized() TO authenticated;

REVOKE ALL ON FUNCTION public.ensure_authorized_user_binding() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ensure_authorized_user_binding() TO authenticated;

-- ============================================================================
-- h) Multi-tenant save_commute_with_legs RPC (SECURITY INVOKER, quota + ownership)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.save_commute_with_legs(
  p_commute_id uuid,
  p_commute jsonb,
  p_legs jsonb
)
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_user_id uuid;
  v_max_commutes integer;
  v_current_commutes integer;
  v_commute_id uuid;
  v_name text;
  v_target_arrival_sec integer;
  v_active_days_mask smallint;
  v_safety_margin_min smallint;
  v_z_skew numeric(4,2);
  v_enabled boolean;
  v_keep_ids uuid[];
  v_submitted_id_count integer;
  v_distinct_id_count integer;
  v_seq smallint;
  v_leg jsonb;
  v_leg_id_text text;
  v_leg_id uuid;
  v_leg_type text;
  v_route_id text;
  v_origin_stop_id text;
  v_dest_stop_id text;
  v_default_minutes numeric(6,2);
  v_cv_h_prior numeric(4,2);
  v_initial_bias_min numeric(6,2);
  v_ciclovia_surcharge_min numeric(6,2);
BEGIN
  v_user_id := auth.uid();
  IF v_user_id IS NULL OR NOT app_private.is_authorized_user() THEN
    RAISE EXCEPTION 'Unauthorized: active authorized account required';
  END IF;

  IF p_commute IS NULL OR jsonb_typeof(p_commute) <> 'object' THEN
    RAISE EXCEPTION 'p_commute must be a JSON object';
  END IF;

  IF p_legs IS NULL OR jsonb_typeof(p_legs) <> 'array' OR jsonb_array_length(p_legs) < 1 THEN
    RAISE EXCEPTION 'p_legs must be a non-empty JSON array';
  END IF;

  v_name := btrim(COALESCE(p_commute ->> 'name', ''));
  IF length(v_name) < 1 OR length(v_name) > 80 THEN
    RAISE EXCEPTION 'Commute name must be between 1 and 80 characters';
  END IF;

  v_target_arrival_sec := (p_commute ->> 'target_arrival_sec')::integer;
  v_active_days_mask := (p_commute ->> 'active_days_mask')::smallint;
  v_safety_margin_min := COALESCE(NULLIF(p_commute ->> 'safety_margin_min', '')::smallint, 5);
  v_z_skew := COALESCE(NULLIF(p_commute ->> 'z_skew', '')::numeric(4,2), 1.40);
  v_enabled := COALESCE(NULLIF(p_commute ->> 'enabled', '')::boolean, true);

  IF p_commute_id IS NULL THEN
    SELECT COALESCE(
      (
        SELECT u.max_commutes
        FROM public.authorized_users AS u
        WHERE u.user_id = v_user_id
          AND u.status = 'active'
      ),
      5
    ) INTO v_max_commutes;

    SELECT count(*)::integer INTO v_current_commutes
    FROM public.commutes
    WHERE user_id = v_user_id;

    IF v_current_commutes >= v_max_commutes THEN
      RAISE EXCEPTION 'Commute quota exceeded (%/%). Delete an existing commute before adding another.',
        v_current_commutes,
        v_max_commutes;
    END IF;

    INSERT INTO public.commutes (
      user_id,
      name,
      target_arrival_sec,
      active_days_mask,
      safety_margin_min,
      z_skew,
      enabled,
      updated_at
    )
    VALUES (
      v_user_id,
      v_name,
      v_target_arrival_sec,
      v_active_days_mask,
      v_safety_margin_min,
      v_z_skew,
      v_enabled,
      now()
    )
    RETURNING id INTO v_commute_id;
  ELSE
    UPDATE public.commutes
    SET
      name = v_name,
      target_arrival_sec = v_target_arrival_sec,
      active_days_mask = v_active_days_mask,
      safety_margin_min = v_safety_margin_min,
      z_skew = v_z_skew,
      enabled = v_enabled,
      updated_at = now()
    WHERE id = p_commute_id
      AND user_id = v_user_id
    RETURNING id INTO v_commute_id;

    IF v_commute_id IS NULL THEN
      RAISE EXCEPTION 'Commute % not found or not accessible', p_commute_id;
    END IF;
  END IF;

  SELECT
    COALESCE(array_agg((elem ->> 'id')::uuid), '{}'::uuid[]),
    count(*)::integer,
    count(DISTINCT (elem ->> 'id')::uuid)::integer
  INTO v_keep_ids, v_submitted_id_count, v_distinct_id_count
  FROM jsonb_array_elements(p_legs) AS elem
  WHERE NULLIF(btrim(COALESCE(elem ->> 'id', '')), '') IS NOT NULL;

  IF v_submitted_id_count <> v_distinct_id_count THEN
    RAISE EXCEPTION 'Duplicate leg IDs submitted in p_legs';
  END IF;

  -- Remove only legs omitted from the submitted array so surviving legs retain
  -- their UUID and attached leg_observations / leg_calibration_state history.
  DELETE FROM public.commute_legs
  WHERE commute_id = v_commute_id
    AND user_id = v_user_id
    AND NOT (id = ANY(v_keep_ids));

  -- Shift surviving legs temporarily to avoid UNIQUE (commute_id, seq) collisions
  -- while reassigning final sequence numbers 1..M.
  UPDATE public.commute_legs
  SET seq = seq + 10000
  WHERE commute_id = v_commute_id
    AND user_id = v_user_id;

  FOR v_seq, v_leg IN
    SELECT ord::smallint, elem
    FROM jsonb_array_elements(p_legs) WITH ORDINALITY AS t(elem, ord)
  LOOP
    IF jsonb_typeof(v_leg) <> 'object' THEN
      RAISE EXCEPTION 'Each leg entry must be a JSON object';
    END IF;

    v_leg_type := btrim(COALESCE(v_leg ->> 'leg_type', ''));
    v_default_minutes := (v_leg ->> 'default_minutes')::numeric(6,2);

    IF v_leg_type = 'transit' THEN
      v_route_id := NULLIF(btrim(COALESCE(v_leg ->> 'route_id', '')), '');
      v_origin_stop_id := NULLIF(btrim(COALESCE(v_leg ->> 'origin_stop_id', '')), '');
      v_dest_stop_id := NULLIF(btrim(COALESCE(v_leg ->> 'dest_stop_id', '')), '');

      IF v_route_id IS NULL OR v_origin_stop_id IS NULL OR v_dest_stop_id IS NULL THEN
        RAISE EXCEPTION 'Transit leg at seq % requires route_id, origin_stop_id, and dest_stop_id', v_seq;
      END IF;

      IF v_origin_stop_id = v_dest_stop_id THEN
        RAISE EXCEPTION 'Transit leg at seq % must have distinct origin and destination stops', v_seq;
      END IF;

      v_cv_h_prior := NULLIF(btrim(COALESCE(v_leg ->> 'cv_h_prior', '')), '')::numeric(4,2);
      v_initial_bias_min := NULLIF(btrim(COALESCE(v_leg ->> 'initial_bias_min', '')), '')::numeric(6,2);
      v_ciclovia_surcharge_min := NULLIF(btrim(COALESCE(v_leg ->> 'ciclovia_surcharge_min', '')), '')::numeric(6,2);
    ELSE
      v_route_id := NULL;
      v_origin_stop_id := NULL;
      v_dest_stop_id := NULL;
      v_cv_h_prior := NULL;
      v_initial_bias_min := NULL;
      v_ciclovia_surcharge_min := NULL;
    END IF;

    v_leg_id_text := NULLIF(btrim(COALESCE(v_leg ->> 'id', '')), '');

    IF v_leg_id_text IS NOT NULL THEN
      v_leg_id := v_leg_id_text::uuid;

      UPDATE public.commute_legs
      SET
        seq = v_seq,
        leg_type = v_leg_type,
        route_id = v_route_id,
        origin_stop_id = v_origin_stop_id,
        dest_stop_id = v_dest_stop_id,
        default_minutes = v_default_minutes,
        cv_h_prior = v_cv_h_prior,
        initial_bias_min = v_initial_bias_min,
        ciclovia_surcharge_min = v_ciclovia_surcharge_min
      WHERE id = v_leg_id
        AND commute_id = v_commute_id
        AND user_id = v_user_id;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'Commute leg % does not belong to commute %', v_leg_id, v_commute_id;
      END IF;
    ELSE
      INSERT INTO public.commute_legs (
        user_id,
        commute_id,
        seq,
        leg_type,
        route_id,
        origin_stop_id,
        dest_stop_id,
        default_minutes,
        cv_h_prior,
        initial_bias_min,
        ciclovia_surcharge_min
      )
      VALUES (
        v_user_id,
        v_commute_id,
        v_seq,
        v_leg_type,
        v_route_id,
        v_origin_stop_id,
        v_dest_stop_id,
        v_default_minutes,
        v_cv_h_prior,
        v_initial_bias_min,
        v_ciclovia_surcharge_min
      );
    END IF;
  END LOOP;

  RETURN v_commute_id;
END;
$$;

REVOKE ALL ON FUNCTION public.save_commute_with_legs(uuid, jsonb, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_commute_with_legs(uuid, jsonb, jsonb) TO authenticated;
