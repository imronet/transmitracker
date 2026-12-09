-- 0011_commute_schedule_mode.sql
-- Native departure-anchored (Forward ETA) commute scheduling mode on public.commutes
-- and schedule-mode-aware public.save_commute_with_legs RPC preserving RLS ownership,
-- quota enforcement, and in-place commute_legs.id calibration history.

-- ============================================================================
-- a) Add schedule_mode and target_departure_sec columns + constraints
-- ============================================================================

ALTER TABLE public.commutes
  ADD COLUMN IF NOT EXISTS schedule_mode text NOT NULL DEFAULT 'backward';

ALTER TABLE public.commutes
  ADD COLUMN IF NOT EXISTS target_departure_sec integer NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.commutes'::regclass
      AND conname = 'commutes_schedule_mode_check'
  ) THEN
    ALTER TABLE public.commutes
      ADD CONSTRAINT commutes_schedule_mode_check
      CHECK (schedule_mode IN ('backward', 'forward'));
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.commutes'::regclass
      AND conname = 'commutes_target_departure_sec_check'
  ) THEN
    ALTER TABLE public.commutes
      ADD CONSTRAINT commutes_target_departure_sec_check
      CHECK (target_departure_sec BETWEEN 0 AND 86399);
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.commutes'::regclass
      AND conname = 'commutes_forward_requires_departure_check'
  ) THEN
    ALTER TABLE public.commutes
      ADD CONSTRAINT commutes_forward_requires_departure_check
      CHECK (schedule_mode <> 'forward' OR target_departure_sec IS NOT NULL);
  END IF;
END
$$;

-- ============================================================================
-- b) Update save_commute_with_legs RPC with p_schedule_mode & p_target_departure_sec
-- ============================================================================

DROP FUNCTION IF EXISTS public.save_commute_with_legs(uuid, jsonb, jsonb);

CREATE OR REPLACE FUNCTION public.save_commute_with_legs(
  p_commute_id uuid,
  p_commute jsonb,
  p_legs jsonb,
  p_schedule_mode text DEFAULT 'backward',
  p_target_departure_sec integer DEFAULT NULL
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
  v_schedule_mode text;
  v_target_arrival_sec integer;
  v_existing_target_arrival_sec integer;
  v_target_departure_sec integer;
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

  v_schedule_mode := lower(btrim(COALESCE(NULLIF(p_schedule_mode, ''), 'backward')));
  IF v_schedule_mode = 'backward'
     AND p_target_departure_sec IS NULL
     AND NULLIF(btrim(COALESCE(p_commute ->> 'schedule_mode', '')), '') IS NOT NULL THEN
    v_schedule_mode := lower(btrim(p_commute ->> 'schedule_mode'));
  END IF;

  IF v_schedule_mode NOT IN ('backward', 'forward') THEN
    RAISE EXCEPTION 'Invalid schedule_mode "%": expected backward or forward', v_schedule_mode;
  END IF;

  v_target_departure_sec := COALESCE(
    p_target_departure_sec,
    NULLIF(btrim(COALESCE(p_commute ->> 'target_departure_sec', '')), '')::integer
  );
  v_target_arrival_sec := NULLIF(btrim(COALESCE(p_commute ->> 'target_arrival_sec', '')), '')::integer;

  IF v_schedule_mode = 'forward' THEN
    IF v_target_departure_sec IS NULL OR v_target_departure_sec < 0 OR v_target_departure_sec > 86399 THEN
      RAISE EXCEPTION 'target_departure_sec must be an integer between 0 and 86399 when schedule_mode is forward';
    END IF;

    IF v_target_arrival_sec IS NULL THEN
      IF p_commute_id IS NOT NULL THEN
        SELECT c.target_arrival_sec
        INTO v_existing_target_arrival_sec
        FROM public.commutes AS c
        WHERE c.id = p_commute_id
          AND c.user_id = v_user_id;

        v_target_arrival_sec := COALESCE(v_existing_target_arrival_sec, v_target_departure_sec);
      ELSE
        v_target_arrival_sec := v_target_departure_sec;
      END IF;
    ELSIF v_target_arrival_sec < 0 OR v_target_arrival_sec > 86399 THEN
      RAISE EXCEPTION 'target_arrival_sec must be an integer between 0 and 86399';
    END IF;
  ELSE
    IF v_target_arrival_sec IS NULL OR v_target_arrival_sec < 0 OR v_target_arrival_sec > 86399 THEN
      RAISE EXCEPTION 'target_arrival_sec must be an integer between 0 and 86399 when schedule_mode is backward';
    END IF;

    IF v_target_departure_sec IS NOT NULL AND (v_target_departure_sec < 0 OR v_target_departure_sec > 86399) THEN
      RAISE EXCEPTION 'target_departure_sec must be NULL or an integer between 0 and 86399';
    END IF;
  END IF;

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
      schedule_mode,
      target_arrival_sec,
      target_departure_sec,
      active_days_mask,
      safety_margin_min,
      z_skew,
      enabled,
      updated_at
    )
    VALUES (
      v_user_id,
      v_name,
      v_schedule_mode,
      v_target_arrival_sec,
      v_target_departure_sec,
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
      schedule_mode = v_schedule_mode,
      target_arrival_sec = v_target_arrival_sec,
      target_departure_sec = v_target_departure_sec,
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

REVOKE ALL ON FUNCTION public.save_commute_with_legs(uuid, jsonb, jsonb, text, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_commute_with_legs(uuid, jsonb, jsonb, text, integer) TO authenticated;
