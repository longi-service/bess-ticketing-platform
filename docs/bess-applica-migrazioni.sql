-- Rilascio in produzione. Le migrazioni da v15 a v31 vengono salvate con COMMIT.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '45s';


-- migration_v15.sql
-- Run after v14. Existing sites and ticket deadlines are preserved.

CREATE TABLE IF NOT EXISTS public.project_zones (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (btrim(name) <> ''),
  parent_id uuid REFERENCES public.project_zones(id) ON DELETE RESTRICT CHECK (parent_id <> id)
);
CREATE UNIQUE INDEX IF NOT EXISTS project_zones_sibling_name
  ON public.project_zones (coalesce(parent_id, '00000000-0000-0000-0000-000000000000'), lower(name));
ALTER TABLE public.project_zones ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS project_zones_read ON public.project_zones;
CREATE POLICY project_zones_read ON public.project_zones FOR SELECT TO authenticated
  USING (public.requester_is_active());
DROP POLICY IF EXISTS project_zones_create ON public.project_zones;
CREATE POLICY project_zones_create ON public.project_zones FOR INSERT TO authenticated
  WITH CHECK (public.requester_is_active() AND public.my_role() IN ('admin', 'dispatcher', 'pm'));
GRANT SELECT, INSERT ON public.project_zones TO authenticated;

ALTER TABLE public.sites
  ADD COLUMN IF NOT EXISTS zone_id uuid REFERENCES public.project_zones(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS is_inbox boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS support_type text CHECK (support_type IN ('ltsa', 'std_sla', 'std_no_sla')),
  ADD COLUMN IF NOT EXISTS plant_sla jsonb,
  ADD COLUMN IF NOT EXISTS service_scope jsonb;
CREATE UNIQUE INDEX IF NOT EXISTS sites_single_inbox ON public.sites (is_inbox) WHERE is_inbox;

INSERT INTO public.project_zones (name) VALUES ('EU BESS Support') ON CONFLICT DO NOTHING;
INSERT INTO public.project_zones (name, parent_id)
SELECT 'Italia', id FROM public.project_zones
WHERE parent_id IS NULL AND lower(name) = 'eu bess support'
ON CONFLICT DO NOTHING;
INSERT INTO public.sites (code, name, zone_id, is_inbox)
SELECT 'BESS-INBOX', 'INBOX', id, true FROM public.project_zones
WHERE parent_id IS NULL AND lower(name) = 'eu bess support'
ON CONFLICT (code) DO NOTHING;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.sites WHERE is_inbox) THEN
    RAISE EXCEPTION 'BESS-INBOX conflicts with an existing plant';
  END IF;
END;
$$;

ALTER TABLE public.tickets
  ADD COLUMN IF NOT EXISTS intake_channel text
    CHECK (intake_channel IN ('ai', 'call_center', 'email', 'automation')),
  ADD COLUMN IF NOT EXISTS first_notified_at timestamptz,
  ADD COLUMN IF NOT EXISTS taken_in_charge_at timestamptz,
  ADD COLUMN IF NOT EXISTS sla_reaction_minutes integer;

CREATE OR REPLACE FUNCTION public.plant_sla_deadline(
  p_start timestamptz, p_term jsonb, p_tz text, p_country text
) RETURNS timestamptz LANGUAGE plpgsql STABLE SET search_path = public, pg_temp AS $$
DECLARE
  amount numeric;
  local_due timestamp;
BEGIN
  IF (p_term->>'enabled') IS DISTINCT FROM 'true' THEN RETURN NULL; END IF;
  amount := (p_term->>'value')::numeric;
  IF p_term->>'unit' = 'hours' THEN RETURN p_start + amount * interval '1 hour'; END IF;
  local_due := p_start AT TIME ZONE p_tz;
  IF p_term->>'unit' = 'calendar_days' THEN
    local_due := local_due + make_interval(days => amount::integer);
  ELSE
    WHILE amount > 0 LOOP
      local_due := local_due + interval '1 day';
      IF extract(isodow FROM local_due) <= 5 AND NOT EXISTS (
        SELECT 1 FROM public.holidays WHERE country_code = p_country AND day = local_due::date
      ) THEN amount := amount - 1; END IF;
    END LOOP;
  END IF;
  RETURN local_due AT TIME ZONE p_tz;
END;
$$;

CREATE OR REPLACE FUNCTION public.validate_plant_service() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  term jsonb;
  band jsonb;
  minute_of_day integer;
  start_min integer;
  end_min integer;
  seen boolean[] := array_fill(false, ARRAY[1440], ARRAY[0]);
BEGIN
  IF NEW.is_inbox OR NEW.support_type IS NULL THEN RETURN NEW; END IF;
  IF NEW.zone_id IS NULL OR NEW.parent_site_id IS NOT NULL OR jsonb_typeof(NEW.service_scope) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Choose a zone and configure the service scope';
  END IF;
  IF NEW.support_type = 'std_no_sla' THEN
    NEW.plant_sla := '{"availability":false,"availability_pct":0,"response_minutes":0,"reaction_minutes":0,"bands":[],"onsite":{"enabled":false,"value":0},"resolution":{"enabled":false,"value":0}}';
    RETURN NEW;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = NEW.plant_sla->>'timezone')
    OR coalesce((NEW.plant_sla->>'response_minutes')::integer, 0) <= 0
    OR coalesce((NEW.plant_sla->>'reaction_minutes')::integer, 0) <= 0
    OR NEW.plant_sla->>'availability' IS NULL
    OR (NEW.plant_sla->>'availability' = 'true' AND coalesce((NEW.plant_sla->>'availability_pct')::integer, 0) NOT BETWEEN 96 AND 99)
  THEN RAISE EXCEPTION 'Complete the plant SLA settings'; END IF;
  FOREACH term IN ARRAY ARRAY[NEW.plant_sla->'onsite', NEW.plant_sla->'resolution'] LOOP
    IF term->>'enabled' IS NULL OR (term->>'enabled' = 'true' AND (
      coalesce(term->>'unit', '') NOT IN ('hours', 'working_days', 'calendar_days')
      OR coalesce((term->>'value')::numeric, 0) <= 0
      OR (term->>'unit' <> 'hours' AND ((term->>'value')::numeric <> trunc((term->>'value')::numeric)
        OR (term->>'value')::numeric > 3650))
    )) THEN RAISE EXCEPTION 'Enter a positive deadline and use whole days for day-based terms'; END IF;
  END LOOP;
  IF jsonb_array_length(coalesce(NEW.plant_sla->'bands', '[]')) > 3 THEN
    RAISE EXCEPTION 'Configure up to three response time bands';
  END IF;
  FOR band IN SELECT value FROM jsonb_array_elements(coalesce(NEW.plant_sla->'bands', '[]')) LOOP
    IF band->>'enabled' IS DISTINCT FROM 'true' THEN CONTINUE; END IF;
    IF coalesce(band->>'start', '') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
      OR coalesce(band->>'end', '') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
      OR band->>'start' = band->>'end'
      OR coalesce((band->>'minutes')::integer, 0) <= 0
    THEN RAISE EXCEPTION 'Complete each enabled response time band'; END IF;
    start_min := extract(epoch FROM (band->>'start')::time) / 60;
    end_min := extract(epoch FROM (band->>'end')::time) / 60;
    FOR minute_of_day IN 0..1439 LOOP
      IF (minute_of_day - start_min + 1440) % 1440 < (end_min - start_min + 1440) % 1440 THEN
        IF seen[minute_of_day] THEN RAISE EXCEPTION 'Response time bands must not overlap'; END IF;
        seen[minute_of_day] := true;
      END IF;
    END LOOP;
  END LOOP;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS validate_plant_service ON public.sites;
CREATE TRIGGER validate_plant_service BEFORE INSERT OR UPDATE OF zone_id, parent_site_id, support_type, plant_sla, service_scope ON public.sites
FOR EACH ROW EXECUTE FUNCTION public.validate_plant_service();

CREATE OR REPLACE FUNCTION public.apply_ticket_intake() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  plant public.sites%ROWTYPE;
  terms jsonb;
  band jsonb;
  local_time time;
  starts time;
  ends time;
  tz text;
  response_minutes integer;
BEGIN
  IF TG_OP = 'INSERT' AND NEW.intake_channel IS NOT NULL THEN
    SELECT id INTO STRICT NEW.site_id FROM public.sites WHERE is_inbox;
    NEW.status := 'open';
    NEW.assigned_to := NULL;
    NEW.assigned_group_id := NULL;
    NEW.taken_in_charge_at := NULL;
  END IF;
  IF TG_OP = 'INSERT' AND NEW.intake_channel IS NULL
      AND EXISTS (SELECT 1 FROM public.sites WHERE id = NEW.site_id AND is_inbox) THEN
    RAISE EXCEPTION 'INBOX requires an intake channel';
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.taken_in_charge_at := NULL;
    NEW.first_notified_at := coalesce(NEW.first_notified_at, NEW.created_at, now());
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF EXISTS (SELECT 1 FROM public.sites WHERE id = OLD.site_id AND is_inbox) THEN
      IF NEW.site_id IS DISTINCT FROM OLD.site_id THEN
        IF NOT coalesce(public.requester_is_active() AND public.my_role() IN ('admin', 'dispatcher'), false)
          OR NOT EXISTS (SELECT 1 FROM public.sites WHERE id = NEW.site_id AND zone_id IS NOT NULL
            AND support_type IS NOT NULL AND status = 'active' AND NOT is_inbox)
        THEN RAISE EXCEPTION 'Choose a configured, active destination project'; END IF;
      ELSIF NEW.status IS DISTINCT FROM 'open' OR NEW.assigned_to IS NOT NULL
        OR NEW.assigned_group_id IS NOT NULL OR NEW.taken_in_charge_at IS NOT NULL
      THEN RAISE EXCEPTION 'Route the ticket to a project before taking charge'; END IF;
    ELSIF NEW.site_id IS DISTINCT FROM OLD.site_id
      AND EXISTS (SELECT 1 FROM public.sites WHERE id = NEW.site_id AND is_inbox) THEN
      RAISE EXCEPTION 'INBOX accepts new automatic tickets';
    END IF;
    IF OLD.taken_in_charge_at IS NOT NULL THEN
      NEW.taken_in_charge_at := OLD.taken_in_charge_at;
    ELSIF NEW.taken_in_charge_at IS NOT NULL
      OR (OLD.first_notified_at IS NOT NULL AND OLD.status = 'assigned' AND NEW.status = 'in_progress')
    THEN
      NEW.taken_in_charge_at := now();
    END IF;
    NEW.intake_channel := OLD.intake_channel;
    NEW.first_notified_at := OLD.first_notified_at;
    IF NEW.taken_in_charge_at IS NULL AND (
      (NEW.status <> OLD.status AND NEW.status IN ('in_progress', 'resolved', 'pending_customer', 'closed'))
      OR (NEW.assigned_to IS DISTINCT FROM OLD.assigned_to AND NEW.assigned_to = auth.uid())
    ) THEN NEW.taken_in_charge_at := now(); END IF;
    IF NEW.site_id IS NOT DISTINCT FROM OLD.site_id THEN
      IF OLD.sla_reaction_minutes IS NOT NULL OR OLD.intake_channel IS NOT NULL THEN
        NEW.sla_response_at := OLD.sla_response_at;
        NEW.sla_onsite_at := OLD.sla_onsite_at;
        NEW.sla_resolve_at := OLD.sla_resolve_at;
        NEW.is_ltsa := OLD.is_ltsa;
        NEW.sla_reaction_minutes := OLD.sla_reaction_minutes;
      END IF;
      RETURN NEW;
    END IF;
  END IF;
  SELECT * INTO plant FROM public.sites WHERE id = NEW.site_id;
  IF TG_OP = 'UPDATE' AND NEW.site_id IS DISTINCT FROM OLD.site_id
    AND plant.support_type IS NULL AND OLD.sla_reaction_minutes IS NOT NULL THEN
    RAISE EXCEPTION 'Configure the destination project before routing this ticket';
  END IF;
  IF plant.is_inbox OR plant.support_type = 'std_no_sla' THEN
    NEW.is_ltsa := false;
    NEW.sla_response_at := NULL;
    NEW.sla_onsite_at := NULL;
    NEW.sla_resolve_at := NULL;
    NEW.sla_reaction_minutes := 0;
  ELSIF plant.support_type IS NOT NULL THEN
    terms := plant.plant_sla;
    tz := terms->>'timezone';
    local_time := (coalesce(NEW.first_notified_at, NEW.created_at) AT TIME ZONE tz)::time;
    response_minutes := (terms->>'response_minutes')::integer;
    FOR band IN SELECT value FROM jsonb_array_elements(terms->'bands') LOOP
      IF band->>'enabled' IS DISTINCT FROM 'true' THEN CONTINUE; END IF;
      starts := (band->>'start')::time;
      ends := (band->>'end')::time;
      IF (starts < ends AND local_time >= starts AND local_time < ends)
        OR (starts > ends AND (local_time >= starts OR local_time < ends))
      THEN response_minutes := (band->>'minutes')::integer; EXIT; END IF;
    END LOOP;
    NEW.is_ltsa := plant.support_type = 'ltsa';
    IF NEW.is_ltsa THEN NEW.priority := 'urgent'; END IF;
    NEW.sla_response_at := coalesce(NEW.first_notified_at, NEW.created_at) + make_interval(mins => response_minutes);
    NEW.sla_onsite_at := public.plant_sla_deadline(coalesce(NEW.first_notified_at, NEW.created_at), terms->'onsite', tz, plant.country);
    NEW.sla_resolve_at := public.plant_sla_deadline(coalesce(NEW.first_notified_at, NEW.created_at), terms->'resolution', tz, plant.country);
    NEW.sla_reaction_minutes := (terms->>'reaction_minutes')::integer;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS apply_ticket_intake ON public.tickets;
CREATE TRIGGER apply_ticket_intake BEFORE INSERT OR UPDATE ON public.tickets
FOR EACH ROW EXECUTE FUNCTION public.apply_ticket_intake();

CREATE OR REPLACE FUNCTION public.route_new_ticket(
  p_ticket_id uuid, p_current_site uuid, p_target_site uuid, p_workflow text
) RETURNS void LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  target public.sites%ROWTYPE;
BEGIN
  IF NOT coalesce(public.requester_is_active() AND public.my_role() IN ('admin', 'dispatcher'), false)
  THEN RAISE EXCEPTION 'Routing requires a Help Desk role'; END IF;
  SELECT * INTO target FROM public.sites WHERE id = p_target_site AND NOT is_inbox
    AND zone_id IS NOT NULL AND support_type IS NOT NULL AND status = 'active';
  IF NOT FOUND THEN RAISE EXCEPTION 'Choose a configured, active destination project'; END IF;
  UPDATE public.tickets SET site_id = target.id, assigned_group_id = target.default_group_id, workflow_key = p_workflow
    WHERE id = p_ticket_id AND status = 'open' AND site_id IS NOT DISTINCT FROM p_current_site;
  IF NOT FOUND THEN RAISE EXCEPTION 'The ticket has changed. Reload it before routing.'; END IF;
  IF p_target_site IS DISTINCT FROM p_current_site THEN
    INSERT INTO public.ticket_events (ticket_id, actor_id, kind, detail)
    VALUES (p_ticket_id, auth.uid(), 'status', 'Routed to ' || target.name);
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.take_ticket_in_charge(p_ticket_id uuid)
RETURNS void LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  UPDATE public.tickets
  SET taken_in_charge_at = now(), status = CASE WHEN status IN ('open', 'assigned') THEN 'in_progress' ELSE status END
  WHERE id = p_ticket_id AND status NOT IN ('closed', 'resolved')
    AND taken_in_charge_at IS NULL AND public.requester_is_active()
    AND (public.my_role() IN ('admin', 'dispatcher')
      OR (public.my_role() IN ('engineer', 'tech_manager') AND assigned_to = auth.uid()));
  IF NOT FOUND THEN RAISE EXCEPTION 'The ticket cannot be taken in charge. Reload it and verify the assignment.'; END IF;
  INSERT INTO public.ticket_events (ticket_id, actor_id, kind, detail)
  VALUES (p_ticket_id, auth.uid(), 'status', 'Taken in charge');
END;
$$;

REVOKE ALL ON FUNCTION public.route_new_ticket(uuid, uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.take_ticket_in_charge(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.route_new_ticket(uuid, uuid, uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.take_ticket_in_charge(uuid) TO authenticated;

NOTIFY pgrst, 'reload schema';

-- migration_v16.sql
-- Run after v15 to enable zone editing and deletion.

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

-- migration_v17.sql
-- Run after v16 to allow support categories without plants.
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

-- migration_v18.sql
-- Run after v17 to allow deletion of manually added, empty categories.
CREATE OR REPLACE FUNCTION public.delete_zone_support_category(
  p_zone_id uuid, p_segment text, p_support_type text
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT coalesce(public.requester_is_active() AND public.my_role() IN ('admin', 'dispatcher', 'pm'), false)
  THEN RAISE EXCEPTION 'Zone management requires permission'; END IF;

  IF EXISTS (
    SELECT 1 FROM public.sites
    WHERE zone_id = p_zone_id AND segment = p_segment AND support_type = p_support_type
      AND NOT is_inbox
  ) THEN RAISE EXCEPTION 'Move the plants before deleting this support category'; END IF;

  DELETE FROM public.zone_support_categories
    WHERE zone_id = p_zone_id AND segment = p_segment AND support_type = p_support_type;
END;
$$;

REVOKE ALL ON FUNCTION public.delete_zone_support_category(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.delete_zone_support_category(uuid, text, text) TO authenticated;
NOTIFY pgrst, 'reload schema';

-- migration_v19.sql
-- Run after v18. Existing inventory stays in its current warehouse.

ALTER TABLE public.project_zones
  ADD COLUMN IF NOT EXISTS warehouse_ref_id uuid REFERENCES public.warehouses(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS create_warehouse boolean NOT NULL DEFAULT false;
ALTER TABLE public.sites
  ADD COLUMN IF NOT EXISTS warehouse_ref_id uuid REFERENCES public.warehouses(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS dedicated_warehouse_owner text CHECK (dedicated_warehouse_owner IN ('longi', 'customer'));
ALTER TABLE public.warehouses
  ADD COLUMN IF NOT EXISTS zone_id uuid REFERENCES public.project_zones(id) ON DELETE RESTRICT
    CHECK (zone_id IS NULL OR site_id IS NULL),
  ADD COLUMN IF NOT EXISTS inventory_owner text CHECK (inventory_owner IN ('longi', 'customer')),
  ADD COLUMN IF NOT EXISTS created_from_project boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX IF NOT EXISTS warehouses_one_generated_zone
  ON public.warehouses(zone_id) WHERE created_from_project AND zone_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS warehouses_one_generated_site_owner
  ON public.warehouses(site_id, inventory_owner) WHERE created_from_project AND site_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.create_configured_warehouse() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_TABLE_NAME = 'project_zones' THEN
    IF NEW.create_warehouse THEN
      INSERT INTO public.warehouses (code, name, zone_id, inventory_owner, created_from_project)
      VALUES ('ZONE-' || NEW.id, NEW.name || ' Warehouse', NEW.id, 'longi', true)
      ON CONFLICT (zone_id) WHERE created_from_project AND zone_id IS NOT NULL DO NOTHING;
    END IF;
  ELSIF NOT NEW.is_inbox AND NEW.dedicated_warehouse_owner IS NOT NULL THEN
    INSERT INTO public.warehouses (code, name, site_id, inventory_owner, created_from_project, type)
    VALUES ('SITE-' || NEW.id || '-' || upper(NEW.dedicated_warehouse_owner),
      NEW.name || CASE NEW.dedicated_warehouse_owner WHEN 'customer' THEN ' Customer Warehouse' ELSE ' LONGi Warehouse' END,
      NEW.id, NEW.dedicated_warehouse_owner, true, 'on_site')
    ON CONFLICT (site_id, inventory_owner) WHERE created_from_project AND site_id IS NOT NULL DO NOTHING;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS create_zone_warehouse ON public.project_zones;
CREATE TRIGGER create_zone_warehouse AFTER INSERT OR UPDATE OF create_warehouse ON public.project_zones
FOR EACH ROW EXECUTE FUNCTION public.create_configured_warehouse();
DROP TRIGGER IF EXISTS create_site_warehouse ON public.sites;
CREATE TRIGGER create_site_warehouse AFTER INSERT OR UPDATE OF dedicated_warehouse_owner ON public.sites
FOR EACH ROW EXECUTE FUNCTION public.create_configured_warehouse();

-- Update the same edit operation introduced in v16, including cycle protection.
CREATE OR REPLACE FUNCTION public.edit_project_zone(
  p_zone_id uuid, p_name text, p_parent_id uuid, p_warehouse_ref_id uuid, p_create_warehouse boolean
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM public.edit_project_zone(p_zone_id, p_name, p_parent_id);
  UPDATE public.project_zones SET warehouse_ref_id = p_warehouse_ref_id,
    create_warehouse = p_create_warehouse WHERE id = p_zone_id;
END;
$$;
REVOKE ALL ON FUNCTION public.edit_project_zone(uuid, text, uuid, uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.edit_project_zone(uuid, text, uuid, uuid, boolean) TO authenticated;

-- The closest configured zone provides the shared warehouse when the site
-- does not specify one. Warehouses physically attached to the site remain usable.
CREATE OR REPLACE FUNCTION public.site_issue_warehouse_ids(p_site_id uuid) RETURNS SETOF uuid
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  WITH RECURSIVE lineage AS (
    SELECT z.id, z.parent_id, z.warehouse_ref_id, 0 AS depth
    FROM public.sites s JOIN public.project_zones z ON z.id = s.zone_id WHERE s.id = p_site_id
    UNION ALL
    SELECT z.id, z.parent_id, z.warehouse_ref_id, l.depth + 1
    FROM lineage l JOIN public.project_zones z ON z.id = l.parent_id
  ), shared AS (
    SELECT coalesce(s.warehouse_ref_id, (
      SELECT coalesce(l.warehouse_ref_id, w.id)
      FROM lineage l LEFT JOIN public.warehouses w ON w.zone_id = l.id AND w.created_from_project
      WHERE l.warehouse_ref_id IS NOT NULL OR w.id IS NOT NULL
      ORDER BY l.depth LIMIT 1
    )) AS id
    FROM public.sites s WHERE s.id = p_site_id
  )
  SELECT id FROM public.warehouses WHERE site_id = p_site_id AND p_site_id IS NOT NULL
  UNION SELECT w.id FROM shared JOIN public.warehouses w ON w.id = shared.id
    WHERE w.inventory_owner IS DISTINCT FROM 'customer'
$$;
REVOKE ALL ON FUNCTION public.site_issue_warehouse_ids(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.site_issue_warehouse_ids(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.issue_spare_part(p_ticket_id uuid, p_part_id uuid, p_qty numeric, p_warehouse_id uuid DEFAULT NULL::uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_actor    uuid := auth.uid();
  v_site     uuid;
  v_wh       uuid;
  v_qty      numeric;
  v_reserved numeric;
  v_txn_id   uuid;
BEGIN
  -- 1. Quantity must be a positive number.
  IF p_qty IS NULL OR p_qty <= 0 THEN
    RAISE EXCEPTION 'Quantity must be a positive number';
  END IF;

  -- 2. Caller must be signed in.
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;
  IF NOT coalesce(public.requester_is_active() AND
      public.my_role() IN ('admin', 'dispatcher', 'pm', 'engineer', 'tech_manager'), false) THEN
    RAISE EXCEPTION 'Warehouse access required';
  END IF;

  -- 3. Caller must see the ticket (active user + v1 visibility rule).
  --    A missing ticket is not visible, so this also rejects bad ids.
  IF NOT public.ticket_visible(p_ticket_id) THEN
    RAISE EXCEPTION 'Ticket not visible or not found';
  END IF;

  SELECT site_id INTO v_site FROM public.tickets WHERE id = p_ticket_id;

  -- 4. Resolve the physical warehouse within the project's supply scope.
  IF p_warehouse_id IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM public.site_issue_warehouse_ids(v_site) AS allowed(id)
      WHERE id = p_warehouse_id) THEN
      RAISE EXCEPTION 'Warehouse is not linked to this ticket''s site';
    END IF;
    v_wh := p_warehouse_id;
  ELSE
    SELECT w.id INTO v_wh
    FROM public.warehouses w JOIN public.site_issue_warehouse_ids(v_site) AS allowed(id) ON allowed.id = w.id
    ORDER BY (w.site_id = v_site) DESC NULLS LAST, w.created_at, w.id LIMIT 1;
    IF NOT FOUND THEN RAISE EXCEPTION 'No warehouse linked to this ticket''s site'; END IF;
  END IF;

  -- 5. Lock the stock row; a missing row counts as 0 available.
  --    v12 (M9-06): available = on hand - reserved, not on hand alone.
  SELECT qty, reserved_qty INTO v_qty, v_reserved
    FROM public.stock_levels
   WHERE warehouse_id = v_wh AND part_id = p_part_id
   FOR UPDATE;
  IF NOT FOUND THEN
    v_qty := 0;
    v_reserved := 0;
  END IF;
  IF (v_qty - v_reserved) < p_qty THEN
    RAISE EXCEPTION 'Insufficient stock: have %, need %', (v_qty - v_reserved), p_qty;
  END IF;

  -- 6. Reserve + ledger row, atomically (any failure rolls back).
  --    v12 (M9-06): qty is untouched until the approval finalizes it.
  UPDATE public.stock_levels
     SET reserved_qty = reserved_qty + p_qty
   WHERE warehouse_id = v_wh AND part_id = p_part_id;

  INSERT INTO public.part_transactions
    (warehouse_id, part_id, qty_delta, ticket_id, actor_id, reservation_status)
  VALUES (v_wh, p_part_id, -p_qty, p_ticket_id, v_actor, 'reserved')
  RETURNING id INTO v_txn_id;

  RETURN v_txn_id;
END;
$function$;

NOTIFY pgrst, 'reload schema';

-- migration_v20.sql
-- Run after v19 to allow both dedicated warehouse owners on one plant.

ALTER TABLE public.sites
  ADD COLUMN IF NOT EXISTS dedicated_warehouse_owners text[]
    CHECK (dedicated_warehouse_owners <@ ARRAY['longi', 'customer']::text[]
      AND array_position(dedicated_warehouse_owners, NULL) IS NULL
      AND cardinality(dedicated_warehouse_owners) <= 2);

CREATE OR REPLACE FUNCTION public.create_configured_warehouse() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  owner text;
BEGIN
  IF TG_TABLE_NAME = 'project_zones' THEN
    IF NEW.create_warehouse THEN
      INSERT INTO public.warehouses (code, name, zone_id, inventory_owner, created_from_project)
      VALUES ('ZONE-' || NEW.id, NEW.name || ' Warehouse', NEW.id, 'longi', true)
      ON CONFLICT (zone_id) WHERE created_from_project AND zone_id IS NOT NULL DO NOTHING;
    END IF;
  ELSIF NOT NEW.is_inbox THEN
    FOREACH owner IN ARRAY coalesce(NEW.dedicated_warehouse_owners,
      array_remove(ARRAY[NEW.dedicated_warehouse_owner], NULL)) LOOP
      INSERT INTO public.warehouses (code, name, site_id, inventory_owner, created_from_project, type)
      VALUES ('SITE-' || NEW.id || '-' || upper(owner),
        NEW.name || CASE owner WHEN 'customer' THEN ' Customer Warehouse' ELSE ' LONGi Warehouse' END,
        NEW.id, owner, true, 'on_site')
      ON CONFLICT (site_id, inventory_owner) WHERE created_from_project AND site_id IS NOT NULL DO NOTHING;
    END LOOP;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS create_site_warehouse ON public.sites;
CREATE TRIGGER create_site_warehouse AFTER INSERT OR UPDATE OF dedicated_warehouse_owner, dedicated_warehouse_owners ON public.sites
FOR EACH ROW EXECUTE FUNCTION public.create_configured_warehouse();

NOTIFY pgrst, 'reload schema';

-- migration_v21.sql
-- Run after v20. Existing address and contact columns remain readable.
ALTER TABLE public.warehouses
  ADD COLUMN IF NOT EXISTS logistics jsonb CHECK (
    logistics IS NULL OR (
      jsonb_typeof(logistics) = 'object'
      AND (NOT logistics ? 'address' OR jsonb_typeof(logistics->'address') = 'object')
      AND (NOT logistics ? 'contacts' OR jsonb_typeof(logistics->'contacts') = 'array')
    )
  );
NOTIFY pgrst, 'reload schema';

-- migration_v22.sql
-- Run after v21. Register custom workflows without changing workflow keys on existing tickets.

CREATE TABLE IF NOT EXISTS public.ticket_workflows (
  key text PRIMARY KEY CHECK (key ~ '^[a-z][a-z0-9_]*$'),
  name text NOT NULL CHECK (btrim(name) <> '')
);
INSERT INTO public.ticket_workflows (key, name)
VALUES ('ci', 'C&I (AIO)'), ('utility', 'Utility') ON CONFLICT DO NOTHING;
ALTER TABLE public.ticket_workflows ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ticket_workflows_read ON public.ticket_workflows;
CREATE POLICY ticket_workflows_read ON public.ticket_workflows FOR SELECT TO authenticated
  USING (public.requester_is_active());
GRANT SELECT ON public.ticket_workflows TO authenticated;

ALTER TABLE public.workflow_states DROP CONSTRAINT IF EXISTS workflow_states_key_chk;
ALTER TABLE public.tickets DROP CONSTRAINT IF EXISTS tickets_workflow_key_chk;
-- Replace the legacy status enum check when present. Preserve other checks.
DO $$
DECLARE check_name text;
BEGIN
  FOR check_name IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'public.tickets'::regclass AND contype = 'c'
      AND conkey = ARRAY[(SELECT attnum FROM pg_attribute
        WHERE attrelid = 'public.tickets'::regclass AND attname = 'status')]
      AND pg_get_constraintdef(oid) LIKE '%''open''%'
      AND pg_get_constraintdef(oid) LIKE '%''closed''%'
  LOOP
    EXECUTE format('ALTER TABLE public.tickets DROP CONSTRAINT %I', check_name);
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION public.require_workflow_manager() RETURNS void
LANGUAGE plpgsql STABLE SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT coalesce(public.requester_is_active() AND public.my_role() IN ('admin', 'dispatcher'), false)
  THEN RAISE EXCEPTION 'Workflow management requires permission'; END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.create_ticket_workflow(p_key text, p_name text, p_template text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM public.require_workflow_manager();
  IF p_template IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.ticket_workflows WHERE key = p_template)
  THEN RAISE EXCEPTION 'Workflow template not found'; END IF;
  INSERT INTO public.ticket_workflows (key, name) VALUES (p_key, btrim(p_name));
  IF p_template IS NULL THEN
    INSERT INTO public.workflow_states (workflow_key, key, name_en, name_zh, kind, sort)
    VALUES (p_key, 'open', 'Open', '待处理', 'start', 10);
  ELSE
    INSERT INTO public.workflow_states (workflow_key, key, name_en, name_zh, color_bg, color_fg, kind, sort)
    SELECT p_key, key, name_en, name_zh, color_bg, color_fg, kind, sort
    FROM public.workflow_states WHERE workflow_key = p_template;
    INSERT INTO public.workflow_transitions (workflow_key, from_key, to_key)
    SELECT p_key, from_key, to_key FROM public.workflow_transitions WHERE workflow_key = p_template;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.save_ticket_workflow_order(p_workflow text, p_states text[])
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM public.require_workflow_manager();
  PERFORM 1 FROM public.ticket_workflows WHERE key = p_workflow FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Workflow not found'; END IF;
  IF coalesce(cardinality(p_states), 0) <> (SELECT count(*) FROM public.workflow_states WHERE workflow_key = p_workflow)
    OR cardinality(p_states) <> (SELECT count(DISTINCT state_key) FROM unnest(p_states) AS expected(state_key))
    OR EXISTS (SELECT 1 FROM unnest(p_states) AS expected(state_key) WHERE NOT EXISTS (
      SELECT 1 FROM public.workflow_states s WHERE s.workflow_key = p_workflow AND s.key = expected.state_key
    ))
  THEN RAISE EXCEPTION 'The workflow changed. Reload it before reordering.'; END IF;
  UPDATE public.workflow_states s SET sort = ordered.pos * 10
  FROM unnest(p_states) WITH ORDINALITY AS ordered(key, pos)
  WHERE s.workflow_key = p_workflow AND s.key = ordered.key;
END;
$$;

CREATE OR REPLACE FUNCTION public.save_ticket_workflow_edges(p_workflow text, p_edges jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM public.require_workflow_manager();
  PERFORM 1 FROM public.ticket_workflows WHERE key = p_workflow FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Workflow not found'; END IF;
  IF jsonb_typeof(p_edges) IS DISTINCT FROM 'array' OR EXISTS (
    SELECT 1 FROM jsonb_to_recordset(p_edges) AS e(from_key text, to_key text)
    WHERE e.from_key = e.to_key OR NOT EXISTS (
      SELECT 1 FROM public.workflow_states s WHERE s.workflow_key = p_workflow AND s.key = e.from_key
    ) OR NOT EXISTS (
      SELECT 1 FROM public.workflow_states s WHERE s.workflow_key = p_workflow AND s.key = e.to_key
    )
  ) THEN RAISE EXCEPTION 'Transitions must connect two different states in this workflow'; END IF;
  DELETE FROM public.workflow_transitions WHERE workflow_key = p_workflow;
  INSERT INTO public.workflow_transitions (workflow_key, from_key, to_key)
  SELECT DISTINCT p_workflow, e.from_key, e.to_key FROM jsonb_to_recordset(p_edges) AS e(from_key text, to_key text);
END;
$$;

CREATE OR REPLACE FUNCTION public.save_workflow_tracker(p_tracker jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  tracker_key text := p_tracker->>'key';
  workflow text := p_tracker->>'workflow_key';
  states jsonb := p_tracker->'state_keys';
BEGIN
  PERFORM public.require_workflow_manager();
  IF coalesce(tracker_key, '') !~ '^[a-z][a-z0-9_]*$' OR coalesce(btrim(p_tracker->>'name_en'), '') = ''
    OR NOT EXISTS (SELECT 1 FROM public.ticket_workflows WHERE key = workflow)
    OR jsonb_typeof(states) IS DISTINCT FROM 'array' OR NOT (states ? 'open')
    OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(states) AS selected(state_key)
      WHERE NOT EXISTS (SELECT 1 FROM public.workflow_states s WHERE s.workflow_key = workflow AND s.key = selected.state_key))
  THEN RAISE EXCEPTION 'Select a workflow and its states, including Open'; END IF;

  INSERT INTO public.app_settings AS settings (key, value)
  SELECT row.key, row.value FROM jsonb_populate_record(NULL::public.app_settings,
    jsonb_build_object('key', 'trackers', 'value', jsonb_build_array(p_tracker))) AS row
  ON CONFLICT (key) DO UPDATE SET value = (
    jsonb_populate_record(NULL::public.app_settings, jsonb_build_object('value', (
      SELECT coalesce(jsonb_agg(item), '[]'::jsonb) FROM jsonb_array_elements(settings.value::jsonb) AS item
      WHERE item->>'key' IS DISTINCT FROM tracker_key
    ) || EXCLUDED.value::jsonb))
  ).value;
END;
$$;

CREATE OR REPLACE FUNCTION public.tracker_state_is_enabled(p_tracker text, p_workflow text, p_state text)
RETURNS boolean LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT NOT EXISTS (
    SELECT 1 FROM public.app_settings s, jsonb_array_elements(CASE WHEN s.key = 'trackers' THEN s.value::jsonb ELSE '[]'::jsonb END) t
    WHERE s.key = 'trackers' AND t->>'key' = p_tracker AND t->>'workflow_key' = p_workflow
      AND jsonb_typeof(t->'state_keys') = 'array' AND NOT (t->'state_keys' ? p_state)
  );
$$;

CREATE OR REPLACE FUNCTION public.validate_ticket_workflow() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.ticket_workflows WHERE key = NEW.workflow_key)
  THEN RAISE EXCEPTION 'Unknown workflow: %', NEW.workflow_key; END IF;
  IF NEW.status IS NULL OR (
    NEW.status NOT IN ('open','assigned','in_progress','pending','hq_approval','pending_customer','resolved','closed')
    AND NOT EXISTS (SELECT 1 FROM public.workflow_states s WHERE s.workflow_key = NEW.workflow_key AND s.key = NEW.status)
  ) THEN RAISE EXCEPTION 'Unknown state for this workflow: %', NEW.status; END IF;
  IF TG_OP = 'INSERT' OR NEW.status IS DISTINCT FROM OLD.status THEN
    IF NOT public.tracker_state_is_enabled(NEW.tracker, NEW.workflow_key, NEW.status)
    THEN RAISE EXCEPTION 'State is disabled for this tracker: %', NEW.status; END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS validate_ticket_workflow ON public.tickets;
CREATE TRIGGER validate_ticket_workflow BEFORE INSERT OR UPDATE OF status, workflow_key ON public.tickets
FOR EACH ROW EXECUTE FUNCTION public.validate_ticket_workflow();

CREATE OR REPLACE FUNCTION public.guard_workflow_state_delete() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF OLD.key = 'open' OR EXISTS (
    SELECT 1 FROM public.tickets t WHERE t.workflow_key = OLD.workflow_key AND t.status = OLD.key
  ) OR EXISTS (
    SELECT 1 FROM public.app_settings s, jsonb_array_elements(CASE WHEN s.key = 'trackers' THEN s.value::jsonb ELSE '[]'::jsonb END) t
    WHERE s.key = 'trackers' AND t->>'workflow_key' = OLD.workflow_key AND t->'state_keys' ? OLD.key
  ) THEN RAISE EXCEPTION 'This state is required or still used by tickets or trackers'; END IF;
  DELETE FROM public.workflow_transitions
    WHERE workflow_key = OLD.workflow_key AND (from_key = OLD.key OR to_key = OLD.key);
  RETURN OLD;
END;
$$;
DROP TRIGGER IF EXISTS guard_workflow_state_delete ON public.workflow_states;
CREATE TRIGGER guard_workflow_state_delete BEFORE DELETE ON public.workflow_states
FOR EACH ROW EXECUTE FUNCTION public.guard_workflow_state_delete();

REVOKE ALL ON FUNCTION public.create_ticket_workflow(text, text, text),
  public.save_ticket_workflow_order(text, text[]), public.save_ticket_workflow_edges(text, jsonb),
  public.save_workflow_tracker(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.create_ticket_workflow(text, text, text),
  public.save_ticket_workflow_order(text, text[]), public.save_ticket_workflow_edges(text, jsonb),
  public.save_workflow_tracker(jsonb) TO authenticated;

CREATE OR REPLACE FUNCTION public.take_ticket_in_charge(p_ticket_id uuid)
RETURNS void LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  UPDATE public.tickets
  SET taken_in_charge_at = now(), status = CASE WHEN status IN ('open', 'assigned')
    AND public.tracker_state_is_enabled(tracker, workflow_key, 'in_progress') THEN 'in_progress' ELSE status END
  WHERE id = p_ticket_id AND status NOT IN ('closed', 'resolved')
    AND taken_in_charge_at IS NULL AND public.requester_is_active()
    AND (public.my_role() IN ('admin', 'dispatcher')
      OR (public.my_role() IN ('engineer', 'tech_manager') AND assigned_to = auth.uid()));
  IF NOT FOUND THEN RAISE EXCEPTION 'The ticket cannot be taken in charge. Reload it and verify the assignment.'; END IF;
  INSERT INTO public.ticket_events (ticket_id, actor_id, kind, detail)
  VALUES (p_ticket_id, auth.uid(), 'status', 'Taken in charge');
END;
$$;

CREATE OR REPLACE FUNCTION public.validate_ticket_tracker()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.tracker IS NULL THEN
    RETURN NEW;
  END IF;
  -- 内置 4 个永远放行（即使 app_settings 缺失也不锁死）。
  IF NEW.tracker = ANY (ARRAY['support', 'maintenance', 'spare', 'quality']) THEN
    RETURN NEW;
  END IF;
  -- 已注册的 Tracker 键放行（无论是否停用：停用后老单仍要保留其 tracker 值）。
  IF EXISTS (
    SELECT 1
    FROM public.app_settings s
    WHERE s.key = 'trackers'
      AND EXISTS (
        SELECT 1
        FROM jsonb_array_elements(CASE WHEN s.key = 'trackers' THEN s.value::jsonb ELSE '[]'::jsonb END) AS t
        WHERE t ->> 'key' = NEW.tracker
      )
  ) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'unknown tracker: %', NEW.tracker;
END;
$$;

NOTIFY pgrst, 'reload schema';

-- migration_v23.sql
-- Run after v22. Tracker-specific edges and custom field rules are stored in the tracker registry.
CREATE OR REPLACE FUNCTION public.workflow_tracker_config(p_tracker text, p_workflow text)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT t FROM public.app_settings s,
    jsonb_array_elements(CASE WHEN s.key = 'trackers' THEN s.value::jsonb ELSE '[]'::jsonb END) t
  WHERE s.key = 'trackers' AND t->>'key' = p_tracker AND t->>'workflow_key' = p_workflow
  LIMIT 1
$$;

CREATE OR REPLACE FUNCTION public.tracker_transition_is_enabled(
  p_tracker text, p_workflow text, p_from text, p_to text
) RETURNS boolean LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT coalesce(jsonb_typeof(t->'transition_edges') <> 'array' OR
    t->'transition_edges' @> jsonb_build_array(jsonb_build_object('from_key', p_from, 'to_key', p_to)), true)
  FROM (SELECT public.workflow_tracker_config(p_tracker, p_workflow) AS t) config
$$;

CREATE OR REPLACE FUNCTION public.tracker_missing_required_field(p_rules jsonb, p_values jsonb)
RETURNS text LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT r.key FROM jsonb_each_text(
    CASE WHEN jsonb_typeof(p_rules) = 'object' THEN p_rules ELSE '{}'::jsonb END
  ) AS r
  JOIN public.custom_fields f ON f.key = r.key AND f.is_active
  WHERE r.value = 'required' AND (
    p_values->r.key IS NULL OR p_values->r.key IN ('null'::jsonb, '[]'::jsonb)
    OR btrim(p_values->>r.key) = ''
  )
  ORDER BY f.sort, r.key LIMIT 1
$$;

CREATE OR REPLACE FUNCTION public.validate_tracker_field_workflow() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  config jsonb := public.workflow_tracker_config(NEW.tracker, NEW.workflow_key);
  rules jsonb := config->'field_rules'->NEW.status;
  missing text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.status IS DISTINCT FROM OLD.status AND NEW.tracker IS NOT DISTINCT FROM OLD.tracker
      AND NEW.workflow_key IS NOT DISTINCT FROM OLD.workflow_key
      AND NOT public.tracker_transition_is_enabled(NEW.tracker, NEW.workflow_key, OLD.status, NEW.status)
    THEN RAISE EXCEPTION 'This status transition is disabled for this tracker'; END IF;

    IF NEW.status IS NOT DISTINCT FROM OLD.status AND NEW.custom_values IS NOT DISTINCT FROM OLD.custom_values
    THEN RETURN NEW; END IF;
  END IF;

  -- Automated intake can arrive before Help Desk knows its destination or field values.
  IF TG_OP = 'INSERT' AND NEW.intake_channel IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.sites WHERE id = NEW.site_id AND is_inbox
  ) THEN RETURN NEW; END IF;

  IF EXISTS (
    SELECT 1 FROM jsonb_each_text(CASE WHEN jsonb_typeof(rules) = 'object' THEN rules ELSE '{}'::jsonb END) AS r
    JOIN public.custom_fields f ON f.key = r.key AND f.is_active
    WHERE r.value IN ('readonly','hidden') AND NEW.custom_values->r.key IS DISTINCT FROM
      CASE WHEN TG_OP = 'UPDATE' THEN OLD.custom_values->r.key ELSE NULL END
  ) THEN RAISE EXCEPTION 'A read-only or hidden custom field cannot be changed in this state'; END IF;

  missing := public.tracker_missing_required_field(rules, NEW.custom_values);
  IF missing IS NOT NULL THEN RAISE EXCEPTION 'Required custom field: %', missing; END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS validate_tracker_field_workflow ON public.tickets;
CREATE TRIGGER validate_tracker_field_workflow BEFORE INSERT OR UPDATE OF status, custom_values ON public.tickets
FOR EACH ROW EXECUTE FUNCTION public.validate_tracker_field_workflow();

CREATE OR REPLACE FUNCTION public.take_ticket_in_charge(p_ticket_id uuid)
RETURNS void LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  UPDATE public.tickets
  SET taken_in_charge_at = now(), status = CASE WHEN status IN ('open', 'assigned')
    AND public.tracker_state_is_enabled(tracker, workflow_key, 'in_progress')
    AND public.tracker_transition_is_enabled(tracker, workflow_key, status, 'in_progress')
    AND public.tracker_missing_required_field(
      public.workflow_tracker_config(tracker, workflow_key)->'field_rules'->'in_progress', custom_values
    ) IS NULL THEN 'in_progress' ELSE status END
  WHERE id = p_ticket_id AND status NOT IN ('closed', 'resolved')
    AND taken_in_charge_at IS NULL AND public.requester_is_active()
    AND (public.my_role() IN ('admin', 'dispatcher')
      OR (public.my_role() IN ('engineer', 'tech_manager') AND assigned_to = auth.uid()));
  IF NOT FOUND THEN RAISE EXCEPTION 'The ticket cannot be taken in charge. Reload it and verify the assignment.'; END IF;
  INSERT INTO public.ticket_events (ticket_id, actor_id, kind, detail)
  VALUES (p_ticket_id, auth.uid(), 'status', 'Taken in charge');
END;
$$;

CREATE OR REPLACE FUNCTION public.validate_ticket_tracker()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.tracker IS NULL THEN
    RETURN NEW;
  END IF;
  -- 内置 4 个永远放行（即使 app_settings 缺失也不锁死）。
  IF NEW.tracker = ANY (ARRAY['support', 'maintenance', 'spare', 'quality']) THEN
    RETURN NEW;
  END IF;
  -- 已注册的 Tracker 键放行（无论是否停用：停用后老单仍要保留其 tracker 值）。
  IF EXISTS (
    SELECT 1
    FROM public.app_settings s
    WHERE s.key = 'trackers'
      AND EXISTS (
        SELECT 1
        FROM jsonb_array_elements(CASE WHEN s.key = 'trackers' THEN s.value::jsonb ELSE '[]'::jsonb END) AS t
        WHERE t ->> 'key' = NEW.tracker
      )
  ) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'unknown tracker: %', NEW.tracker;
END;
$$;

NOTIFY pgrst, 'reload schema';

-- migration_v24.sql
-- Massimo VERSION: team coverage and ticket correspondence.

ALTER TABLE public.groups ADD COLUMN IF NOT EXISTS zone_id uuid
  REFERENCES public.project_zones(id) ON DELETE SET NULL;

ALTER TABLE public.ltsa_contracts
  ADD COLUMN IF NOT EXISTS contract_reference text,
  ADD COLUMN IF NOT EXISTS contract_counterparty text;

CREATE TABLE IF NOT EXISTS public.ltsa_profile_assignments (
  site_id uuid NOT NULL REFERENCES public.sites(id) ON DELETE CASCADE,
  profile_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  PRIMARY KEY (site_id, profile_id)
);
ALTER TABLE public.ltsa_profile_assignments ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ltsa_profile_assignments_read ON public.ltsa_profile_assignments;
CREATE POLICY ltsa_profile_assignments_read ON public.ltsa_profile_assignments FOR SELECT TO authenticated
  USING (public.requester_is_active() AND (profile_id = auth.uid() OR public.my_role() IN ('admin','dispatcher')));
GRANT SELECT ON public.ltsa_profile_assignments TO authenticated;

CREATE OR REPLACE FUNCTION public.save_operations_user_assignments(p_profile uuid, p_groups uuid[], p_ltsa_sites uuid[])
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT coalesce(public.requester_is_active() AND public.my_role() = 'admin', false)
  THEN RAISE EXCEPTION 'User administration requires permission'; END IF;
  PERFORM 1 FROM public.profiles WHERE id = p_profile FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'User not found'; END IF;
  IF EXISTS (
    SELECT 1 FROM unnest(p_ltsa_sites) AS selected(id)
    WHERE NOT EXISTS (SELECT 1 FROM public.ltsa_contracts c WHERE c.site_id = selected.id)
  ) THEN RAISE EXCEPTION 'LTSA contract not found'; END IF;

  DELETE FROM public.group_members WHERE member_type = 'profile' AND member_id = p_profile
    AND NOT (group_id = ANY(coalesce(p_groups, '{}'::uuid[])));
  INSERT INTO public.group_members (group_id, member_type, member_id)
    SELECT DISTINCT id, 'profile', p_profile FROM unnest(p_groups) AS selected(id)
    ON CONFLICT DO NOTHING;
  DELETE FROM public.ltsa_profile_assignments WHERE profile_id = p_profile
    AND NOT (site_id = ANY(coalesce(p_ltsa_sites, '{}'::uuid[])));
  INSERT INTO public.ltsa_profile_assignments (site_id, profile_id)
    SELECT DISTINCT id, p_profile FROM unnest(p_ltsa_sites) AS selected(id)
    ON CONFLICT DO NOTHING;
END;
$$;
REVOKE ALL ON FUNCTION public.save_operations_user_assignments(uuid, uuid[], uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.save_operations_user_assignments(uuid, uuid[], uuid[]) TO authenticated;

-- Account administrators and account owners manage notification preferences.
DROP POLICY IF EXISTS np_read ON public.notification_preferences;
DROP POLICY IF EXISTS np_write ON public.notification_preferences;
CREATE POLICY np_read ON public.notification_preferences FOR SELECT TO authenticated
  USING (public.requester_is_active() AND (auth.uid() = user_id OR public.my_role() = 'admin'));
CREATE POLICY np_write ON public.notification_preferences FOR ALL TO authenticated
  USING (public.requester_is_active() AND (auth.uid() = user_id OR public.my_role() = 'admin'))
  WITH CHECK (public.requester_is_active() AND (auth.uid() = user_id OR public.my_role() = 'admin'));

CREATE TABLE IF NOT EXISTS public.ticket_mail_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id uuid NOT NULL REFERENCES public.tickets(id) ON DELETE CASCADE,
  author_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  direction text NOT NULL CHECK (direction IN ('inbound','outbound')),
  status text NOT NULL CHECK (status IN ('draft','sending','sent','failed','received')),
  sender_email text,
  sender_name text,
  recipients_to text[] NOT NULL DEFAULT '{}',
  recipients_cc text[] NOT NULL DEFAULT '{}',
  subject text NOT NULL CHECK (length(subject) BETWEEN 1 AND 240 AND subject !~ '[[:cntrl:]]'),
  body text NOT NULL CHECK (length(body) BETWEEN 1 AND 50000),
  reply_to_message_id uuid REFERENCES public.ticket_mail_messages(id) ON DELETE SET NULL,
  rfc_message_id text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz
);
CREATE INDEX IF NOT EXISTS ticket_mail_messages_ticket_time ON public.ticket_mail_messages(ticket_id,created_at);
CREATE TABLE IF NOT EXISTS public.ticket_mail_bcc (
  message_id uuid PRIMARY KEY REFERENCES public.ticket_mail_messages(id) ON DELETE CASCADE,
  recipients text[] NOT NULL
);
ALTER TABLE public.ticket_mail_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ticket_mail_bcc ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.can_use_ticket_mail(p_ticket uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT coalesce(public.requester_is_active() AND public.my_role() IN ('admin','dispatcher','pm','engineer','tech_manager')
    AND public.ticket_visible(p_ticket), false)
$$;

DROP POLICY IF EXISTS ticket_mail_read ON public.ticket_mail_messages;
CREATE POLICY ticket_mail_read ON public.ticket_mail_messages FOR SELECT TO authenticated
  USING (public.can_use_ticket_mail(ticket_id) AND (status <> 'draft' OR author_id = auth.uid()));
DROP POLICY IF EXISTS ticket_mail_bcc_read ON public.ticket_mail_bcc;
CREATE POLICY ticket_mail_bcc_read ON public.ticket_mail_bcc FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.ticket_mail_messages m WHERE m.id = message_id AND m.author_id = auth.uid()));
GRANT SELECT ON public.ticket_mail_messages, public.ticket_mail_bcc TO authenticated;
GRANT SELECT, UPDATE ON public.ticket_mail_messages TO service_role;

CREATE OR REPLACE FUNCTION public.save_ticket_mail_draft(
  p_ticket uuid, p_draft uuid, p_to text[], p_cc text[], p_bcc text[], p_subject text, p_body text, p_reply uuid
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE saved uuid;
BEGIN
  IF NOT public.can_use_ticket_mail(p_ticket) THEN RAISE EXCEPTION 'Ticket email requires permission'; END IF;
  IF cardinality(coalesce(p_to,'{}')) = 0 OR
    cardinality(coalesce(p_to,'{}') || coalesce(p_cc,'{}') || coalesce(p_bcc,'{}')) > 50 OR EXISTS (
      SELECT 1 FROM unnest(coalesce(p_to,'{}') || coalesce(p_cc,'{}') || coalesce(p_bcc,'{}')) AS addresses(email)
      WHERE email IS NULL OR length(email) > 254 OR email !~ '^[A-Za-z0-9.!#$%&''*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$'
    )
  THEN RAISE EXCEPTION 'Enter at least one valid To address and no more than 50 recipients'; END IF;
  IF p_reply IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.ticket_mail_messages WHERE id = p_reply AND ticket_id = p_ticket AND status IN ('received','sent')
  ) THEN RAISE EXCEPTION 'Reply message not found'; END IF;
  IF p_draft IS NULL THEN
    INSERT INTO public.ticket_mail_messages(ticket_id,author_id,direction,status,recipients_to,recipients_cc,subject,body,reply_to_message_id)
    VALUES(p_ticket,auth.uid(),'outbound','draft',p_to,coalesce(p_cc,'{}'),p_subject,p_body,p_reply)
    RETURNING id INTO saved;
  ELSE
    UPDATE public.ticket_mail_messages SET recipients_to = p_to, recipients_cc = coalesce(p_cc,'{}'),
      subject = p_subject, body = p_body, reply_to_message_id = p_reply
    WHERE id = p_draft AND ticket_id = p_ticket AND author_id = auth.uid() AND status = 'draft'
    RETURNING id INTO saved;
    IF saved IS NULL THEN RAISE EXCEPTION 'Draft is no longer editable'; END IF;
  END IF;
  INSERT INTO public.ticket_mail_bcc(message_id,recipients) VALUES(saved,coalesce(p_bcc,'{}'))
    ON CONFLICT(message_id) DO UPDATE SET recipients = EXCLUDED.recipients;
  RETURN saved;
END;
$$;

CREATE OR REPLACE FUNCTION public.claim_ticket_mail(p_message uuid)
RETURNS public.ticket_mail_messages LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE claimed public.ticket_mail_messages;
BEGIN
  UPDATE public.ticket_mail_messages
  SET status = 'sending'
  WHERE id = p_message AND author_id = auth.uid() AND status = 'draft' AND public.can_use_ticket_mail(ticket_id)
  RETURNING * INTO claimed;
  IF claimed.id IS NULL THEN RAISE EXCEPTION 'Draft is unavailable or has already been submitted'; END IF;
  RETURN claimed;
END;
$$;

CREATE OR REPLACE FUNCTION public.record_ticket_mail_received(
  p_ticket uuid, p_sender text, p_sender_name text, p_subject text, p_body text
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE saved uuid;
BEGIN
  IF NOT public.can_use_ticket_mail(p_ticket) THEN RAISE EXCEPTION 'Ticket email requires permission'; END IF;
  IF coalesce(p_sender,'') !~ '^[^[:space:]<>@]+@[^[:space:]<>@]+\.[^[:space:]<>@]+$'
  THEN RAISE EXCEPTION 'Enter a valid sender address'; END IF;
  INSERT INTO public.ticket_mail_messages(ticket_id,author_id,direction,status,sender_email,sender_name,subject,body)
  VALUES(p_ticket,auth.uid(),'inbound','received',p_sender,p_sender_name,p_subject,p_body) RETURNING id INTO saved;
  RETURN saved;
END;
$$;

REVOKE ALL ON FUNCTION public.save_ticket_mail_draft(uuid,uuid,text[],text[],text[],text,text,uuid),
  public.claim_ticket_mail(uuid), public.record_ticket_mail_received(uuid,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.save_ticket_mail_draft(uuid,uuid,text[],text[],text[],text,text,uuid),
  public.claim_ticket_mail(uuid), public.record_ticket_mail_received(uuid,text,text,text,text) TO authenticated;

NOTIFY pgrst, 'reload schema';

-- migration_v25.sql
-- Preserve independent email conversations when triaging INBOX tickets.

ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS mail_merged_into uuid
  REFERENCES public.tickets(id) ON DELETE RESTRICT;

CREATE TABLE IF NOT EXISTS public.ticket_mail_threads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id uuid NOT NULL REFERENCES public.tickets(id) ON DELETE CASCADE,
  origin_ticket_id uuid REFERENCES public.tickets(id) ON DELETE SET NULL,
  is_primary boolean NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX IF NOT EXISTS ticket_mail_primary_thread
  ON public.ticket_mail_threads(ticket_id) WHERE is_primary;
CREATE INDEX IF NOT EXISTS ticket_mail_threads_ticket ON public.ticket_mail_threads(ticket_id);
ALTER TABLE public.ticket_mail_threads ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ticket_mail_messages ADD COLUMN IF NOT EXISTS thread_id uuid
  REFERENCES public.ticket_mail_threads(id) DEFERRABLE INITIALLY DEFERRED;

INSERT INTO public.ticket_mail_threads(ticket_id, origin_ticket_id)
  SELECT DISTINCT ticket_id, ticket_id FROM public.ticket_mail_messages WHERE thread_id IS NULL
  ON CONFLICT (ticket_id) WHERE is_primary DO NOTHING;
UPDATE public.ticket_mail_messages m SET thread_id = t.id
  FROM public.ticket_mail_threads t WHERE t.ticket_id = m.ticket_id AND t.is_primary AND m.thread_id IS NULL;
ALTER TABLE public.ticket_mail_messages ALTER COLUMN thread_id SET NOT NULL;
CREATE INDEX IF NOT EXISTS ticket_mail_messages_thread ON public.ticket_mail_messages(thread_id);

DROP POLICY IF EXISTS ticket_mail_threads_read ON public.ticket_mail_threads;
CREATE POLICY ticket_mail_threads_read ON public.ticket_mail_threads FOR SELECT TO authenticated
  USING (public.can_use_ticket_mail(ticket_id) AND (is_primary OR EXISTS (
    SELECT 1 FROM public.ticket_mail_messages m WHERE m.thread_id = ticket_mail_threads.id
  )));
GRANT SELECT ON public.ticket_mail_threads TO authenticated;

CREATE OR REPLACE FUNCTION public.assign_ticket_mail_thread()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE merged uuid;
BEGIN
  SELECT mail_merged_into INTO STRICT merged FROM public.tickets WHERE id = NEW.ticket_id FOR UPDATE;
  IF merged IS NOT NULL THEN RAISE EXCEPTION 'This email intake was already linked to another ticket'; END IF;
  IF NEW.reply_to_message_id IS NOT NULL THEN
    SELECT thread_id INTO STRICT NEW.thread_id FROM public.ticket_mail_messages
      WHERE id = NEW.reply_to_message_id AND ticket_id = NEW.ticket_id;
  ELSIF NEW.thread_id IS NULL THEN
    INSERT INTO public.ticket_mail_threads(ticket_id, origin_ticket_id)
      VALUES (NEW.ticket_id, NEW.ticket_id) ON CONFLICT (ticket_id) WHERE is_primary DO NOTHING;
    SELECT id INTO STRICT NEW.thread_id FROM public.ticket_mail_threads WHERE ticket_id = NEW.ticket_id AND is_primary;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS assign_ticket_mail_thread ON public.ticket_mail_messages;
CREATE TRIGGER assign_ticket_mail_thread BEFORE INSERT ON public.ticket_mail_messages
  FOR EACH ROW EXECUTE FUNCTION public.assign_ticket_mail_thread();

CREATE OR REPLACE FUNCTION public.keep_ticket_mail_reply_thread()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.reply_to_message_id IS NOT NULL AND NEW.reply_to_message_id IS DISTINCT FROM OLD.reply_to_message_id
    AND NOT EXISTS (
      SELECT 1 FROM public.ticket_mail_messages
        WHERE id = NEW.reply_to_message_id AND thread_id = OLD.thread_id AND ticket_id = OLD.ticket_id
    )
  THEN RAISE EXCEPTION 'A reply must stay in the original email conversation'; END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS keep_ticket_mail_reply_thread ON public.ticket_mail_messages;
CREATE TRIGGER keep_ticket_mail_reply_thread BEFORE UPDATE OF reply_to_message_id ON public.ticket_mail_messages
  FOR EACH ROW EXECUTE FUNCTION public.keep_ticket_mail_reply_thread();

CREATE OR REPLACE FUNCTION public.guard_mail_merge_marker()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF current_user IN ('anon', 'authenticated') THEN
    IF (TG_OP = 'INSERT' AND NEW.mail_merged_into IS NOT NULL)
      OR (TG_OP = 'UPDATE' AND NEW.mail_merged_into IS DISTINCT FROM OLD.mail_merged_into)
    THEN RAISE EXCEPTION 'Use the email triage action'; END IF;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.mail_merged_into IS NOT NULL
    AND (NEW.site_id IS DISTINCT FROM OLD.site_id OR NEW.status IS DISTINCT FROM OLD.status)
  THEN RAISE EXCEPTION 'This intake is archived under another ticket'; END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS guard_mail_merge_marker ON public.tickets;
CREATE TRIGGER guard_mail_merge_marker BEFORE INSERT OR UPDATE ON public.tickets
  FOR EACH ROW EXECUTE FUNCTION public.guard_mail_merge_marker();

CREATE OR REPLACE FUNCTION public.claim_ticket_mail(p_message uuid)
RETURNS public.ticket_mail_messages LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE claimed public.ticket_mail_messages;
BEGIN
  PERFORM 1 FROM public.tickets t JOIN public.ticket_mail_messages m ON m.ticket_id = t.id
    WHERE m.id = p_message AND m.author_id = auth.uid() AND m.status = 'draft' FOR UPDATE OF t;
  IF NOT FOUND THEN RAISE EXCEPTION 'Draft is unavailable or has already been submitted'; END IF;
  UPDATE public.ticket_mail_messages SET status = 'sending'
  WHERE id = p_message AND author_id = auth.uid() AND status = 'draft' AND public.can_use_ticket_mail(ticket_id)
  RETURNING * INTO claimed;
  IF claimed.id IS NULL THEN RAISE EXCEPTION 'Draft is unavailable or has already been submitted'; END IF;
  RETURN claimed;
END;
$$;

CREATE OR REPLACE FUNCTION public.triage_inbox_email(p_ticket_id uuid, p_target_id uuid, p_action text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  intake public.tickets%ROWTYPE;
  target public.tickets%ROWTYPE;
BEGIN
  IF NOT coalesce(public.requester_is_active() AND public.my_role() IN ('admin','dispatcher'), false)
    OR NOT public.can_use_ticket_mail(p_ticket_id) OR NOT public.can_use_ticket_mail(p_target_id)
  THEN RAISE EXCEPTION 'Email triage requires Help Desk access to both tickets'; END IF;
  IF p_ticket_id = p_target_id OR p_action IS NULL OR p_action NOT IN ('merge','subticket')
  THEN RAISE EXCEPTION 'Choose an existing destination ticket'; END IF;

  PERFORM id FROM public.tickets WHERE id IN (p_ticket_id, p_target_id) ORDER BY id FOR UPDATE;
  SELECT * INTO STRICT intake FROM public.tickets WHERE id = p_ticket_id;
  SELECT * INTO STRICT target FROM public.tickets WHERE id = p_target_id;
  IF intake.status <> 'open' OR intake.intake_channel IS DISTINCT FROM 'email' OR intake.mail_merged_into IS NOT NULL
    OR NOT EXISTS (SELECT 1 FROM public.sites WHERE id = intake.site_id AND is_inbox)
  THEN RAISE EXCEPTION 'This email is no longer waiting in INBOX'; END IF;
  IF target.status IN ('closed','resolved') OR target.mail_merged_into IS NOT NULL
    OR NOT EXISTS (SELECT 1 FROM public.sites WHERE id = target.site_id AND NOT is_inbox)
  THEN RAISE EXCEPTION 'Choose an open ticket outside INBOX'; END IF;

  IF p_action = 'subticket' THEN
    PERFORM public.route_new_ticket(intake.id, intake.site_id, target.site_id, target.workflow_key);
    UPDATE public.tickets SET parent_ticket_id = target.id WHERE id = intake.id;
    INSERT INTO public.ticket_events(ticket_id, actor_id, kind, detail)
      VALUES (target.id, auth.uid(), 'status', 'Linked email intake as sub-ticket ' || intake.ticket_no);
    RETURN intake.id;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.ticket_mail_messages WHERE ticket_id = intake.id AND direction = 'inbound')
  THEN RAISE EXCEPTION 'Record the incoming email on this ticket before linking it'; END IF;
  IF EXISTS (SELECT 1 FROM public.ticket_mail_messages WHERE ticket_id = intake.id AND status = 'sending')
  THEN RAISE EXCEPTION 'Wait for pending sends before linking this conversation'; END IF;

  INSERT INTO public.ticket_mail_threads(ticket_id, origin_ticket_id) VALUES (target.id, target.id)
    ON CONFLICT (ticket_id) WHERE is_primary DO NOTHING;
  UPDATE public.ticket_mail_threads SET ticket_id = target.id, is_primary = false WHERE ticket_id = intake.id;
  UPDATE public.ticket_mail_messages SET ticket_id = target.id WHERE ticket_id = intake.id;
  UPDATE public.tickets SET mail_merged_into = target.id WHERE id = intake.id;
  INSERT INTO public.ticket_events(ticket_id, actor_id, kind, detail)
    VALUES (target.id, auth.uid(), 'status', 'Linked email conversation from INBOX ticket ' || intake.ticket_no);
  RETURN target.id;
END;
$$;

-- An authenticated mailbox connector supplies verified sender and RFC headers.
-- Exact message IDs make retries idempotent and keep subject matches out of routing.
CREATE OR REPLACE FUNCTION public.ingest_ticket_email(
  p_actor uuid, p_message_id text, p_references text[], p_sender text, p_sender_name text,
  p_to text[], p_cc text[], p_subject text, p_body text
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  destination uuid;
  parent_message uuid;
  subject_text text := left(coalesce(nullif(btrim(regexp_replace(p_subject, '[[:cntrl:]]+', ' ', 'g')), ''),
    '(No subject)'), 240);
  message_text text := coalesce(nullif(p_body, ''), '(No message text)');
BEGIN
  IF p_message_id IS NULL OR p_message_id !~ '^<[^<>[:space:][:cntrl:]]+>$' OR length(p_message_id) > 500
    OR p_sender IS NULL OR p_sender !~ '^[^<>[:space:][:cntrl:]@]+@[^<>[:space:][:cntrl:]@]+\.[^<>[:space:][:cntrl:]@]+$'
  THEN RAISE EXCEPTION 'Invalid email message ID or sender'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_message_id, 0));
  SELECT ticket_id INTO destination FROM public.ticket_mail_messages WHERE rfc_message_id = p_message_id;
  IF FOUND THEN RETURN destination; END IF;

  -- The caller supplies In-Reply-To first, then References from newest to oldest.
  SELECT m.id, m.ticket_id INTO parent_message, destination
    FROM unnest(p_references) WITH ORDINALITY AS ref(message_id, position)
    JOIN public.ticket_mail_messages m ON m.rfc_message_id = ref.message_id
    WHERE m.status IN ('received','sent') ORDER BY ref.position LIMIT 1;
  IF destination IS NOT NULL THEN
    PERFORM 1 FROM public.tickets WHERE id = destination FOR UPDATE;
    -- The thread may have moved while locking its previous ticket.
    SELECT ticket_id INTO destination FROM public.ticket_mail_messages WHERE id = parent_message;
  ELSE
    INSERT INTO public.tickets(title, description, source, priority, created_by, intake_channel, tracker, workflow_key)
      VALUES (subject_text, message_text, 'internal_discovery', 'medium', p_actor, 'email', 'support', 'utility')
      RETURNING id INTO destination;
  END IF;
  INSERT INTO public.ticket_mail_messages(ticket_id, author_id, direction, status, sender_email, sender_name,
    recipients_to, recipients_cc, subject, body, rfc_message_id, reply_to_message_id)
  VALUES (destination, p_actor, 'inbound', 'received', p_sender, p_sender_name, coalesce(p_to,'{}'),
    coalesce(p_cc,'{}'), subject_text, message_text, p_message_id, parent_message);
  RETURN destination;
END;
$$;

REVOKE ALL ON FUNCTION public.triage_inbox_email(uuid,uuid,text),
  public.ingest_ticket_email(uuid,text,text[],text,text,text[],text[],text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.triage_inbox_email(uuid,uuid,text) TO authenticated;
REVOKE ALL ON FUNCTION public.ingest_ticket_email(uuid,text,text[],text,text,text[],text[],text,text)
  FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ingest_ticket_email(uuid,text,text[],text,text,text[],text[],text,text) TO service_role;
NOTIFY pgrst, 'reload schema';

-- migration_v26.sql
-- Communication activity, acknowledgements and internal response times.

ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS staff_function text CHECK (length(staff_function) <= 80);
ALTER TABLE public.ticket_mail_messages ADD COLUMN IF NOT EXISTS author_function text;

CREATE OR REPLACE FUNCTION public.capture_mail_author_function()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.direction = 'outbound' THEN
    SELECT coalesce(nullif(btrim(staff_function), ''), role::text) INTO NEW.author_function
      FROM public.profiles WHERE id = NEW.author_id;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS capture_mail_author_function ON public.ticket_mail_messages;
CREATE TRIGGER capture_mail_author_function BEFORE INSERT ON public.ticket_mail_messages
  FOR EACH ROW EXECUTE FUNCTION public.capture_mail_author_function();

CREATE TABLE IF NOT EXISTS public.ticket_chat_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id uuid NOT NULL REFERENCES public.tickets(id) ON DELETE CASCADE,
  author_id uuid NOT NULL REFERENCES public.profiles(id),
  recipient_id uuid NOT NULL REFERENCES public.profiles(id),
  author_function text NOT NULL,
  recipient_function text NOT NULL,
  body text NOT NULL CHECK (length(btrim(body)) BETWEEN 1 AND 10000),
  reply_to_message_id uuid REFERENCES public.ticket_chat_messages(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS ticket_chat_messages_ticket ON public.ticket_chat_messages(ticket_id, created_at);
CREATE INDEX IF NOT EXISTS ticket_chat_messages_recipient ON public.ticket_chat_messages(recipient_id, ticket_id);

-- Surface activity in the ticket list's standard last-updated sort.
CREATE OR REPLACE FUNCTION public.touch_ticket_communication()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  UPDATE public.tickets SET updated_at = clock_timestamp() WHERE id = NEW.ticket_id;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.touch_ticket_communication() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS touch_ticket_inbound_mail ON public.ticket_mail_messages;
CREATE TRIGGER touch_ticket_inbound_mail AFTER INSERT ON public.ticket_mail_messages FOR EACH ROW
  WHEN (NEW.direction = 'inbound' AND NEW.status = 'received') EXECUTE FUNCTION public.touch_ticket_communication();
DROP TRIGGER IF EXISTS touch_ticket_chat_message ON public.ticket_chat_messages;
CREATE TRIGGER touch_ticket_chat_message AFTER INSERT ON public.ticket_chat_messages FOR EACH ROW
  EXECUTE FUNCTION public.touch_ticket_communication();

CREATE TABLE IF NOT EXISTS public.ticket_mail_reads (
  profile_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  message_id uuid NOT NULL REFERENCES public.ticket_mail_messages(id) ON DELETE CASCADE,
  PRIMARY KEY (profile_id, message_id)
);
CREATE TABLE IF NOT EXISTS public.ticket_chat_reads (
  profile_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  message_id uuid NOT NULL REFERENCES public.ticket_chat_messages(id) ON DELETE CASCADE,
  PRIMARY KEY (profile_id, message_id)
);

ALTER TABLE public.ticket_chat_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ticket_mail_reads ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ticket_chat_reads ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ticket_chat_messages_read ON public.ticket_chat_messages;
CREATE POLICY ticket_chat_messages_read ON public.ticket_chat_messages FOR SELECT TO authenticated
  USING (public.can_use_ticket_mail(ticket_id));
DROP POLICY IF EXISTS ticket_mail_reads_self ON public.ticket_mail_reads;
CREATE POLICY ticket_mail_reads_self ON public.ticket_mail_reads FOR SELECT TO authenticated USING (profile_id = auth.uid());
DROP POLICY IF EXISTS ticket_chat_reads_self ON public.ticket_chat_reads;
CREATE POLICY ticket_chat_reads_self ON public.ticket_chat_reads FOR SELECT TO authenticated USING (profile_id = auth.uid());
GRANT SELECT ON public.ticket_chat_messages, public.ticket_mail_reads, public.ticket_chat_reads TO authenticated;

-- The candidate list mirrors existing staff assignment and project visibility.
CREATE OR REPLACE FUNCTION public.ticket_chat_colleagues(p_ticket uuid)
RETURNS TABLE(id uuid, display_name text, staff_function text) LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp AS $$
  SELECT p.id, coalesce(nullif(p.display_name, ''), p.email)::text,
    coalesce(nullif(btrim(p.staff_function), ''), p.role::text)
  FROM public.tickets t CROSS JOIN public.profiles p
  WHERE t.id = p_ticket AND t.mail_merged_into IS NULL AND public.can_use_ticket_mail(t.id)
    AND p.is_active AND p.id <> auth.uid() AND p.role IN ('admin','dispatcher','pm','engineer','tech_manager')
    AND (p.role IN ('admin','dispatcher') OR p.id IN (t.created_by, t.assigned_to)
      OR (p.role = 'pm' AND (coalesce(cardinality(p.project_scope), 0) = 0 OR t.site_id = ANY(p.project_scope))))
  ORDER BY 2, 1
$$;

CREATE OR REPLACE FUNCTION public.post_ticket_chat(
  p_ticket uuid, p_recipient uuid, p_body text, p_reply uuid
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  recipient_label text;
  author_label text;
  saved uuid;
BEGIN
  IF NOT public.can_use_ticket_mail(p_ticket) THEN RAISE EXCEPTION 'Ticket chat requires access'; END IF;
  SELECT staff_function INTO recipient_label FROM public.ticket_chat_colleagues(p_ticket) WHERE id = p_recipient;
  IF NOT FOUND THEN RAISE EXCEPTION 'Choose a colleague with access to this ticket'; END IF;
  IF p_reply IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.ticket_chat_messages WHERE id = p_reply AND ticket_id = p_ticket
      AND recipient_id = auth.uid() AND author_id = p_recipient
  ) THEN RAISE EXCEPTION 'You can only reply to an internal message addressed to you'; END IF;
  SELECT coalesce(nullif(btrim(staff_function), ''), role::text) INTO STRICT author_label
    FROM public.profiles WHERE id = auth.uid();
  INSERT INTO public.ticket_chat_messages(ticket_id, author_id, recipient_id, author_function, recipient_function, body, reply_to_message_id)
    VALUES(p_ticket, auth.uid(), p_recipient, author_label, recipient_label, btrim(p_body), p_reply)
    RETURNING id INTO saved;
  RETURN saved;
END;
$$;

CREATE OR REPLACE FUNCTION public.ack_ticket_communication(p_ticket uuid, p_email uuid[], p_chat uuid[])
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT public.can_use_ticket_mail(p_ticket) THEN RAISE EXCEPTION 'Ticket communication requires access'; END IF;
  INSERT INTO public.ticket_mail_reads(profile_id, message_id)
    SELECT auth.uid(), id FROM public.ticket_mail_messages
    WHERE ticket_id = p_ticket AND direction = 'inbound' AND status = 'received' AND id = ANY(p_email)
    ON CONFLICT DO NOTHING;
  INSERT INTO public.ticket_chat_reads(profile_id, message_id)
    SELECT auth.uid(), id FROM public.ticket_chat_messages
    WHERE ticket_id = p_ticket AND recipient_id = auth.uid() AND id = ANY(p_chat)
    ON CONFLICT DO NOTHING;
END;
$$;

CREATE OR REPLACE FUNCTION public.ticket_communication_updates(p_tickets uuid[])
RETURNS TABLE(ticket_id uuid, primary_email bigint, parallel_email bigint, internal_chat bigint)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public, pg_temp AS $$
  WITH updates AS (
    SELECT m.ticket_id, t.is_primary, false AS internal
    FROM public.ticket_mail_messages m JOIN public.ticket_mail_threads t ON t.id = m.thread_id
    WHERE m.ticket_id = ANY(p_tickets) AND m.direction = 'inbound' AND m.status = 'received'
      AND NOT EXISTS (SELECT 1 FROM public.ticket_mail_reads r WHERE r.profile_id = auth.uid() AND r.message_id = m.id)
    UNION ALL
    SELECT m.ticket_id, false, true FROM public.ticket_chat_messages m
    WHERE m.ticket_id = ANY(p_tickets) AND m.recipient_id = auth.uid()
      AND NOT EXISTS (SELECT 1 FROM public.ticket_chat_reads r WHERE r.profile_id = auth.uid() AND r.message_id = m.id)
  )
  SELECT u.ticket_id, count(*) FILTER (WHERE is_primary),
    count(*) FILTER (WHERE NOT internal AND NOT is_primary), count(*) FILTER (WHERE internal)
  FROM updates u GROUP BY u.ticket_id
$$;

CREATE OR REPLACE FUNCTION public.record_ticket_mail_followup(
  p_ticket uuid, p_sender text, p_sender_name text, p_subject text, p_body text, p_reply uuid
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  saved uuid;
BEGIN
  IF NOT public.can_use_ticket_mail(p_ticket) THEN RAISE EXCEPTION 'Ticket email requires access'; END IF;
  IF coalesce(p_sender, '') !~ '^[^<>[:space:][:cntrl:]@]+@[^<>[:space:][:cntrl:]@]+\.[^<>[:space:][:cntrl:]@]+$'
  THEN RAISE EXCEPTION 'Enter a valid sender address'; END IF;
  PERFORM 1 FROM public.tickets WHERE id = p_ticket AND mail_merged_into IS NULL FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (
    SELECT 1 FROM public.ticket_mail_messages WHERE id = p_reply AND ticket_id = p_ticket AND status IN ('received','sent')
  ) THEN RAISE EXCEPTION 'Choose an existing message from this conversation'; END IF;
  INSERT INTO public.ticket_mail_messages(ticket_id, author_id, direction, status, sender_email, sender_name, subject, body, reply_to_message_id)
    VALUES(p_ticket, auth.uid(), 'inbound', 'received', p_sender, p_sender_name, p_subject, p_body, p_reply)
    RETURNING id INTO saved;
  RETURN saved;
END;
$$;

REVOKE ALL ON FUNCTION public.record_ticket_mail_followup(uuid,text,text,text,text,uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_ticket_mail_followup(uuid,text,text,text,text,uuid) TO authenticated;

REVOKE ALL ON FUNCTION public.ticket_chat_colleagues(uuid),
  public.post_ticket_chat(uuid,uuid,text,uuid), public.ack_ticket_communication(uuid,uuid[],uuid[]),
  public.ticket_communication_updates(uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ticket_chat_colleagues(uuid), public.post_ticket_chat(uuid,uuid,text,uuid),
  public.ack_ticket_communication(uuid,uuid[],uuid[]), public.ticket_communication_updates(uuid[]) TO authenticated;

NOTIFY pgrst, 'reload schema';

-- migration_v27.sql
-- Account-specific interface language, with English for existing unset profiles.
DO $$
DECLARE
  language_constraint record;
BEGIN
  FOR language_constraint IN
    SELECT c.conname FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND c.conkey = ARRAY[a.attnum]
    WHERE c.conrelid = 'public.profiles'::regclass AND c.contype = 'c' AND a.attname = 'language'
  LOOP
    EXECUTE format('ALTER TABLE public.profiles DROP CONSTRAINT %I', language_constraint.conname);
  END LOOP;
END $$;

ALTER TABLE public.profiles ALTER COLUMN language SET DEFAULT 'en';
UPDATE public.profiles SET language = 'en'
  WHERE language IS NULL OR language NOT IN ('en', 'it', 'fr', 'de', 'es', 'pt', 'zh');
ALTER TABLE public.profiles ADD CONSTRAINT profiles_language_check
  CHECK (language IN ('en', 'it', 'fr', 'de', 'es', 'pt', 'zh'));

ALTER TABLE public.custom_fields ADD COLUMN IF NOT EXISTS translations jsonb NOT NULL DEFAULT '{}'::jsonb
  CHECK (jsonb_typeof(translations) = 'object');

NOTIFY pgrst, 'reload schema';

-- migration_v28.sql
-- Explicit email handling, group chat and communication timeline.

ALTER TABLE public.ticket_mail_reads ADD COLUMN IF NOT EXISTS acknowledged_at timestamptz;
ALTER TABLE public.ticket_mail_reads ALTER COLUMN acknowledged_at SET DEFAULT clock_timestamp();
ALTER TABLE public.ticket_chat_messages ADD COLUMN IF NOT EXISTS batch_id uuid;

CREATE OR REPLACE FUNCTION public.acknowledge_sent_ticket_reply()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  INSERT INTO public.ticket_mail_reads(profile_id, message_id)
    SELECT NEW.author_id, m.id FROM public.ticket_mail_messages m
    WHERE m.id = NEW.reply_to_message_id AND m.ticket_id = NEW.ticket_id AND m.direction = 'inbound'
    ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.acknowledge_sent_ticket_reply() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS acknowledge_sent_ticket_reply ON public.ticket_mail_messages;
CREATE TRIGGER acknowledge_sent_ticket_reply AFTER UPDATE OF status ON public.ticket_mail_messages
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status AND NEW.status = 'sent'
    AND NEW.direction = 'outbound' AND NEW.author_id IS NOT NULL AND NEW.reply_to_message_id IS NOT NULL)
  EXECUTE FUNCTION public.acknowledge_sent_ticket_reply();

CREATE OR REPLACE FUNCTION public.can_access_ticket_chat(p_ticket uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT coalesce(public.requester_is_active() AND public.my_role() IN ('admin','dispatcher','pm','engineer','tech_manager')
    AND EXISTS (SELECT 1 FROM public.tickets t WHERE t.id = p_ticket AND t.mail_merged_into IS NULL)
    AND (public.can_use_ticket_mail(p_ticket)
      OR EXISTS (SELECT 1 FROM public.ticket_watchers w WHERE w.ticket_id = p_ticket AND w.user_id = auth.uid())
      OR EXISTS (SELECT 1 FROM public.ticket_chat_messages m WHERE m.ticket_id = p_ticket AND m.recipient_id = auth.uid())), false)
$$;

DROP POLICY IF EXISTS ticket_chat_messages_read ON public.ticket_chat_messages;
CREATE POLICY ticket_chat_messages_read ON public.ticket_chat_messages FOR SELECT TO authenticated
  USING (public.can_access_ticket_chat(ticket_id));

CREATE OR REPLACE FUNCTION public.ticket_chat_context(p_ticket uuid)
RETURNS TABLE(ticket_no text, assigned_to uuid, assigned_group_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
 SELECT t.ticket_no::text, t.assigned_to, t.assigned_group_id FROM public.tickets t
 WHERE t.id = p_ticket AND public.can_access_ticket_chat(t.id)
$$;

CREATE OR REPLACE FUNCTION public.ticket_chat_participants(p_ticket uuid)
RETURNS TABLE(id uuid, display_name text, staff_function text, is_watcher boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
 SELECT p.id, coalesce(nullif(p.display_name, ''), p.email)::text,
    coalesce(nullif(btrim(p.staff_function), ''), p.role::text), w.user_id IS NOT NULL
 FROM public.profiles p
 LEFT JOIN public.ticket_watchers w ON w.user_id = p.id AND w.ticket_id = p_ticket
 WHERE public.can_access_ticket_chat(p_ticket)
   AND p.is_active AND p.id <> auth.uid() AND p.role IN ('admin','dispatcher','pm','engineer','tech_manager')
   AND (public.can_use_ticket_mail(p_ticket) OR w.user_id IS NOT NULL
     OR EXISTS (SELECT 1 FROM public.ticket_chat_messages m WHERE m.ticket_id = p_ticket AND p.id IN (m.author_id,m.recipient_id)))
 ORDER BY 2,1
$$;

CREATE OR REPLACE FUNCTION public.post_ticket_group_chat(
  p_ticket uuid, p_recipients uuid[], p_body text, p_reply uuid
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  batch uuid := gen_random_uuid();
  author_label text;
  requested integer;
  allowed integer;
  parent_author uuid;
  posted_at timestamptz := clock_timestamp();
  ticket_row public.tickets%ROWTYPE;
BEGIN
  IF NOT public.can_access_ticket_chat(p_ticket) THEN RAISE EXCEPTION 'Ticket chat requires access'; END IF;
  SELECT * INTO STRICT ticket_row FROM public.tickets WHERE id = p_ticket AND mail_merged_into IS NULL FOR UPDATE;
  SELECT count(DISTINCT id) INTO requested FROM unnest(p_recipients) AS selected(id);
  SELECT count(*) INTO allowed FROM public.ticket_chat_participants(p_ticket) p WHERE p.id = ANY(p_recipients);
  IF requested = 0 OR requested <> allowed THEN RAISE EXCEPTION 'Choose eligible chat participants'; END IF;
  IF p_reply IS NOT NULL THEN
    SELECT author_id INTO parent_author FROM public.ticket_chat_messages
      WHERE id = p_reply AND ticket_id = p_ticket AND recipient_id = auth.uid();
    IF parent_author IS NULL OR NOT parent_author = ANY(p_recipients) THEN
      RAISE EXCEPTION 'You can only reply to an internal message addressed to you';
    END IF;
  END IF;
  SELECT coalesce(nullif(btrim(staff_function), ''), role::text) INTO STRICT author_label
    FROM public.profiles WHERE id = auth.uid();
  INSERT INTO public.ticket_chat_messages(ticket_id, author_id, recipient_id, author_function, recipient_function,
    body, reply_to_message_id, created_at, batch_id)
  SELECT p_ticket, auth.uid(), p.id, author_label, p.staff_function, btrim(p_body),
    CASE WHEN p.id = parent_author THEN p_reply END, posted_at, batch
  FROM public.ticket_chat_participants(p_ticket) p WHERE p.id = ANY(p_recipients);
  PERFORM public.notify_users(ticket_row, 'comment_added', NULL, ARRAY(
    SELECT DISTINCT id FROM unnest(p_recipients) AS selected(id)), auth.uid());
  RETURN batch;
END;
$$;

CREATE OR REPLACE FUNCTION public.ack_ticket_communication(p_ticket uuid, p_email uuid[], p_chat uuid[])
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF cardinality(p_email) > 0 THEN
    IF NOT public.can_use_ticket_mail(p_ticket) THEN RAISE EXCEPTION 'Ticket communication requires access'; END IF;
    INSERT INTO public.ticket_mail_reads(profile_id, message_id)
      SELECT auth.uid(), id FROM public.ticket_mail_messages
      WHERE ticket_id = p_ticket AND direction = 'inbound' AND status = 'received' AND id = ANY(p_email)
      ON CONFLICT DO NOTHING;
  END IF;
  IF cardinality(p_chat) > 0 THEN
    IF NOT public.can_access_ticket_chat(p_ticket) THEN RAISE EXCEPTION 'Ticket chat requires access'; END IF;
    INSERT INTO public.ticket_chat_reads(profile_id, message_id)
      SELECT auth.uid(), id FROM public.ticket_chat_messages
      WHERE ticket_id = p_ticket AND recipient_id = auth.uid() AND id = ANY(p_chat)
      ON CONFLICT DO NOTHING;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.can_access_ticket_chat(uuid), public.ticket_chat_context(uuid),
  public.ticket_chat_participants(uuid), public.post_ticket_group_chat(uuid,uuid[],text,uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_access_ticket_chat(uuid), public.ticket_chat_context(uuid),
  public.ticket_chat_participants(uuid), public.post_ticket_group_chat(uuid,uuid[],text,uuid) TO authenticated;
NOTIFY pgrst, 'reload schema';

-- migration_v29.sql
CREATE TABLE IF NOT EXISTS public.ticket_tasks (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 ticket_id uuid NOT NULL REFERENCES public.tickets ON DELETE CASCADE,
 comment_id uuid REFERENCES public.ticket_comments ON DELETE SET NULL,
 assignee_id uuid NOT NULL REFERENCES public.profiles,
 created_by uuid NOT NULL REFERENCES public.profiles,
 description text NOT NULL CHECK (length(btrim(description)) BETWEEN 1 AND 10000),
 created_at timestamptz NOT NULL DEFAULT now(),
 completed_at timestamptz,
 completed_by uuid REFERENCES public.profiles
);
CREATE INDEX IF NOT EXISTS ticket_tasks_by_assignee ON public.ticket_tasks(assignee_id,completed_at);
CREATE INDEX IF NOT EXISTS ticket_tasks_by_ticket ON public.ticket_tasks(ticket_id);
ALTER TABLE public.ticket_tasks ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ticket_tasks_read ON public.ticket_tasks;
CREATE POLICY ticket_tasks_read ON public.ticket_tasks FOR SELECT TO authenticated
 USING (public.can_use_ticket_mail(ticket_id));
GRANT SELECT ON public.ticket_tasks TO authenticated;

CREATE OR REPLACE FUNCTION public.ticket_task_candidates(p_ticket uuid)
RETURNS TABLE(id uuid, display_name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
 SELECT p.id, coalesce(p.display_name,p.email)::text
 FROM public.tickets t JOIN public.profiles p ON
   (p.id IN(t.assigned_to,t.created_by) OR EXISTS (
     SELECT 1 FROM public.ticket_watchers w WHERE w.ticket_id=t.id AND w.user_id=p.id
   ) OR EXISTS (
     SELECT 1 FROM public.group_members g WHERE g.group_id=t.assigned_group_id AND g.member_type='profile' AND g.member_id=p.id
   ))
 WHERE t.id=p_ticket AND t.mail_merged_into IS NULL AND public.can_use_ticket_mail(t.id)
   AND p.is_active AND p.role IN ('admin','dispatcher','pm','engineer','tech_manager')
   AND (p.role IN ('admin','dispatcher') OR p.id IN(t.assigned_to,t.created_by)
     OR (p.role='pm' AND (coalesce(cardinality(p.project_scope),0)=0 OR t.site_id=ANY(p.project_scope))))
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
END;
$$;

CREATE OR REPLACE FUNCTION public.complete_ticket_task(p_task uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
 UPDATE public.ticket_tasks SET completed_at=coalesce(completed_at,clock_timestamp()),completed_by=auth.uid()
 WHERE id=p_task AND assignee_id=auth.uid() AND public.can_use_ticket_mail(ticket_id);
 IF NOT FOUND THEN RAISE EXCEPTION 'Only the assignee can complete this task'; END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.ticket_task_candidates(uuid),
 public.post_targeted_ticket_comment(uuid,text,boolean,uuid,boolean), public.complete_ticket_task(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ticket_task_candidates(uuid),
 public.post_targeted_ticket_comment(uuid,text,boolean,uuid,boolean), public.complete_ticket_task(uuid) TO authenticated;
NOTIFY pgrst,'reload schema';

-- migration_v30.sql
ALTER TABLE public.ticket_tasks ADD COLUMN IF NOT EXISTS depends_on_task_id uuid
 REFERENCES public.ticket_tasks(id) ON DELETE SET NULL;

CREATE OR REPLACE FUNCTION public.task_ticket_root(p_ticket uuid)
RETURNS uuid LANGUAGE sql STABLE SET search_path=public,pg_temp AS $$
 WITH RECURSIVE ancestors AS (
   SELECT id,parent_ticket_id,ARRAY[id] AS visited FROM public.tickets WHERE id=p_ticket
   UNION ALL
   SELECT t.id,t.parent_ticket_id,a.visited||t.id FROM ancestors a JOIN public.tickets t ON t.id=a.parent_ticket_id
   WHERE NOT t.id=ANY(a.visited)
 )
 SELECT id FROM ancestors WHERE parent_ticket_id IS NULL
$$;

CREATE OR REPLACE FUNCTION public.ticket_task_family(p_ticket uuid)
RETURNS TABLE(ticket_id uuid,parent_id uuid,ticket_no text,title text,depth integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 WITH RECURSIVE family AS (
   SELECT t.id,t.parent_ticket_id,t.ticket_no,t.title,0 AS level,ARRAY[t.id] AS visited
   FROM public.tickets t WHERE public.can_use_ticket_mail(p_ticket)
     AND t.id=public.task_ticket_root(p_ticket)
   UNION ALL
   SELECT t.id,t.parent_ticket_id,t.ticket_no,t.title,f.level+1,f.visited||t.id
   FROM family f JOIN public.tickets t ON t.parent_ticket_id=f.id WHERE NOT t.id=ANY(f.visited)
 )
 SELECT id,parent_ticket_id,ticket_no::text,title::text,level
 FROM family WHERE public.can_use_ticket_mail(id)
 ORDER BY level,ticket_no
$$;

CREATE OR REPLACE FUNCTION public.ticket_task_blocked(p_tasks uuid[])
RETURNS TABLE(task_id uuid,blocked boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT t.id, p.completed_at IS NULL
 FROM public.ticket_tasks t JOIN public.ticket_tasks p ON p.id=t.depends_on_task_id
 WHERE t.id=ANY(p_tasks) AND public.can_use_ticket_mail(t.ticket_id) AND t.completed_at IS NULL
$$;

CREATE OR REPLACE FUNCTION public.set_ticket_task_dependency(p_task uuid,p_prerequisite uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE
 current_task public.ticket_tasks%ROWTYPE;
 prior_task public.ticket_tasks%ROWTYPE;
 root_id uuid;
BEGIN
 SELECT * INTO STRICT current_task FROM public.ticket_tasks WHERE id=p_task;
 IF NOT public.can_use_ticket_mail(current_task.ticket_id)
   OR NOT coalesce(auth.uid() IN(current_task.assignee_id,current_task.created_by) OR public.my_role() IN('admin','dispatcher'),false)
 THEN RAISE EXCEPTION 'Task access required'; END IF;
 root_id := coalesce(public.task_ticket_root(current_task.ticket_id),current_task.ticket_id);
 PERFORM pg_advisory_xact_lock(hashtextextended('ticket-task:'||root_id::text,0));
 SELECT * INTO STRICT current_task FROM public.ticket_tasks WHERE id=p_task FOR UPDATE;
 IF current_task.completed_at IS NOT NULL THEN RAISE EXCEPTION 'Completed task cannot be changed'; END IF;
 IF p_prerequisite IS NOT NULL THEN
   SELECT * INTO STRICT prior_task FROM public.ticket_tasks WHERE id=p_prerequisite;
   IF NOT public.can_use_ticket_mail(prior_task.ticket_id)
     OR root_id IS DISTINCT FROM public.task_ticket_root(prior_task.ticket_id)
   THEN RAISE EXCEPTION 'Choose a task in the same ticket tree'; END IF;
   IF EXISTS (
     WITH RECURSIVE chain AS (
       SELECT id,depends_on_task_id FROM public.ticket_tasks WHERE id=p_prerequisite
       UNION
       SELECT t.id,t.depends_on_task_id FROM public.ticket_tasks t JOIN chain c ON t.id=c.depends_on_task_id
     ) SELECT 1 FROM chain WHERE id=p_task
   ) THEN RAISE EXCEPTION 'Task dependencies cannot form a cycle'; END IF;
 END IF;
 UPDATE public.ticket_tasks SET depends_on_task_id=p_prerequisite WHERE id=p_task;
END;
$$;

CREATE OR REPLACE FUNCTION public.complete_ticket_task(p_task uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE current_task public.ticket_tasks%ROWTYPE;
BEGIN
 SELECT * INTO current_task FROM public.ticket_tasks WHERE id=p_task AND assignee_id=auth.uid() FOR UPDATE;
 IF NOT FOUND OR NOT public.can_use_ticket_mail(current_task.ticket_id)
 THEN RAISE EXCEPTION 'Only the assignee can complete this task'; END IF;
 IF current_task.completed_at IS NOT NULL THEN RETURN; END IF;
 IF EXISTS (SELECT 1 FROM public.ticket_tasks WHERE id=current_task.depends_on_task_id AND completed_at IS NULL)
 THEN RAISE EXCEPTION 'Complete the prerequisite task first'; END IF;
 UPDATE public.ticket_tasks SET completed_at=clock_timestamp(),completed_by=auth.uid() WHERE id=p_task;
END;
$$;
REVOKE ALL ON FUNCTION public.task_ticket_root(uuid) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.ticket_task_family(uuid),public.ticket_task_blocked(uuid[]),
 public.set_ticket_task_dependency(uuid,uuid) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.ticket_task_family(uuid),public.ticket_task_blocked(uuid[]),
 public.set_ticket_task_dependency(uuid,uuid) TO authenticated;
NOTIFY pgrst,'reload schema';

-- migration_v31.sql
-- Band-based first response for newly saved projects. Keep legacy contracts and ticket deadlines intact.

CREATE OR REPLACE FUNCTION public.validate_plant_service() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  term jsonb;
  band jsonb;
  minute_of_day integer;
  start_min integer;
  end_min integer;
  seen boolean[] := array_fill(false, ARRAY[1440], ARRAY[0]);
BEGIN
  IF NEW.is_inbox OR NEW.support_type IS NULL THEN RETURN NEW; END IF;
  IF NEW.zone_id IS NULL OR NEW.parent_site_id IS NOT NULL OR jsonb_typeof(NEW.service_scope) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Choose a zone and configure the service scope';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_each(NEW.service_scope) AS family(name, settings),
      LATERAL jsonb_each(CASE WHEN jsonb_typeof(settings) = 'object' THEN settings ELSE '{}'::jsonb END) AS service(name, setting)
    WHERE setting = '"rte_only"'::jsonb AND (family.name <> 'pcs' OR service.name <> 'performance')
  ) THEN RAISE EXCEPTION 'Yes Only RTE is available only for PCS performance guarantee'; END IF;
  IF NEW.support_type = 'std_no_sla' THEN
    NEW.plant_sla := '{"availability":false,"availability_pct":0,"response_minutes":0,"reaction_minutes":0,"bands":[],"onsite":{"enabled":false,"value":0},"resolution":{"enabled":false,"value":0}}';
    RETURN NEW;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = NEW.plant_sla->>'timezone')
    OR (NEW.plant_sla->>'response_policy' IS DISTINCT FROM 'bands' AND (
      coalesce((NEW.plant_sla->>'response_minutes')::integer, 0) <= 0
      OR coalesce((NEW.plant_sla->>'reaction_minutes')::integer, 0) <= 0))
    OR NEW.plant_sla->>'availability' IS NULL
    OR (NEW.plant_sla->>'availability' = 'true' AND coalesce((NEW.plant_sla->>'availability_pct')::integer, 0) NOT BETWEEN 96 AND 99)
  THEN RAISE EXCEPTION 'Complete the plant SLA settings'; END IF;
  FOREACH term IN ARRAY ARRAY[NEW.plant_sla->'onsite', NEW.plant_sla->'resolution'] LOOP
    IF term->>'enabled' IS NULL OR (term->>'enabled' = 'true' AND (
      coalesce(term->>'unit', '') NOT IN ('hours', 'working_days', 'calendar_days')
      OR coalesce((term->>'value')::numeric, 0) <= 0
      OR (term->>'unit' <> 'hours' AND ((term->>'value')::numeric <> trunc((term->>'value')::numeric)
        OR (term->>'value')::numeric > 3650))
    )) THEN RAISE EXCEPTION 'Enter a positive deadline and use whole days for day-based terms'; END IF;
  END LOOP;
  IF jsonb_array_length(coalesce(NEW.plant_sla->'bands', '[]')) > 3 THEN
    RAISE EXCEPTION 'Configure up to three response time bands';
  END IF;
  IF NEW.plant_sla->>'response_policy' = 'bands' AND NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(coalesce(NEW.plant_sla->'bands', '[]')) AS bands(b)
    WHERE b->>'enabled' = 'true'
  ) THEN RAISE EXCEPTION 'Enable at least one response time band'; END IF;
  FOR band IN SELECT value FROM jsonb_array_elements(coalesce(NEW.plant_sla->'bands', '[]')) LOOP
    IF band->>'enabled' IS DISTINCT FROM 'true' THEN CONTINUE; END IF;
    IF coalesce(band->>'start', '') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
      OR coalesce(band->>'end', '') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
      OR (band->>'start' = band->>'end' AND NOT (
        coalesce(NEW.plant_sla->>'response_policy', '') = 'bands' AND band->>'start' = '00:00'
      ))
      OR coalesce((band->>'minutes')::integer, 0) <= 0
    THEN RAISE EXCEPTION 'Complete each enabled response time band'; END IF;
    start_min := extract(epoch FROM (band->>'start')::time) / 60;
    end_min := extract(epoch FROM (band->>'end')::time) / 60;
    FOR minute_of_day IN 0..1439 LOOP
      IF start_min = end_min OR (minute_of_day - start_min + 1440) % 1440 < (end_min - start_min + 1440) % 1440 THEN
        IF seen[minute_of_day] THEN RAISE EXCEPTION 'Response time bands must not overlap'; END IF;
        seen[minute_of_day] := true;
      END IF;
    END LOOP;
  END LOOP;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.apply_ticket_intake() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  plant public.sites%ROWTYPE;
  terms jsonb;
  band jsonb;
  local_time time;
  starts time;
  ends time;
  tz text;
  response_minutes integer;
BEGIN
  IF TG_OP = 'INSERT' AND NEW.intake_channel IS NOT NULL THEN
    SELECT id INTO STRICT NEW.site_id FROM public.sites WHERE is_inbox;
    NEW.status := 'open';
    NEW.assigned_to := NULL;
    NEW.assigned_group_id := NULL;
    NEW.taken_in_charge_at := NULL;
  END IF;
  IF TG_OP = 'INSERT' AND NEW.intake_channel IS NULL
      AND EXISTS (SELECT 1 FROM public.sites WHERE id = NEW.site_id AND is_inbox) THEN
    RAISE EXCEPTION 'INBOX requires an intake channel';
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.taken_in_charge_at := NULL;
    NEW.first_notified_at := coalesce(NEW.first_notified_at, NEW.created_at, now());
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF EXISTS (SELECT 1 FROM public.sites WHERE id = OLD.site_id AND is_inbox) THEN
      IF NEW.site_id IS DISTINCT FROM OLD.site_id THEN
        IF NOT coalesce(public.requester_is_active() AND public.my_role() IN ('admin', 'dispatcher'), false)
          OR NOT EXISTS (SELECT 1 FROM public.sites WHERE id = NEW.site_id AND zone_id IS NOT NULL
            AND support_type IS NOT NULL AND status = 'active' AND NOT is_inbox)
        THEN RAISE EXCEPTION 'Choose a configured, active destination project'; END IF;
      ELSIF NEW.status IS DISTINCT FROM 'open' OR NEW.assigned_to IS NOT NULL
        OR NEW.assigned_group_id IS NOT NULL OR NEW.taken_in_charge_at IS NOT NULL
      THEN RAISE EXCEPTION 'Route the ticket to a project before taking charge'; END IF;
    ELSIF NEW.site_id IS DISTINCT FROM OLD.site_id
      AND EXISTS (SELECT 1 FROM public.sites WHERE id = NEW.site_id AND is_inbox) THEN
      RAISE EXCEPTION 'INBOX accepts new automatic tickets';
    END IF;
    IF OLD.taken_in_charge_at IS NOT NULL THEN
      NEW.taken_in_charge_at := OLD.taken_in_charge_at;
    ELSIF NEW.taken_in_charge_at IS NOT NULL
      OR (OLD.first_notified_at IS NOT NULL AND OLD.status = 'assigned' AND NEW.status = 'in_progress')
    THEN
      NEW.taken_in_charge_at := now();
    END IF;
    NEW.intake_channel := OLD.intake_channel;
    NEW.first_notified_at := OLD.first_notified_at;
    IF NEW.taken_in_charge_at IS NULL AND (
      (NEW.status <> OLD.status AND NEW.status IN ('in_progress', 'resolved', 'pending_customer', 'closed'))
      OR (NEW.assigned_to IS DISTINCT FROM OLD.assigned_to AND NEW.assigned_to = auth.uid())
    ) THEN NEW.taken_in_charge_at := now(); END IF;
    IF NEW.site_id IS NOT DISTINCT FROM OLD.site_id THEN
      IF OLD.sla_reaction_minutes IS NOT NULL OR OLD.intake_channel IS NOT NULL THEN
        NEW.sla_response_at := OLD.sla_response_at;
        NEW.sla_onsite_at := OLD.sla_onsite_at;
        NEW.sla_resolve_at := OLD.sla_resolve_at;
        NEW.is_ltsa := OLD.is_ltsa;
        NEW.sla_reaction_minutes := OLD.sla_reaction_minutes;
      END IF;
      RETURN NEW;
    END IF;
  END IF;
  SELECT * INTO plant FROM public.sites WHERE id = NEW.site_id;
  IF TG_OP = 'UPDATE' AND NEW.site_id IS DISTINCT FROM OLD.site_id
    AND plant.support_type IS NULL AND OLD.sla_reaction_minutes IS NOT NULL THEN
    RAISE EXCEPTION 'Configure the destination project before routing this ticket';
  END IF;
  IF plant.is_inbox OR plant.support_type = 'std_no_sla' THEN
    NEW.is_ltsa := false;
    NEW.sla_response_at := NULL;
    NEW.sla_onsite_at := NULL;
    NEW.sla_resolve_at := NULL;
    NEW.sla_reaction_minutes := 0;
  ELSIF plant.support_type IS NOT NULL THEN
    terms := plant.plant_sla;
    tz := terms->>'timezone';
    local_time := (coalesce(NEW.first_notified_at, NEW.created_at) AT TIME ZONE tz)::time;
    response_minutes := CASE WHEN terms->>'response_policy' = 'bands' THEN NULL
      ELSE (terms->>'response_minutes')::integer END;
    FOR band IN SELECT value FROM jsonb_array_elements(terms->'bands') LOOP
      IF band->>'enabled' IS DISTINCT FROM 'true' THEN CONTINUE; END IF;
      starts := (band->>'start')::time;
      ends := (band->>'end')::time;
      IF (terms->>'response_policy' = 'bands' AND starts = time '00:00' AND ends = starts)
        OR (starts < ends AND local_time >= starts AND local_time < ends)
        OR (starts > ends AND (local_time >= starts OR local_time < ends))
      THEN response_minutes := (band->>'minutes')::integer; EXIT; END IF;
    END LOOP;
    NEW.is_ltsa := plant.support_type = 'ltsa';
    IF NEW.is_ltsa THEN NEW.priority := 'urgent'; END IF;
    NEW.sla_response_at := coalesce(NEW.first_notified_at, NEW.created_at) + make_interval(mins => response_minutes);
    NEW.sla_onsite_at := public.plant_sla_deadline(coalesce(NEW.first_notified_at, NEW.created_at), terms->'onsite', tz, plant.country);
    NEW.sla_resolve_at := public.plant_sla_deadline(coalesce(NEW.first_notified_at, NEW.created_at), terms->'resolution', tz, plant.country);
    NEW.sla_reaction_minutes := CASE WHEN terms->>'response_policy' = 'bands' THEN 0
      ELSE (terms->>'reaction_minutes')::integer END;
  END IF;
  RETURN NEW;
END;
$$;

NOTIFY pgrst, 'reload schema';
COMMIT;

SELECT
  to_regclass('public.project_zones') IS NOT NULL AS project_zones,
  to_regclass('public.zone_support_categories') IS NOT NULL AS support_categories,
  to_regclass('public.ticket_mail_messages') IS NOT NULL AS ticket_email,
  to_regclass('public.ticket_tasks') IS NOT NULL AS ticket_tasks,
  to_regclass('public.ticket_mail_threads') IS NOT NULL AS email_threads;
