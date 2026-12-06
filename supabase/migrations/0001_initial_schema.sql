-- 0001_initial_schema.sql
-- TransMiTracker initial relational schema (Plane 2 - Supabase Postgres Free).
-- Designed for compact storage (< 500 MB cap): filtered GTFS catalog only,
-- never full stop_times.txt.

-- ============================================================================
-- a) Private schema for single-owner authorization
-- ============================================================================

CREATE SCHEMA IF NOT EXISTS app_private;

CREATE TABLE app_private.authorized_accounts (
  email text PRIMARY KEY,
  display_name text,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ============================================================================
-- b) Filtered GTFS catalog (subscribed routes and stops only)
-- ============================================================================

CREATE TABLE public.gtfs_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  version_date date NOT NULL,
  source_url text NOT NULL,
  sha256 text NOT NULL,
  loaded_at timestamptz NOT NULL DEFAULT now(),
  is_active boolean NOT NULL DEFAULT false
);

CREATE TABLE public.tracked_routes (
  route_id text PRIMARY KEY,
  short_name text NOT NULL,
  long_name text,
  rider_codes text[] NOT NULL DEFAULT '{}',
  system text NOT NULL CHECK (
    system IN (
      'troncal',
      'zonal_urbano',
      'zonal_complementario',
      'zonal_especial',
      'alimentador',
      'dual',
      'transmicable'
    )
  ),
  direction_label text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.tracked_stops (
  stop_id text PRIMARY KEY,
  code text,
  name text NOT NULL,
  lat double precision NOT NULL,
  lon double precision NOT NULL,
  parent_station text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Integer seconds >= 0 support GTFS service times beyond 24:00:00 (> 86400).
CREATE TABLE public.route_leg_profiles (
  route_id text NOT NULL REFERENCES public.tracked_routes(route_id) ON DELETE CASCADE,
  origin_stop_id text NOT NULL REFERENCES public.tracked_stops(stop_id) ON DELETE CASCADE,
  dest_stop_id text NOT NULL REFERENCES public.tracked_stops(stop_id) ON DELETE CASCADE,
  day_group text NOT NULL CHECK (day_group IN ('weekday', 'saturday', 'sunday_holiday')),
  hour_bucket smallint NOT NULL CHECK (hour_bucket BETWEEN 0 AND 23),
  sched_headway_min numeric(6,2),
  sched_runtime_min numeric(6,2),
  first_dep_sec integer CHECK (first_dep_sec >= 0),
  last_dep_sec integer CHECK (last_dep_sec >= 0),
  operates boolean NOT NULL DEFAULT true,
  snapshot_id uuid REFERENCES public.gtfs_snapshots(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (route_id, origin_stop_id, dest_stop_id, day_group, hour_bucket)
);

CREATE INDEX idx_route_leg_profiles_origin_stop ON public.route_leg_profiles (origin_stop_id);
CREATE INDEX idx_route_leg_profiles_dest_stop ON public.route_leg_profiles (dest_stop_id);
CREATE INDEX idx_route_leg_profiles_snapshot ON public.route_leg_profiles (snapshot_id);

-- ============================================================================
-- c) User commute rules and Colombia calendar overrides
-- ============================================================================

CREATE TABLE public.commutes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  target_arrival_sec integer NOT NULL CHECK (target_arrival_sec BETWEEN 0 AND 86399),
  active_days_mask smallint NOT NULL CHECK (active_days_mask BETWEEN 0 AND 127),
  safety_margin_min smallint NOT NULL DEFAULT 5 CHECK (safety_margin_min BETWEEN 0 AND 60),
  z_skew numeric(4,2) NOT NULL DEFAULT 1.40 CHECK (z_skew > 0),
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.commute_legs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  commute_id uuid NOT NULL REFERENCES public.commutes(id) ON DELETE CASCADE,
  seq smallint NOT NULL CHECK (seq >= 1),
  leg_type text NOT NULL CHECK (leg_type IN ('walk', 'transit', 'transfer')),
  route_id text REFERENCES public.tracked_routes(route_id) ON DELETE RESTRICT,
  origin_stop_id text REFERENCES public.tracked_stops(stop_id) ON DELETE RESTRICT,
  dest_stop_id text REFERENCES public.tracked_stops(stop_id) ON DELETE RESTRICT,
  default_minutes numeric(6,2) NOT NULL CHECK (default_minutes >= 0),
  cv_h_prior numeric(4,2) CHECK (cv_h_prior > 0),
  UNIQUE (commute_id, seq)
);

CREATE INDEX idx_commute_legs_route ON public.commute_legs (route_id);
CREATE INDEX idx_commute_legs_origin_stop ON public.commute_legs (origin_stop_id);
CREATE INDEX idx_commute_legs_dest_stop ON public.commute_legs (dest_stop_id);

CREATE TABLE public.holiday_overrides (
  holiday_date date PRIMARY KEY,
  is_holiday boolean NOT NULL,
  reason text NOT NULL,
  ciclovia_override boolean
);

-- ============================================================================
-- d) Daily evaluations and EWMA/MAD calibration state
-- ============================================================================

CREATE TABLE public.commute_plans_today (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  commute_id uuid NOT NULL REFERENCES public.commutes(id) ON DELETE CASCADE,
  service_date date NOT NULL,
  computed_leave_at timestamptz NOT NULL,
  mode text NOT NULL CHECK (
    mode IN (
      'calibrated_schedule',
      'theoretical_schedule',
      'inactive_service',
      'live_adjusted'
    )
  ),
  breakdown_json jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (commute_id, service_date)
);

CREATE TABLE public.leg_observations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  plan_id uuid REFERENCES public.commute_plans_today(id) ON DELETE SET NULL,
  leg_id uuid NOT NULL REFERENCES public.commute_legs(id) ON DELETE CASCADE,
  day_group text NOT NULL CHECK (day_group IN ('weekday', 'saturday', 'sunday_holiday')),
  hour_bucket smallint NOT NULL CHECK (hour_bucket BETWEEN 0 AND 23),
  raw_minutes numeric(6,2) NOT NULL CHECK (raw_minutes > 0),
  sched_minutes numeric(6,2) NOT NULL CHECK (sched_minutes > 0),
  status text NOT NULL CHECK (status IN ('accepted', 'clamped', 'rejected_outlier')),
  recorded_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_leg_observations_plan ON public.leg_observations (plan_id);
CREATE INDEX idx_leg_observations_leg ON public.leg_observations (leg_id);

CREATE TABLE public.leg_calibration_state (
  leg_id uuid NOT NULL REFERENCES public.commute_legs(id) ON DELETE CASCADE,
  day_group text NOT NULL CHECK (day_group IN ('weekday', 'saturday', 'sunday_holiday')),
  hour_bucket smallint NOT NULL CHECK (hour_bucket BETWEEN 0 AND 23),
  n_valid integer NOT NULL DEFAULT 0 CHECK (n_valid >= 0),
  ewma_bias_min numeric(6,2) NOT NULL DEFAULT 0,
  robust_sigma_min numeric(6,2) NOT NULL DEFAULT 1.50 CHECK (robust_sigma_min > 0),
  rolling_p85_min numeric(6,2),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (leg_id, day_group, hour_bucket)
);

-- ============================================================================
-- e) Agnostic notification queue and worker heartbeats
-- ============================================================================

CREATE TABLE public.notification_channels (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  type text NOT NULL CHECK (type IN ('telegram', 'webpush')),
  destination_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  pairing_code_hash text,
  pairing_expires_at timestamptz,
  verified boolean NOT NULL DEFAULT false,
  active boolean NOT NULL DEFAULT true,
  last_error text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.notification_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dedupe_key text NOT NULL UNIQUE,
  channel_id uuid NOT NULL REFERENCES public.notification_channels(id) ON DELETE CASCADE,
  payload_json jsonb NOT NULL,
  scheduled_for timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (
    status IN ('pending', 'processing', 'sent', 'dead_letter')
  ),
  attempts smallint NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts smallint NOT NULL DEFAULT 5 CHECK (max_attempts >= 1),
  locked_at timestamptz,
  sent_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_outbox_pending
  ON public.notification_outbox (scheduled_for)
  WHERE status = 'pending';

CREATE INDEX idx_outbox_processing_locked
  ON public.notification_outbox (locked_at)
  WHERE status = 'processing';

CREATE INDEX idx_outbox_channel ON public.notification_outbox (channel_id);

CREATE TABLE public.worker_heartbeats (
  worker_name text PRIMARY KEY,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  gtfs_rt_live boolean NOT NULL DEFAULT false,
  gtfs_version text,
  meta_json jsonb NOT NULL DEFAULT '{}'::jsonb
);
