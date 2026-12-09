-- 0010_invite_portal_and_telegram_tokens.sql
-- Invite-only beta access request portal (public.access_requests), self-service
-- Telegram pairing tokens (public.telegram_pair_tokens), atomic owner review RPC,
-- owner user-directory stats RPC, owner self-lockout guard, and least-privilege grants.

-- ============================================================================
-- a) Closed Beta access requests (public.access_requests)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.access_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL UNIQUE DEFAULT auth.uid(),
  email text NOT NULL CHECK (char_length(btrim(email)) > 0),
  display_name text NOT NULL DEFAULT '' CHECK (char_length(display_name) <= 120),
  note text NOT NULL DEFAULT '' CHECK (char_length(note) <= 280),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  reviewed_by uuid NULL,
  reviewed_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_access_requests_status_created
  ON public.access_requests (status, created_at DESC);

-- ============================================================================
-- b) Self-service Telegram one-time pairing tokens (public.telegram_pair_tokens)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.telegram_pair_tokens (
  token_hash text PRIMARY KEY CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  user_id uuid NOT NULL DEFAULT auth.uid(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_telegram_pair_tokens_user_expires
  ON public.telegram_pair_tokens (user_id, expires_at DESC);

-- ============================================================================
-- c) Row-Level Security policies (double-gated RESTRICTIVE + PERMISSIVE)
-- ============================================================================

ALTER TABLE public.access_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.telegram_pair_tokens ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  pol record;
BEGIN
  FOR pol IN
    SELECT tablename, policyname
    FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename IN ('access_requests', 'telegram_pair_tokens')
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', pol.policyname, pol.tablename);
  END LOOP;
END
$$;

-- Deny anon completely on both tables
CREATE POLICY access_requests_deny_anon_restrictive
  ON public.access_requests
  AS RESTRICTIVE
  FOR ALL
  TO anon
  USING (false)
  WITH CHECK (false);

CREATE POLICY telegram_pair_tokens_deny_anon_restrictive
  ON public.telegram_pair_tokens
  AS RESTRICTIVE
  FOR ALL
  TO anon
  USING (false)
  WITH CHECK (false);

-- access_requests: signed-in user reads own row; active owner reads all rows
CREATE POLICY access_requests_select_restrictive
  ON public.access_requests
  AS RESTRICTIVE
  FOR SELECT
  TO authenticated
  USING (
    (auth.uid() IS NOT NULL AND user_id = auth.uid())
    OR (SELECT app_private.is_owner())
  );

CREATE POLICY access_requests_select_permissive
  ON public.access_requests
  AS PERMISSIVE
  FOR SELECT
  TO authenticated
  USING (
    (auth.uid() IS NOT NULL AND user_id = auth.uid())
    OR (SELECT app_private.is_owner())
  );

-- access_requests: any signed-in Google user can insert a single 'pending' row for themselves
CREATE POLICY access_requests_insert_restrictive
  ON public.access_requests
  AS RESTRICTIVE
  FOR INSERT
  TO authenticated
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND user_id = auth.uid()
    AND status = 'pending'
    AND reviewed_by IS NULL
    AND reviewed_at IS NULL
    AND char_length(btrim(email)) > 0
    AND lower(btrim(email)) = lower(btrim(coalesce(auth.jwt() ->> 'email', '')))
  );

CREATE POLICY access_requests_insert_permissive
  ON public.access_requests
  AS PERMISSIVE
  FOR INSERT
  TO authenticated
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND user_id = auth.uid()
    AND status = 'pending'
    AND reviewed_by IS NULL
    AND reviewed_at IS NULL
    AND char_length(btrim(email)) > 0
    AND lower(btrim(email)) = lower(btrim(coalesce(auth.jwt() ->> 'email', '')))
  );

-- access_requests: only active owner can update review status
CREATE POLICY access_requests_owner_update_restrictive
  ON public.access_requests
  AS RESTRICTIVE
  FOR UPDATE
  TO authenticated
  USING ((SELECT app_private.is_owner()))
  WITH CHECK ((SELECT app_private.is_owner()));

CREATE POLICY access_requests_owner_update_permissive
  ON public.access_requests
  AS PERMISSIVE
  FOR UPDATE
  TO authenticated
  USING ((SELECT app_private.is_owner()))
  WITH CHECK ((SELECT app_private.is_owner()));

-- telegram_pair_tokens: active authorized user can SELECT/INSERT/DELETE own unexpired tokens
CREATE POLICY telegram_pair_tokens_user_select_restrictive
  ON public.telegram_pair_tokens
  AS RESTRICTIVE
  FOR SELECT
  TO authenticated
  USING (
    (SELECT app_private.is_authorized_user())
    AND user_id = auth.uid()
    AND expires_at > now()
  );

CREATE POLICY telegram_pair_tokens_user_select_permissive
  ON public.telegram_pair_tokens
  AS PERMISSIVE
  FOR SELECT
  TO authenticated
  USING (
    (SELECT app_private.is_authorized_user())
    AND user_id = auth.uid()
    AND expires_at > now()
  );

CREATE POLICY telegram_pair_tokens_user_insert_restrictive
  ON public.telegram_pair_tokens
  AS RESTRICTIVE
  FOR INSERT
  TO authenticated
  WITH CHECK (
    (SELECT app_private.is_authorized_user())
    AND user_id = auth.uid()
    AND used_at IS NULL
    AND expires_at > now()
  );

CREATE POLICY telegram_pair_tokens_user_insert_permissive
  ON public.telegram_pair_tokens
  AS PERMISSIVE
  FOR INSERT
  TO authenticated
  WITH CHECK (
    (SELECT app_private.is_authorized_user())
    AND user_id = auth.uid()
    AND used_at IS NULL
    AND expires_at > now()
  );

CREATE POLICY telegram_pair_tokens_user_delete_restrictive
  ON public.telegram_pair_tokens
  AS RESTRICTIVE
  FOR DELETE
  TO authenticated
  USING (
    (SELECT app_private.is_authorized_user())
    AND user_id = auth.uid()
    AND expires_at > now()
  );

CREATE POLICY telegram_pair_tokens_user_delete_permissive
  ON public.telegram_pair_tokens
  AS PERMISSIVE
  FOR DELETE
  TO authenticated
  USING (
    (SELECT app_private.is_authorized_user())
    AND user_id = auth.uid()
    AND expires_at > now()
  );

-- ============================================================================
-- d) Explicit minimal GRANTs for authenticated (zero grants for anon)
-- ============================================================================

REVOKE ALL ON TABLE public.access_requests FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.access_requests TO authenticated;

REVOKE ALL ON TABLE public.telegram_pair_tokens FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, DELETE ON TABLE public.telegram_pair_tokens TO authenticated;

-- ============================================================================
-- e) Prevent authenticated owner self-suspension / self-demotion
-- ============================================================================

CREATE OR REPLACE FUNCTION app_private.prevent_owner_self_lockout()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF auth.uid() IS NOT NULL
     AND OLD.user_id = auth.uid()
     AND OLD.role = 'owner'
     AND (NEW.status <> 'active' OR NEW.role <> 'owner') THEN
    RAISE EXCEPTION 'Owners cannot suspend or demote their own account';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_owner_self_lockout ON public.authorized_users;
CREATE TRIGGER trg_prevent_owner_self_lockout
  BEFORE UPDATE ON public.authorized_users
  FOR EACH ROW
  EXECUTE FUNCTION app_private.prevent_owner_self_lockout();

-- ============================================================================
-- f) Atomic owner RPC: public.review_access_request(...)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.review_access_request(
  p_request_id uuid,
  p_decision text,
  p_max_commutes integer DEFAULT 5
)
RETURNS public.access_requests
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_reviewer_id uuid;
  v_decision text;
  v_request public.access_requests%ROWTYPE;
BEGIN
  v_reviewer_id := auth.uid();
  IF v_reviewer_id IS NULL OR NOT app_private.is_owner() THEN
    RAISE EXCEPTION 'Forbidden: only an active owner can review access requests';
  END IF;

  v_decision := lower(btrim(coalesce(p_decision, '')));
  IF v_decision NOT IN ('approved', 'rejected') THEN
    RAISE EXCEPTION 'Invalid decision "%": expected approved or rejected', p_decision;
  END IF;

  IF p_max_commutes IS NULL OR p_max_commutes < 1 OR p_max_commutes > 50 THEN
    RAISE EXCEPTION 'p_max_commutes must be an integer between 1 and 50';
  END IF;

  SELECT *
  INTO v_request
  FROM public.access_requests
  WHERE id = p_request_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Access request % not found', p_request_id;
  END IF;

  UPDATE public.access_requests
  SET
    status = v_decision,
    reviewed_by = v_reviewer_id,
    reviewed_at = now(),
    updated_at = now()
  WHERE id = p_request_id
  RETURNING * INTO v_request;

  IF v_decision = 'approved' THEN
    INSERT INTO public.authorized_users (
      user_id,
      email,
      role,
      status,
      max_commutes,
      updated_at
    )
    VALUES (
      v_request.user_id,
      lower(btrim(v_request.email)),
      'member',
      'active',
      p_max_commutes,
      now()
    )
    ON CONFLICT (user_id) DO UPDATE SET
      email = EXCLUDED.email,
      role = CASE
        WHEN public.authorized_users.role = 'owner' THEN 'owner'
        ELSE 'member'
      END,
      status = 'active',
      max_commutes = EXCLUDED.max_commutes,
      updated_at = now();
  END IF;

  RETURN v_request;
END;
$$;

REVOKE ALL ON FUNCTION public.review_access_request(uuid, text, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.review_access_request(uuid, text, integer) TO authenticated;

-- ============================================================================
-- g) Owner-only directory + commute-count summary RPC (privacy-preserving)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.admin_list_authorized_users()
RETURNS TABLE (
  user_id uuid,
  email text,
  role text,
  status text,
  max_commutes integer,
  commute_count integer,
  created_at timestamptz,
  updated_at timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF auth.uid() IS NULL OR NOT app_private.is_owner() THEN
    RAISE EXCEPTION 'Forbidden: only an active owner can list authorized users';
  END IF;

  RETURN QUERY
  SELECT
    u.user_id,
    u.email,
    u.role,
    u.status,
    u.max_commutes,
    COALESCE(c.commute_count, 0)::integer AS commute_count,
    u.created_at,
    u.updated_at
  FROM public.authorized_users AS u
  LEFT JOIN (
    SELECT cm.user_id, count(*)::integer AS commute_count
    FROM public.commutes AS cm
    GROUP BY cm.user_id
  ) AS c
    ON c.user_id = u.user_id
  ORDER BY
    CASE WHEN u.role = 'owner' THEN 0 ELSE 1 END ASC,
    u.created_at ASC,
    u.email ASC;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_list_authorized_users() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_list_authorized_users() TO authenticated;
