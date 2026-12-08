-- Run after v17 to allow deletion of manually added, empty categories.
BEGIN;
CREATE OR REPLACE FUNCTION public.delete_zone_support_category(
  p_zone_id uuid, p_segment text, p_support_type text
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT coalesce(public.requester_is_active() AND public.my_role() IN ('admin', 'dispatcher', 'pm'), false)
  THEN RAISE EXCEPTION 'Zone management requires permission'; END IF;

  IF EXISTS (
    SELECT 1 FROM public.sites
    WHERE zone_id = p_zone_id AND segment = p_segment AND support_type = p_support_type
      AND NOT is_inbox
  ) THEN RAISE EXCEPTION 'Move the plants before deleting this support category'; END IF;

  DELETE FROM public.zone_support_categories
    WHERE zone_id = p_zone_id AND segment = p_segment AND support_type = p_support_type;
END;
$$;

REVOKE ALL ON FUNCTION public.delete_zone_support_category(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.delete_zone_support_category(uuid, text, text) TO authenticated;
NOTIFY pgrst, 'reload schema';
COMMIT;
