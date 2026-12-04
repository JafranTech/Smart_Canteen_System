-- ==============================================================================
-- Migration: Revoke unnecessary anon/public EXECUTE on SECURITY DEFINER functions
-- ==============================================================================

REVOKE ALL ON FUNCTION public.add_today_extra_stock(uuid, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.add_today_extra_stock(uuid, integer) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.reset_daily_stock() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reset_daily_stock() TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.get_db_size_mb() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_db_size_mb() TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.get_my_role() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_my_role() TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.auth_user_role() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.auth_user_role() TO authenticated, service_role;

-- Trigger functions should never be directly executable via RPC
REVOKE ALL ON FUNCTION public.handle_new_user() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_enforce_order_insert_defaults() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_guard_order_updates() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_guard_profile_role_update() FROM PUBLIC, anon, authenticated;
