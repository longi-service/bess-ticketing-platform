BEGIN;

ALTER TABLE public.contacts ADD COLUMN IF NOT EXISTS is_subcontractor_technician boolean NOT NULL DEFAULT false;
ALTER TABLE public.sites ADD COLUMN IF NOT EXISTS subcontractor_contract_reference text;
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS assigned_subcontractor_contact_id uuid
  REFERENCES public.contacts(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS tickets_subcontractor_contact_idx ON public.tickets(assigned_subcontractor_contact_id);

CREATE OR REPLACE FUNCTION public.validate_ticket_subcontractor_assignment()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.site_id IS DISTINCT FROM OLD.site_id THEN
      IF NEW.assigned_subcontractor_contact_id IS NOT DISTINCT FROM OLD.assigned_subcontractor_contact_id THEN
        NEW.assigned_subcontractor_contact_id := NULL;
        RETURN NEW;
      END IF;
    ELSIF NEW.assigned_subcontractor_contact_id IS NOT DISTINCT FROM OLD.assigned_subcontractor_contact_id THEN
      RETURN NEW;
    END IF;
  END IF;
  IF (TG_OP = 'UPDATE' OR NEW.assigned_subcontractor_contact_id IS NOT NULL)
    AND pg_trigger_depth() = 1 AND auth.uid() IS NOT NULL AND NOT coalesce(public.requester_is_active() AND
    public.my_role() IN ('admin', 'dispatcher', 'engineer', 'tech_manager'), false) THEN
    RAISE EXCEPTION 'You cannot assign a subcontractor technician';
  END IF;
  IF NEW.assigned_subcontractor_contact_id IS NULL THEN RETURN NEW; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.sites AS site JOIN public.contacts AS contact
      ON contact.subcontractor_id = site.subcontractor_id
    WHERE site.id = NEW.site_id AND NOT coalesce(site.is_inbox, false)
      AND contact.id = NEW.assigned_subcontractor_contact_id
      AND contact.is_active AND contact.is_subcontractor_technician
  ) THEN RAISE EXCEPTION 'Choose an active technician from the subcontractor assigned to this project'; END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS z_validate_ticket_subcontractor ON public.tickets;
CREATE TRIGGER z_validate_ticket_subcontractor
BEFORE INSERT OR UPDATE OF assigned_subcontractor_contact_id, site_id ON public.tickets
FOR EACH ROW EXECUTE FUNCTION public.validate_ticket_subcontractor_assignment();

NOTIFY pgrst, 'reload schema';
COMMIT;
