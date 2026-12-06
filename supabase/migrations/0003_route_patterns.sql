-- 0003_route_patterns.sql
-- Adds compact per-(route_id, direction_id) ordered stop patterns so the PWA
-- can list route stops without uploading raw stop_times.txt or calling external APIs.

CREATE TABLE public.tracked_route_patterns (
  route_id text NOT NULL REFERENCES public.tracked_routes(route_id) ON DELETE CASCADE,
  direction_id smallint NOT NULL CHECK (direction_id IN (0, 1)),
  headsign text,
  stop_ids text[] NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (route_id, direction_id)
);

ALTER TABLE public.tracked_route_patterns ENABLE ROW LEVEL SECURITY;

CREATE POLICY tracked_route_patterns_deny_anon_restrictive
  ON public.tracked_route_patterns
  AS RESTRICTIVE
  FOR ALL
  TO anon
  USING (false)
  WITH CHECK (false);

CREATE POLICY tracked_route_patterns_owner_restrictive
  ON public.tracked_route_patterns
  AS RESTRICTIVE
  FOR ALL
  TO authenticated
  USING ((SELECT app_private.is_authorized_owner()))
  WITH CHECK ((SELECT app_private.is_authorized_owner()));

CREATE POLICY tracked_route_patterns_owner_permissive
  ON public.tracked_route_patterns
  AS PERMISSIVE
  FOR ALL
  TO authenticated
  USING ((SELECT app_private.is_authorized_owner()))
  WITH CHECK ((SELECT app_private.is_authorized_owner()));
