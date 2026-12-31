BEGIN;

CREATE OR REPLACE FUNCTION public.ticket_project_staff(p_site uuid)
RETURNS TABLE(id uuid) LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT DISTINCT profile.id
  FROM public.sites site
  JOIN public.groups team ON team.id = site.default_group_id AND team.is_active AND NOT team.coverage_only
  JOIN public.group_members member ON member.group_id = team.id AND member.member_type = 'profile'
  JOIN public.profiles profile ON profile.id = member.member_id
  WHERE site.id = p_site AND NOT coalesce(site.is_inbox,false)
    AND profile.is_active AND profile.role IN ('admin','dispatcher','pm','engineer','tech_manager');
$$;

REVOKE ALL ON FUNCTION public.ticket_project_staff(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ticket_project_staff(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.ticket_assignment_candidates(p_ticket uuid)
RETURNS TABLE(id uuid) LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT profile.id
  FROM public.tickets ticket CROSS JOIN public.profiles profile
  WHERE ticket.id = p_ticket AND public.requester_is_active() AND public.my_role() <> 'customer'
    AND public.ticket_visible(ticket.id) AND profile.is_active
    AND (
      EXISTS (SELECT 1 FROM public.ticket_project_staff(ticket.site_id) AS staff WHERE staff.id = profile.id)
      OR (profile.role IN ('engineer','tech_manager') AND (
        profile.id = ticket.created_by OR public.ticket_team_covers(profile.id, ticket.site_id, ticket.intake_zone_id, true)
      ))
    );
$$;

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
  FROM public.sites site JOIN public.groups team ON team.id = site.default_group_id AND team.is_active AND NOT team.coverage_only
  WHERE site.id = NEW.site_id AND NOT coalesce(site.is_inbox, false);
  IF NOT FOUND THEN RETURN NEW; END IF;

  NEW.assigned_group_id := dedicated_group;
  -- The dedicated subcontractor supplies its own technicians. The
  -- subcontractor validation trigger checks activity, company and technician flag.
  IF TG_OP = 'UPDATE' AND NEW.assigned_subcontractor_contact_id IS NOT DISTINCT FROM OLD.assigned_subcontractor_contact_id
  THEN NEW.assigned_subcontractor_contact_id := NULL; END IF;

  IF NEW.assigned_subcontractor_contact_id IS NOT NULL THEN NEW.assigned_to := NULL; END IF;
  IF NEW.assigned_to IS NOT NULL AND NEW.assigned_to IS DISTINCT FROM NEW.created_by AND NOT EXISTS (
    SELECT 1 FROM public.ticket_project_staff(NEW.site_id) staff WHERE staff.id = NEW.assigned_to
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

CREATE OR REPLACE FUNCTION public.insert_project_default_watchers(p_ticket uuid,p_site uuid,p_added_by uuid)
RETURNS void LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  dedicated_group uuid;
  vendor_id uuid;
  exclusions text[];
BEGIN
  SELECT team.id, site.subcontractor_id, site.default_watcher_exclusions INTO dedicated_group, vendor_id, exclusions
  FROM public.sites site
  LEFT JOIN public.groups team ON team.id = site.default_group_id
    AND team.is_active AND NOT team.coverage_only
  WHERE site.id = p_site AND NOT coalesce(site.is_inbox, false);
  INSERT INTO public.ticket_watchers(ticket_id, user_id, added_by, dedicated_team_id)
  SELECT p_ticket, profile.id, p_added_by, dedicated_group
  FROM public.group_members member JOIN public.profiles profile ON profile.id = member.member_id
  WHERE member.group_id = dedicated_group AND member.member_type = 'profile'
    AND profile.is_active AND profile.role <> 'customer'
    AND NOT (('profile:' || profile.id::text) = ANY(coalesce(exclusions, '{}')))
  ON CONFLICT (ticket_id, user_id) DO NOTHING;

  INSERT INTO public.ticket_contacts(ticket_id, contact_id, added_by, team_watcher, dedicated_team_id, dedicated_subcontractor_id)
  SELECT p_ticket, contact.id, p_added_by, true, member.group_id,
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
END;
$$;

REVOKE ALL ON FUNCTION public.insert_project_default_watchers(uuid,uuid,uuid) FROM PUBLIC, anon, authenticated;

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

  PERFORM public.insert_project_default_watchers(NEW.id, NEW.site_id, NEW.created_by);
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.add_ticket_project_watchers(p_ticket uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  project uuid;
BEGIN
  IF NOT coalesce(public.requester_is_active() AND public.my_role() IN ('admin','dispatcher','pm','engineer','tech_manager')
    AND public.ticket_visible(p_ticket), false) THEN
    RAISE EXCEPTION 'Permission to manage watchers on this ticket is required' USING ERRCODE = '42501';
  END IF;

  SELECT ticket.site_id INTO project
  FROM public.tickets ticket JOIN public.sites site ON site.id = ticket.site_id
  WHERE ticket.id = p_ticket AND ticket.mail_merged_into IS NULL
    AND NOT coalesce(site.is_inbox, false)
  FOR UPDATE OF ticket;
  IF NOT FOUND THEN RAISE EXCEPTION 'Link this ticket to a project before adding default watchers'; END IF;

  PERFORM public.insert_project_default_watchers(p_ticket,project,auth.uid());
END;
$$;

REVOKE ALL ON FUNCTION public.add_ticket_project_watchers(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.add_ticket_project_watchers(uuid) TO authenticated;

NOTIFY pgrst, 'reload schema';
COMMIT;
