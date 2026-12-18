BEGIN;

ALTER TABLE public.sites ADD COLUMN IF NOT EXISTS default_watcher_exclusions text[] NOT NULL DEFAULT '{}';
ALTER TABLE public.ticket_contacts ADD COLUMN IF NOT EXISTS manual_watcher boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION public.set_project_default_watcher(p_site uuid, p_kind text, p_person uuid, p_enabled boolean)
RETURNS text[] LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  person_key text;
  saved text[];
BEGIN
  IF NOT coalesce(public.requester_is_active() AND public.my_role() IN ('admin','dispatcher','pm'), false) THEN
    RAISE EXCEPTION 'Project management permission is required' USING ERRCODE = '42501';
  END IF;
  IF p_kind IS NULL OR p_kind NOT IN ('profile','contact') OR p_person IS NULL OR p_enabled IS NULL THEN
    RAISE EXCEPTION 'Choose a person and watcher setting';
  END IF;
  person_key := p_kind || ':' || p_person::text;
  UPDATE public.sites
  SET default_watcher_exclusions = CASE
    WHEN p_enabled THEN array_remove(default_watcher_exclusions, person_key)
    WHEN person_key = ANY(default_watcher_exclusions) THEN default_watcher_exclusions
    ELSE array_append(default_watcher_exclusions, person_key)
  END
  WHERE id = p_site AND NOT coalesce(is_inbox, false)
  RETURNING default_watcher_exclusions INTO saved;
  IF NOT FOUND THEN RAISE EXCEPTION 'This project is unavailable or you cannot edit it'; END IF;
  RETURN saved;
END;
$$;

REVOKE ALL ON FUNCTION public.set_project_default_watcher(uuid,text,uuid,boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_project_default_watcher(uuid,text,uuid,boolean) TO authenticated;

ALTER TABLE public.ticket_contacts
  ADD COLUMN IF NOT EXISTS dedicated_subcontractor_id uuid
    REFERENCES public.subcontractors(id) ON DELETE SET NULL;

CREATE OR REPLACE FUNCTION public.add_ticket_dedicated_watchers()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  dedicated_group uuid;
  vendor_id uuid;
  exclusions text[] := '{}';
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.site_id IS NOT DISTINCT FROM OLD.site_id THEN RETURN NEW; END IF;
  END IF;

  SELECT team.id, site.subcontractor_id, site.default_watcher_exclusions INTO dedicated_group, vendor_id, exclusions
  FROM public.sites site
  LEFT JOIN public.groups team ON team.id = site.default_group_id
    AND team.is_active AND NOT team.coverage_only
  WHERE site.id = NEW.site_id AND NOT coalesce(site.is_inbox, false);

  IF TG_OP = 'UPDATE' THEN
    DELETE FROM public.ticket_watchers
    WHERE ticket_id = NEW.id AND dedicated_team_id IS NOT NULL
      AND (dedicated_team_id IS DISTINCT FROM dedicated_group
        OR ('profile:' || user_id::text) = ANY(coalesce(exclusions, '{}')));

    DELETE FROM public.ticket_contacts
    WHERE ticket_id = NEW.id
      AND (dedicated_team_id IS NOT NULL OR dedicated_subcontractor_id IS NOT NULL)
      AND NOT manual_watcher
      AND ((dedicated_team_id IS NULL OR dedicated_team_id IS DISTINCT FROM dedicated_group)
          AND (dedicated_subcontractor_id IS NULL OR dedicated_subcontractor_id IS DISTINCT FROM vendor_id)
        OR ('contact:' || contact_id::text) = ANY(coalesce(exclusions, '{}')));

    UPDATE public.ticket_contacts
    SET team_watcher = false, dedicated_team_id = NULL, dedicated_subcontractor_id = NULL
    WHERE ticket_id = NEW.id AND manual_watcher
      AND ((dedicated_team_id IS NULL OR dedicated_team_id IS DISTINCT FROM dedicated_group)
          AND (dedicated_subcontractor_id IS NULL OR dedicated_subcontractor_id IS DISTINCT FROM vendor_id)
        OR ('contact:' || contact_id::text) = ANY(coalesce(exclusions, '{}')));

    UPDATE public.ticket_contacts SET team_watcher = false
    WHERE ticket_id = NEW.id AND dedicated_team_id IS NULL
      AND dedicated_subcontractor_id IS NULL AND team_watcher;
  END IF;

  INSERT INTO public.ticket_watchers(ticket_id, user_id, added_by, dedicated_team_id)
  SELECT NEW.id, profile.id, NEW.created_by, dedicated_group
  FROM public.group_members member JOIN public.profiles profile ON profile.id = member.member_id
  WHERE member.group_id = dedicated_group AND member.member_type = 'profile'
    AND profile.is_active AND profile.role <> 'customer'
    AND NOT (('profile:' || profile.id::text) = ANY(coalesce(exclusions, '{}')))
  ON CONFLICT (ticket_id, user_id) DO NOTHING;

  INSERT INTO public.ticket_contacts(ticket_id, contact_id, added_by, team_watcher, dedicated_team_id, dedicated_subcontractor_id)
  SELECT NEW.id, contact.id, NEW.created_by, true, member.group_id,
    CASE WHEN contact.subcontractor_id = vendor_id THEN vendor_id END
  FROM public.contacts contact
  LEFT JOIN public.group_members member ON member.group_id = dedicated_group
    AND member.member_type = 'contact' AND member.member_id = contact.id
  WHERE contact.is_active AND (member.group_id IS NOT NULL OR contact.subcontractor_id = vendor_id)
    AND NOT (('contact:' || contact.id::text) = ANY(coalesce(exclusions, '{}')))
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
