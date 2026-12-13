CREATE TABLE public.feedback_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL DEFAULT auth.uid(),
  kind text NOT NULL CHECK (kind IN ('bug', 'feature')),
  title text NOT NULL CHECK (char_length(title) BETWEEN 3 AND 120),
  description text NOT NULL CHECK (char_length(description) BETWEEN 10 AND 2000),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'triaged', 'resolved', 'dismissed')),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(metadata) = 'object' AND octet_length(metadata::text) <= 512),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.feedback_reports ENABLE ROW LEVEL SECURITY;

-- Remove Supabase's table-wide default grants before granting column privileges.
REVOKE ALL ON public.feedback_reports FROM PUBLIC, anon, authenticated;
GRANT USAGE ON SCHEMA public, app_private, auth TO authenticated;
GRANT EXECUTE ON FUNCTION app_private.is_authorized_user(), app_private.is_owner() TO authenticated;
GRANT SELECT, INSERT (user_id, kind, title, description, metadata), UPDATE (status, updated_at)
  ON public.feedback_reports TO authenticated;

CREATE POLICY feedback_insert_own ON public.feedback_reports
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT app_private.is_authorized_user()) AND user_id = (SELECT auth.uid()));

CREATE POLICY feedback_read_own_or_owner ON public.feedback_reports
  FOR SELECT TO authenticated
  USING (
    (SELECT app_private.is_owner())
    OR ((SELECT app_private.is_authorized_user()) AND user_id = (SELECT auth.uid()))
  );

CREATE POLICY feedback_owner_update ON public.feedback_reports
  FOR UPDATE TO authenticated
  USING ((SELECT app_private.is_owner()))
  WITH CHECK ((SELECT app_private.is_owner()));

-- Enforce the inbox workflow even for direct PostgREST updates.
CREATE FUNCTION app_private.check_feedback_transition()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NOT (
    (OLD.status = 'open' AND NEW.status = 'triaged')
    OR (OLD.status = 'triaged' AND NEW.status IN ('resolved', 'dismissed'))
  ) THEN
    RAISE EXCEPTION 'Invalid feedback status transition' USING ERRCODE = '23514';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_private.check_feedback_transition() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER feedback_transition
  BEFORE UPDATE ON public.feedback_reports
  FOR EACH ROW EXECUTE FUNCTION app_private.check_feedback_transition();
