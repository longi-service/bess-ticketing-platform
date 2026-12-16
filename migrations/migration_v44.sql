BEGIN;

ALTER TABLE public.groups ADD COLUMN IF NOT EXISTS coverage_only boolean;
UPDATE public.groups AS team SET coverage_only = EXISTS (
  SELECT 1 FROM public.project_zones AS zone WHERE zone.id = team.zone_id AND zone.parent_id IS NULL
) WHERE coverage_only IS NULL;
ALTER TABLE public.groups ALTER COLUMN coverage_only SET DEFAULT false,
  ALTER COLUMN coverage_only SET NOT NULL;

CREATE TABLE IF NOT EXISTS public.zone_members (
  zone_id uuid NOT NULL REFERENCES public.project_zones(id) ON DELETE CASCADE,
  profile_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  PRIMARY KEY (zone_id, profile_id)
);
ALTER TABLE public.zone_members ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS zone_members_read ON public.zone_members;
CREATE POLICY zone_members_read ON public.zone_members FOR SELECT TO authenticated
  USING (public.requester_is_active() AND public.my_role() <> 'customer');
GRANT SELECT ON public.zone_members TO authenticated;
CREATE INDEX IF NOT EXISTS zone_members_profile_idx ON public.zone_members(profile_id);

CREATE OR REPLACE FUNCTION public.set_zone_members(p_zone uuid, p_members uuid[])
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT coalesce(public.requester_is_active() AND public.my_role() IN ('admin','dispatcher','pm'), false) THEN
    RAISE EXCEPTION 'Insufficient permissions to edit zone members';
  END IF;
  PERFORM 1 FROM public.project_zones WHERE id = p_zone FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Zone not found'; END IF;
  IF EXISTS (
    SELECT 1 FROM unnest(p_members) selected(id)
    WHERE NOT EXISTS (SELECT 1 FROM public.profiles profile WHERE profile.id = selected.id
      AND profile.is_active AND profile.role IN ('engineer','tech_manager'))
  ) THEN RAISE EXCEPTION 'Choose active technicians'; END IF;

  DELETE FROM public.zone_members member
  USING public.profiles profile
  WHERE member.zone_id = p_zone AND member.profile_id = profile.id
    AND profile.is_active AND profile.role IN ('engineer','tech_manager')
    AND NOT (member.profile_id = ANY(coalesce(p_members, ARRAY[]::uuid[])));
  INSERT INTO public.zone_members(zone_id, profile_id)
  SELECT p_zone, id FROM unnest(p_members) selected(id) ON CONFLICT DO NOTHING;
END;
$$;

CREATE OR REPLACE FUNCTION public.ticket_team_covers(
  p_person uuid, p_site uuid, p_zone uuid, p_operational boolean
) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  WITH RECURSIVE site_chain(id, parent_site_id, zone_id, default_group_id) AS (
    SELECT id, parent_site_id, zone_id, default_group_id FROM public.sites WHERE id = p_site
    UNION
    SELECT site.id, site.parent_site_id, site.zone_id, site.default_group_id
    FROM public.sites site JOIN site_chain child ON child.parent_site_id = site.id
  ),
  zone_chain(id, parent_id) AS (
    SELECT zone.id, zone.parent_id FROM public.project_zones zone
    WHERE zone.id IN (SELECT zone_id FROM site_chain)
      OR (zone.id = p_zone AND NOT EXISTS (SELECT 1 FROM site_chain WHERE zone_id IS NOT NULL))
    UNION
    SELECT zone.id, zone.parent_id FROM public.project_zones zone JOIN zone_chain child ON child.parent_id = zone.id
  )
  SELECT EXISTS (
    SELECT 1 FROM public.zone_members member WHERE member.profile_id = p_person
      AND member.zone_id IN (SELECT id FROM zone_chain)
  ) OR EXISTS (
    SELECT 1 FROM public.group_members member JOIN public.groups team ON team.id = member.group_id
    WHERE member.member_type = 'profile' AND member.member_id = p_person AND team.is_active
      AND (NOT p_operational OR NOT team.coverage_only)
      AND (team.zone_id IN (SELECT id FROM zone_chain)
        OR team.id IN (SELECT default_group_id FROM site_chain)
        OR EXISTS (SELECT 1 FROM public.group_sites link WHERE link.group_id = team.id
          AND link.site_id IN (SELECT id FROM site_chain)))
  ) OR EXISTS (
    SELECT 1 FROM public.profiles profile WHERE profile.id = p_person
      AND EXISTS (SELECT 1 FROM site_chain WHERE id = ANY(profile.project_scope))
  );
$$;

CREATE OR REPLACE FUNCTION public.ticket_visible(tid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.tickets ticket
    JOIN public.profiles profile ON profile.id = auth.uid() AND profile.is_active
    WHERE ticket.id = tid AND (
      profile.role IN ('admin', 'dispatcher', 'pm')
      OR ticket.created_by = profile.id OR ticket.assigned_to = profile.id
      OR (profile.role IN ('engineer','tech_manager') AND (
        public.ticket_team_covers(profile.id, ticket.site_id, ticket.intake_zone_id, false)
        OR EXISTS (SELECT 1 FROM public.ticket_watchers w WHERE w.ticket_id = tid AND w.user_id = profile.id)
        OR EXISTS (SELECT 1 FROM public.ticket_tasks task WHERE task.ticket_id = tid AND task.assignee_id = profile.id)
      ))
    )
  );
$$;

CREATE OR REPLACE FUNCTION public.validate_ticket_team_assignee()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  selected_role text;
  selected_active boolean;
BEGIN
  IF NEW.assigned_to IS NULL THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.assigned_to IS NOT DISTINCT FROM OLD.assigned_to
      AND NEW.site_id IS NOT DISTINCT FROM OLD.site_id
      AND NEW.intake_zone_id IS NOT DISTINCT FROM OLD.intake_zone_id THEN RETURN NEW; END IF;
  END IF;
  SELECT role, is_active INTO selected_role, selected_active
    FROM public.profiles WHERE id = NEW.assigned_to;
  IF selected_role IN ('engineer','tech_manager') AND NOT (
    coalesce(selected_active, false) AND (
      NEW.assigned_to = NEW.created_by
      OR public.ticket_team_covers(NEW.assigned_to, NEW.site_id, NEW.intake_zone_id, true)
    )
  ) THEN
    RAISE EXCEPTION 'Choose a technician with operational coverage of this project';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS zzz_validate_ticket_team_assignee ON public.tickets;
CREATE TRIGGER zzz_validate_ticket_team_assignee BEFORE INSERT OR UPDATE OF assigned_to, site_id, intake_zone_id ON public.tickets
FOR EACH ROW EXECUTE FUNCTION public.validate_ticket_team_assignee();

CREATE OR REPLACE FUNCTION public.ticket_assignment_candidates(p_ticket uuid)
RETURNS TABLE(id uuid) LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT profile.id
  FROM public.tickets ticket CROSS JOIN public.profiles profile
  WHERE ticket.id = p_ticket AND public.requester_is_active() AND public.my_role() <> 'customer'
    AND public.ticket_visible(ticket.id) AND profile.is_active
    AND profile.role IN ('engineer','tech_manager') AND (
      profile.id = ticket.created_by OR
      public.ticket_team_covers(profile.id, ticket.site_id, ticket.intake_zone_id, true)
    );
$$;

CREATE OR REPLACE FUNCTION public.ticket_task_candidates(p_ticket uuid)
RETURNS TABLE(id uuid, display_name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT profile.id, coalesce(profile.display_name, profile.email)::text
  FROM public.profiles profile
  WHERE profile.is_active AND profile.role IN ('admin','dispatcher','pm','engineer','tech_manager')
    AND public.can_use_ticket_mail(p_ticket)
  ORDER BY 2,1
$$;

CREATE OR REPLACE FUNCTION public.post_targeted_ticket_comment(p_ticket uuid,p_body text,p_internal boolean,p_person uuid,p_task boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
 comment uuid;
 ticket_row public.tickets%ROWTYPE;
BEGIN
 IF NOT EXISTS (SELECT 1 FROM public.ticket_task_candidates(p_ticket) WHERE id=p_person) THEN
   RAISE EXCEPTION 'Choose an eligible colleague';
 END IF;
 IF length(coalesce(btrim(p_body),'')) NOT BETWEEN 1 AND 10000 THEN RAISE EXCEPTION 'Enter a comment'; END IF;
 SELECT * INTO STRICT ticket_row FROM public.tickets WHERE id=p_ticket AND mail_merged_into IS NULL FOR UPDATE;
 INSERT INTO public.ticket_comments(ticket_id,author_id,body,is_internal)
 VALUES(p_ticket,auth.uid(),btrim(p_body),coalesce(p_internal,true)) RETURNING id INTO comment;
 IF p_task THEN
   INSERT INTO public.ticket_tasks(ticket_id,comment_id,assignee_id,created_by,description)
   VALUES(p_ticket,comment,p_person,auth.uid(),btrim(p_body));
 END IF;
 IF NOT coalesce(p_person = ANY(public.ticket_audience(ticket_row)),false)
    AND (coalesce(p_internal,true) OR p_person IS DISTINCT FROM ticket_row.created_by) THEN
   PERFORM public.notify_users(ticket_row,'comment_added',NULL,ARRAY[p_person],auth.uid());
 END IF;
 IF NOT p_task THEN
   INSERT INTO public.ticket_watchers(ticket_id,user_id,added_by)
   VALUES(p_ticket,p_person,auth.uid()) ON CONFLICT(ticket_id,user_id)
   DO UPDATE SET dedicated_team_id = NULL;
 END IF;
END;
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
  IF NEW.assigned_subcontractor_contact_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.group_members member WHERE member.group_id = dedicated_group
      AND member.member_type = 'contact' AND member.member_id = NEW.assigned_subcontractor_contact_id
  ) THEN RAISE EXCEPTION 'Choose a technician from the dedicated team'; END IF;

  IF NEW.assigned_subcontractor_contact_id IS NOT NULL THEN NEW.assigned_to := NULL; END IF;
  IF NEW.assigned_to IS NOT NULL AND NEW.assigned_to IS DISTINCT FROM NEW.created_by AND NOT EXISTS (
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
  FROM public.sites site JOIN public.groups team ON team.id = site.default_group_id AND team.is_active AND NOT team.coverage_only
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

REVOKE ALL ON FUNCTION public.ticket_team_covers(uuid,uuid,uuid,boolean),
  public.ticket_assignment_candidates(uuid), public.set_zone_members(uuid,uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ticket_assignment_candidates(uuid), public.set_zone_members(uuid,uuid[]) TO authenticated;
NOTIFY pgrst, 'reload schema';
COMMIT;
