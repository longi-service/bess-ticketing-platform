BEGIN;

ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS reported_via text
  CHECK (reported_via IN ('email', 'phone_call', 'ticket', 'onsite_team', 'scada_control_room'));
ALTER TABLE public.ticket_contacts
  ADD COLUMN IF NOT EXISTS team_watcher boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS dedicated_team_id uuid REFERENCES public.groups(id) ON DELETE SET NULL;
ALTER TABLE public.ticket_watchers
  ADD COLUMN IF NOT EXISTS dedicated_team_id uuid REFERENCES public.groups(id) ON DELETE SET NULL;

CREATE OR REPLACE FUNCTION public.apply_ticket_dedicated_team() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  dedicated_group uuid;
  vendor_id uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.site_id IS NOT DISTINCT FROM OLD.site_id THEN RETURN NEW; END IF;
  END IF;
  SELECT site.default_group_id, site.subcontractor_id INTO dedicated_group, vendor_id
  FROM public.sites site JOIN public.groups team ON team.id = site.default_group_id AND team.is_active
  WHERE site.id = NEW.site_id AND NOT coalesce(site.is_inbox, false);
  IF NOT FOUND THEN RETURN NEW; END IF;

  NEW.assigned_group_id := dedicated_group;
  IF NEW.assigned_subcontractor_contact_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.group_members member WHERE member.group_id = dedicated_group
      AND member.member_type = 'contact' AND member.member_id = NEW.assigned_subcontractor_contact_id
  ) THEN RAISE EXCEPTION 'Choose a technician from the dedicated team'; END IF;

  IF NEW.assigned_subcontractor_contact_id IS NOT NULL THEN NEW.assigned_to := NULL; END IF;
  IF NEW.assigned_to IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.group_members member JOIN public.profiles profile ON profile.id = member.member_id
    WHERE member.group_id = dedicated_group AND member.member_type = 'profile'
      AND profile.id = NEW.assigned_to AND profile.is_active AND profile.role IN ('engineer', 'tech_manager')
  ) THEN NEW.assigned_to := NULL; END IF;

  IF NEW.assigned_to IS NULL AND NEW.assigned_subcontractor_contact_id IS NULL THEN
    SELECT profile.id INTO NEW.assigned_to
    FROM public.group_members member JOIN public.profiles profile ON profile.id = member.member_id
    WHERE member.group_id = dedicated_group AND member.member_type = 'profile'
      AND profile.is_active AND profile.role IN ('engineer', 'tech_manager')
    ORDER BY lower(coalesce(profile.display_name, profile.email, '')), profile.id
    LIMIT 1;
    IF NEW.assigned_to IS NULL THEN
      SELECT contact.id INTO NEW.assigned_subcontractor_contact_id
      FROM public.group_members member JOIN public.contacts contact ON contact.id = member.member_id
      WHERE member.group_id = dedicated_group AND member.member_type = 'contact'
        AND contact.is_active AND contact.is_subcontractor_technician AND contact.subcontractor_id = vendor_id
        AND (auth.uid() IS NULL OR public.my_role() IN ('admin', 'dispatcher', 'engineer', 'tech_manager'))
      ORDER BY lower(contact.first_name), lower(contact.last_name), contact.id LIMIT 1;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS z0_apply_ticket_dedicated_team ON public.tickets;
CREATE TRIGGER z0_apply_ticket_dedicated_team BEFORE INSERT OR UPDATE OF site_id ON public.tickets
FOR EACH ROW EXECUTE FUNCTION public.apply_ticket_dedicated_team();

CREATE OR REPLACE FUNCTION public.add_ticket_dedicated_watchers() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  dedicated_group uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.site_id IS NOT DISTINCT FROM OLD.site_id THEN RETURN NEW; END IF;
  END IF;
  SELECT site.default_group_id INTO dedicated_group
  FROM public.sites site JOIN public.groups team ON team.id = site.default_group_id AND team.is_active
  WHERE site.id = NEW.site_id AND NOT coalesce(site.is_inbox, false);
  IF TG_OP = 'UPDATE' THEN
    DELETE FROM public.ticket_watchers
    WHERE ticket_id = NEW.id AND dedicated_team_id IS NOT NULL AND dedicated_team_id IS DISTINCT FROM dedicated_group;
    DELETE FROM public.ticket_contacts
    WHERE ticket_id = NEW.id AND dedicated_team_id IS NOT NULL AND dedicated_team_id IS DISTINCT FROM dedicated_group;
    UPDATE public.ticket_contacts SET team_watcher = false
    WHERE ticket_id = NEW.id AND dedicated_team_id IS NULL AND team_watcher;
  END IF;
  IF dedicated_group IS NULL THEN RETURN NEW; END IF;

  INSERT INTO public.ticket_watchers(ticket_id, user_id, added_by, dedicated_team_id)
  SELECT NEW.id, profile.id, NEW.created_by, dedicated_group
  FROM public.group_members member JOIN public.profiles profile ON profile.id = member.member_id
  WHERE member.group_id = dedicated_group AND member.member_type = 'profile'
    AND profile.is_active AND profile.role <> 'customer'
  ON CONFLICT (ticket_id, user_id) DO NOTHING;

  INSERT INTO public.ticket_contacts(ticket_id, contact_id, added_by, team_watcher, dedicated_team_id)
  SELECT NEW.id, contact.id, NEW.created_by, true, dedicated_group
  FROM public.group_members member JOIN public.contacts contact ON contact.id = member.member_id
  WHERE member.group_id = dedicated_group AND member.member_type = 'contact' AND contact.is_active
  ON CONFLICT (ticket_id, contact_id) DO UPDATE SET team_watcher = true;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS add_ticket_dedicated_watchers ON public.tickets;
CREATE TRIGGER add_ticket_dedicated_watchers AFTER INSERT OR UPDATE OF site_id ON public.tickets
FOR EACH ROW EXECUTE FUNCTION public.add_ticket_dedicated_watchers();

NOTIFY pgrst, 'reload schema';
COMMIT;
