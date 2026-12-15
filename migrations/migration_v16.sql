-- Run after v15 to enable zone editing and deletion.
BEGIN;

CREATE OR REPLACE FUNCTION public.edit_project_zone(p_zone_id uuid, p_name text, p_parent_id uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT coalesce(public.requester_is_active() AND public.my_role() IN ('admin', 'dispatcher', 'pm'), false)
  THEN RAISE EXCEPTION 'Zone management requires permission'; END IF;

  -- Serialize parent changes so simultaneous edits cannot create a cycle.
  LOCK TABLE public.project_zones IN SHARE ROW EXCLUSIVE MODE;
  IF EXISTS (
    WITH RECURSIVE ancestors AS (
      SELECT id, parent_id FROM public.project_zones WHERE id = p_parent_id
      UNION
      SELECT z.id, z.parent_id FROM public.project_zones z JOIN ancestors a ON z.id = a.parent_id
    )
    SELECT 1 FROM ancestors WHERE id = p_zone_id
  ) THEN RAISE EXCEPTION 'A zone cannot be moved under itself or one of its subzones'; END IF;

  UPDATE public.project_zones
    SET name = btrim(p_name), parent_id = p_parent_id
    WHERE id = p_zone_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Zone no longer exists'; END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.edit_project_zone(uuid, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.edit_project_zone(uuid, text, uuid) TO authenticated;

DROP POLICY IF EXISTS project_zones_delete ON public.project_zones;
CREATE POLICY project_zones_delete ON public.project_zones FOR DELETE TO authenticated
  USING (public.requester_is_active() AND public.my_role() IN ('admin', 'dispatcher', 'pm'));
GRANT DELETE ON public.project_zones TO authenticated;
-- The v15 RESTRICT foreign keys enforce deletion only for empty zones,
-- including when a project or subzone is added concurrently.

NOTIFY pgrst, 'reload schema';
COMMIT;
