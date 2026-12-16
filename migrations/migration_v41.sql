BEGIN;

ALTER TABLE public.tickets
  ADD COLUMN IF NOT EXISTS intake_zone_id uuid REFERENCES public.project_zones(id),
  ADD COLUMN IF NOT EXISTS intake_segment text CHECK (intake_segment IN ('ci', 'utility')),
  ALTER COLUMN site_id DROP NOT NULL;

CREATE OR REPLACE FUNCTION public.apply_ticket_project_defaults() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  project_zone uuid;
  project_segment text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.site_id IS NOT DISTINCT FROM OLD.site_id THEN RETURN NEW; END IF;
  END IF;

  IF NEW.site_id IS NULL THEN
    IF (NEW.intake_zone_id IS NULL) <> (NEW.intake_segment IS NULL) THEN
      RAISE EXCEPTION 'Choose both a zone and a category for a ticket without a project';
    END IF;
    RETURN NEW;
  END IF;

  SELECT zone_id, segment INTO project_zone, project_segment
  FROM public.sites WHERE id = NEW.site_id AND NOT coalesce(is_inbox, false);
  IF FOUND THEN
    NEW.intake_zone_id := project_zone;
    NEW.intake_segment := project_segment;
    IF NEW.is_ltsa THEN NEW.priority := 'high'; END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS zz_apply_ticket_project_defaults ON public.tickets;
CREATE TRIGGER zz_apply_ticket_project_defaults BEFORE INSERT OR UPDATE OF site_id ON public.tickets
FOR EACH ROW EXECUTE FUNCTION public.apply_ticket_project_defaults();

NOTIFY pgrst, 'reload schema';
COMMIT;
