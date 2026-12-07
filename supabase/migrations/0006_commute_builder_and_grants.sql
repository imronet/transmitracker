-- 0006_commute_builder_and_grants.sql
-- Adds optional transit leg calibration prior columns, enforces explicit
-- least-privilege grants for authenticated (and zero table privileges for anon),
-- and provides an atomic SECURITY INVOKER RPC to save commutes with legs
-- without destroying surviving leg IDs or EWMA calibration history.

-- ============================================================================
-- a) Optional per-leg transit tuning columns on public.commute_legs
-- ============================================================================

ALTER TABLE public.commute_legs
  ADD COLUMN IF NOT EXISTS initial_bias_min numeric(6,2)
    CHECK (initial_bias_min IS NULL OR (initial_bias_min >= -30 AND initial_bias_min <= 60)),
  ADD COLUMN IF NOT EXISTS ciclovia_surcharge_min numeric(6,2)
    CHECK (ciclovia_surcharge_min IS NULL OR (ciclovia_surcharge_min >= 0 AND ciclovia_surcharge_min <= 60));

-- ============================================================================
-- b) Explicit least-privilege grants for authenticated (mirroring production)
-- ============================================================================

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC, anon, authenticated;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, anon, authenticated;

GRANT USAGE ON SCHEMA app_private TO authenticated;
REVOKE ALL ON ALL TABLES IN SCHEMA app_private FROM PUBLIC, anon, authenticated;

GRANT SELECT ON TABLE
  public.gtfs_snapshots,
  public.tracked_routes,
  public.tracked_stops,
  public.tracked_route_patterns,
  public.route_leg_profiles,
  public.commute_plans_today,
  public.leg_observations,
  public.leg_calibration_state,
  public.notification_outbox,
  public.worker_heartbeats,
  public.trip_checkins
TO authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.commutes,
  public.commute_legs,
  public.holiday_overrides,
  public.notification_channels
TO authenticated;

GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO authenticated;

-- ============================================================================
-- c) Atomic commute + legs save RPC (preserves surviving commute_legs.id)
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
    INSERT INTO public.commutes (
      name,
      target_arrival_sec,
      active_days_mask,
      safety_margin_min,
      z_skew,
      enabled,
      updated_at
    )
    VALUES (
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
    AND NOT (id = ANY(v_keep_ids));

  -- Shift surviving legs temporarily to avoid UNIQUE (commute_id, seq) collisions
  -- while reassigning final sequence numbers 1..M.
  UPDATE public.commute_legs
  SET seq = seq + 10000
  WHERE commute_id = v_commute_id;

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
        AND commute_id = v_commute_id;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'Commute leg % does not belong to commute %', v_leg_id, v_commute_id;
      END IF;
    ELSE
      INSERT INTO public.commute_legs (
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
