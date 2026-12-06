-- 0004_trip_checkins.sql
-- Stores 1-tap user trip check-ins independently of commute_plans_today.breakdown_json
-- so the 60-second schedule evaluator never overwrites calibration timestamps or skip flags.

CREATE TABLE public.trip_checkins (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  plan_id uuid NOT NULL REFERENCES public.commute_plans_today(id) ON DELETE CASCADE,
  event_key text NOT NULL,
  leg_id uuid REFERENCES public.commute_legs(id) ON DELETE SET NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  telegram_callback_id text,
  UNIQUE (plan_id, event_key)
);

CREATE INDEX idx_trip_checkins_plan_recorded
  ON public.trip_checkins (plan_id, recorded_at);

CREATE INDEX idx_trip_checkins_leg
  ON public.trip_checkins (leg_id);

ALTER TABLE public.trip_checkins ENABLE ROW LEVEL SECURITY;

CREATE POLICY trip_checkins_deny_anon_restrictive
  ON public.trip_checkins
  AS RESTRICTIVE
  FOR ALL
  TO anon
  USING (false)
  WITH CHECK (false);

CREATE POLICY trip_checkins_owner_restrictive
  ON public.trip_checkins
  AS RESTRICTIVE
  FOR ALL
  TO authenticated
  USING ((SELECT app_private.is_authorized_owner()))
  WITH CHECK ((SELECT app_private.is_authorized_owner()));

CREATE POLICY trip_checkins_owner_permissive
  ON public.trip_checkins
  AS PERMISSIVE
  FOR ALL
  TO authenticated
  USING ((SELECT app_private.is_authorized_owner()))
  WITH CHECK ((SELECT app_private.is_authorized_owner()));
