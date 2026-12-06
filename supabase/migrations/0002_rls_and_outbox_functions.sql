-- 0002_rls_and_outbox_functions.sql
-- Single-owner Row-Level Security boundary and atomic outbox queue functions.

-- ============================================================================
-- a) Private authorization boundary and SECURITY DEFINER predicate
-- ============================================================================

REVOKE ALL ON SCHEMA app_private FROM PUBLIC, anon, authenticated;
REVOKE ALL ON ALL TABLES IN SCHEMA app_private FROM PUBLIC, anon, authenticated;

ALTER TABLE app_private.authorized_accounts ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION app_private.is_authorized_owner()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT
    auth.uid() IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM app_private.authorized_accounts AS a
      WHERE a.active = true
        AND lower(a.email) = lower(coalesce(auth.jwt() ->> 'email', ''))
    );
$$;

REVOKE ALL ON FUNCTION app_private.is_authorized_owner() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION app_private.is_authorized_owner() TO authenticated;

-- ============================================================================
-- b) Enable RLS and enforce owner-only policies on every public table
-- ============================================================================

DO $$
DECLARE
  tbl text;
  public_tables text[] := ARRAY[
    'gtfs_snapshots',
    'tracked_routes',
    'tracked_stops',
    'route_leg_profiles',
    'commutes',
    'commute_legs',
    'holiday_overrides',
    'commute_plans_today',
    'leg_observations',
    'leg_calibration_state',
    'notification_channels',
    'notification_outbox',
    'worker_heartbeats'
  ];
BEGIN
  FOREACH tbl IN ARRAY public_tables LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);

    EXECUTE format(
      'CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR ALL TO anon USING (false) WITH CHECK (false)',
      tbl || '_deny_anon_restrictive',
      tbl
    );

    EXECUTE format(
      'CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR ALL TO authenticated USING ((SELECT app_private.is_authorized_owner())) WITH CHECK ((SELECT app_private.is_authorized_owner()))',
      tbl || '_owner_restrictive',
      tbl
    );

    EXECUTE format(
      'CREATE POLICY %I ON public.%I AS PERMISSIVE FOR ALL TO authenticated USING ((SELECT app_private.is_authorized_owner())) WITH CHECK ((SELECT app_private.is_authorized_owner()))',
      tbl || '_owner_permissive',
      tbl
    );
  END LOOP;
END
$$;

-- ============================================================================
-- c) Atomic worker outbox queue functions (FOR UPDATE SKIP LOCKED)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.claim_outbox_batch(batch_limit integer DEFAULT 5)
RETURNS SETOF public.notification_outbox
LANGUAGE sql
VOLATILE
SECURITY INVOKER
SET search_path = ''
AS $$
  WITH next_batch AS (
    SELECT id
    FROM public.notification_outbox
    WHERE status = 'pending'
      AND scheduled_for <= now()
    ORDER BY scheduled_for ASC, created_at ASC
    LIMIT GREATEST(batch_limit, 0)
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.notification_outbox AS o
  SET
    status = 'processing',
    attempts = o.attempts + 1,
    locked_at = now()
  FROM next_batch
  WHERE o.id = next_batch.id
  RETURNING o.*;
$$;

CREATE OR REPLACE FUNCTION public.requeue_stale_outbox(stale_after_seconds integer DEFAULT 120)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  affected_count integer := 0;
BEGIN
  WITH updated AS (
    UPDATE public.notification_outbox
    SET
      status = CASE
        WHEN attempts < max_attempts THEN 'pending'
        ELSE 'dead_letter'
      END,
      locked_at = NULL,
      last_error = COALESCE(last_error, 'stale_processing_timeout')
    WHERE status = 'processing'
      AND locked_at IS NOT NULL
      AND locked_at <= now() - make_interval(secs => GREATEST(stale_after_seconds, 0))
    RETURNING 1
  )
  SELECT count(*)::integer INTO affected_count FROM updated;

  RETURN affected_count;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_outbox_batch(integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.requeue_stale_outbox(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_outbox_batch(integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.requeue_stale_outbox(integer) TO service_role;
