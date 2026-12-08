-- Run after v16 to allow support categories without plants.
BEGIN;
CREATE TABLE IF NOT EXISTS public.zone_support_categories (
  zone_id uuid NOT NULL REFERENCES public.project_zones(id) ON DELETE CASCADE,
  segment text NOT NULL CHECK (segment IN ('ci', 'utility')),
  support_type text NOT NULL CHECK (support_type IN ('ltsa', 'std_sla', 'std_no_sla')),
  PRIMARY KEY (zone_id, segment, support_type)
);
ALTER TABLE public.zone_support_categories ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS zone_support_categories_read ON public.zone_support_categories;
CREATE POLICY zone_support_categories_read ON public.zone_support_categories FOR SELECT TO authenticated
  USING (public.requester_is_active());
DROP POLICY IF EXISTS zone_support_categories_add ON public.zone_support_categories;
CREATE POLICY zone_support_categories_add ON public.zone_support_categories FOR INSERT TO authenticated
  WITH CHECK (public.requester_is_active() AND public.my_role() IN ('admin', 'dispatcher', 'pm'));
GRANT SELECT, INSERT ON public.zone_support_categories TO authenticated;
NOTIFY pgrst, 'reload schema';
COMMIT;
