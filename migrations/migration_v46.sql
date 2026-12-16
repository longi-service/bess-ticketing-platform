BEGIN;

ALTER TABLE public.ticket_contacts
  ADD COLUMN IF NOT EXISTS dedicated_subcontractor_id uuid
    REFERENCES public.subcontractors(id) ON DELETE SET NULL;

CREATE OR REPLACE FUNCTION public.add_ticket_dedicated_watchers()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  dedicated_group uuid;
  vendor_id uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.site_id IS NOT DISTINCT FROM OLD.site_id THEN RETURN NEW; END IF;
  END IF;

  SELECT team.id, site.subcontractor_id INTO dedicated_group, vendor_id
  FROM public.sites site
  LEFT JOIN public.groups team ON team.id = site.default_group_id
    AND team.is_active AND NOT team.coverage_only
  WHERE site.id = NEW.site_id AND NOT coalesce(site.is_inbox, false);

  IF TG_OP = 'UPDATE' THEN
    DELETE FROM public.ticket_watchers
    WHERE ticket_id = NEW.id AND dedicated_team_id IS NOT NULL
      AND dedicated_team_id IS DISTINCT FROM dedicated_group;

    DELETE FROM public.ticket_contacts
    WHERE ticket_id = NEW.id
      AND (dedicated_team_id IS NOT NULL OR dedicated_subcontractor_id IS NOT NULL)
      AND (dedicated_team_id IS NULL OR dedicated_team_id IS DISTINCT FROM dedicated_group)
      AND (dedicated_subcontractor_id IS NULL OR dedicated_subcontractor_id IS DISTINCT FROM vendor_id);

    UPDATE public.ticket_contacts SET team_watcher = false
    WHERE ticket_id = NEW.id AND dedicated_team_id IS NULL
      AND dedicated_subcontractor_id IS NULL AND team_watcher;
  END IF;

  INSERT INTO public.ticket_watchers(ticket_id, user_id, added_by, dedicated_team_id)
  SELECT NEW.id, profile.id, NEW.created_by, dedicated_group
  FROM public.group_members member JOIN public.profiles profile ON profile.id = member.member_id
  WHERE member.group_id = dedicated_group AND member.member_type = 'profile'
    AND profile.is_active AND profile.role <> 'customer'
  ON CONFLICT (ticket_id, user_id) DO NOTHING;

  INSERT INTO public.ticket_contacts(ticket_id, contact_id, added_by, team_watcher, dedicated_team_id, dedicated_subcontractor_id)
  SELECT NEW.id, contact.id, NEW.created_by, true, member.group_id,
    CASE WHEN contact.subcontractor_id = vendor_id THEN vendor_id END
  FROM public.contacts contact
  LEFT JOIN public.group_members member ON member.group_id = dedicated_group
    AND member.member_type = 'contact' AND member.member_id = contact.id
  WHERE contact.is_active AND (member.group_id IS NOT NULL OR contact.subcontractor_id = vendor_id)
  ON CONFLICT (ticket_id, contact_id) DO UPDATE SET team_watcher = true,
    dedicated_team_id = CASE
      WHEN ticket_contacts.dedicated_team_id IS NOT NULL OR ticket_contacts.dedicated_subcontractor_id IS NOT NULL
      THEN EXCLUDED.dedicated_team_id END,
    dedicated_subcontractor_id = CASE
      WHEN ticket_contacts.dedicated_team_id IS NOT NULL OR ticket_contacts.dedicated_subcontractor_id IS NOT NULL
      THEN EXCLUDED.dedicated_subcontractor_id END;
  RETURN NEW;
END;
$$;

NOTIFY pgrst, 'reload schema';
COMMIT;
