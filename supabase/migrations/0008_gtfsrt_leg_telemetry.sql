-- 0008_gtfsrt_leg_telemetry.sql
-- Compact shared public GTFS-RT per-(route_id, direction_id, origin_stop_id) telemetry summaries.
-- Raw .pb payloads stay strictly in worker RAM; only bounded per-target operational
-- summaries are upserted in place here (zero historical bloat, multi-tenant ready).

CREATE TABLE IF NOT EXISTS public.gtfsrt_leg_telemetry (
  route_id text NOT NULL,
  direction_id smallint NOT NULL DEFAULT 0 CHECK (direction_id IN (0, 1)),
  origin_stop_id text NOT NULL,
  status text NOT NULL CHECK (status IN ('live', 'stale', 'no_vehicles', 'unavailable')),
  feed_timestamp timestamptz NULL,
  polled_at timestamptz NOT NULL DEFAULT now(),
  active_vehicle_count integer NOT NULL DEFAULT 0 CHECK (active_vehicle_count >= 0),
  upstream_vehicle_count integer NOT NULL DEFAULT 0 CHECK (upstream_vehicle_count >= 0),
  nearest_upstream_stop_id text NULL,
  nearest_upstream_stop_name text NULL,
  nearest_upstream_stops_away integer NULL CHECK (
    nearest_upstream_stops_away IS NULL OR nearest_upstream_stops_away >= 0
  ),
  median_delay_sec integer NULL,
  upstream_median_delay_sec integer NULL,
  live_delay_adjustment_sec integer NOT NULL DEFAULT 0 CHECK (live_delay_adjustment_sec >= 0),
  active_alerts jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(active_alerts) = 'array'),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (route_id, direction_id, origin_stop_id)
);

-- ============================================================================
-- PostgreSQL double-gate security: explicit least-privilege grants + RLS
-- ============================================================================

ALTER TABLE public.gtfsrt_leg_telemetry ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.gtfsrt_leg_telemetry FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.gtfsrt_leg_telemetry TO authenticated;

DROP POLICY IF EXISTS gtfsrt_leg_telemetry_deny_anon_restrictive
  ON public.gtfsrt_leg_telemetry;
CREATE POLICY gtfsrt_leg_telemetry_deny_anon_restrictive
  ON public.gtfsrt_leg_telemetry
  AS RESTRICTIVE
  FOR ALL
  TO anon
  USING (false)
  WITH CHECK (false);

DROP POLICY IF EXISTS gtfsrt_leg_telemetry_owner_select_restrictive
  ON public.gtfsrt_leg_telemetry;
CREATE POLICY gtfsrt_leg_telemetry_owner_select_restrictive
  ON public.gtfsrt_leg_telemetry
  AS RESTRICTIVE
  FOR SELECT
  TO authenticated
  USING ((SELECT app_private.is_authorized_owner()));

DROP POLICY IF EXISTS gtfsrt_leg_telemetry_owner_select_permissive
  ON public.gtfsrt_leg_telemetry;
CREATE POLICY gtfsrt_leg_telemetry_owner_select_permissive
  ON public.gtfsrt_leg_telemetry
  AS PERMISSIVE
  FOR SELECT
  TO authenticated
  USING ((SELECT app_private.is_authorized_owner()));
