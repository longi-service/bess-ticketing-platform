BEGIN;
CREATE TABLE IF NOT EXISTS public.project_overview_layout (
  id integer PRIMARY KEY CHECK (id = 1),
  panels jsonb NOT NULL CHECK (jsonb_typeof(panels) = 'array' AND octet_length(panels::text) < 8192)
);
ALTER TABLE public.project_overview_layout ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS overview_layout_read ON public.project_overview_layout;
CREATE POLICY overview_layout_read ON public.project_overview_layout FOR SELECT TO authenticated
  USING (public.requester_is_active());
DROP POLICY IF EXISTS overview_layout_write ON public.project_overview_layout;
CREATE POLICY overview_layout_write ON public.project_overview_layout FOR ALL TO authenticated
  USING (public.requester_is_active() AND public.my_role() = 'admin')
  WITH CHECK (public.requester_is_active() AND public.my_role() = 'admin');
GRANT SELECT, INSERT, UPDATE, DELETE ON public.project_overview_layout TO authenticated;
NOTIFY pgrst, 'reload schema';
COMMIT;
