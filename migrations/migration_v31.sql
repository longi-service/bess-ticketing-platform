-- Band-based first response for newly saved projects. Keep legacy contracts and ticket deadlines intact.
BEGIN;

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
