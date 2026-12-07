-- 0005_whoami_rpc.sql
-- Exposes a minimal RPC function in public so authenticated web clients can
-- distinguish an authorized owner from an unauthorized user even when all
-- application tables are empty, without exposing app_private.

CREATE OR REPLACE FUNCTION public.is_current_user_authorized()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT app_private.is_authorized_owner();
$$;

REVOKE ALL ON FUNCTION public.is_current_user_authorized() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.is_current_user_authorized() TO authenticated;
