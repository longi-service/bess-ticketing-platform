BEGIN;

ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS sla_resolution_type text
  CHECK (sla_resolution_type IN ('diagnostics', 'intervention', 'onsite_repair'));

CREATE OR REPLACE FUNCTION public.plant_working_deadline(
  p_start timestamptz, p_amount numeric, p_unit text,
  p_tz text, p_country text, p_open time, p_close time
) RETURNS timestamptz LANGUAGE plpgsql STABLE SET search_path = public, pg_temp AS $$
DECLARE
  day_cursor date := (p_start AT TIME ZONE p_tz)::date;
  span_seconds numeric := extract(epoch FROM (p_close - p_open));
  remaining numeric;
  cursor_at timestamptz;
  capacity numeric;
BEGIN
  IF p_start IS NULL OR day_cursor IS NULL OR NOT coalesce(p_amount BETWEEN 0.000001 AND 3650 AND span_seconds > 0
    AND p_unit IN ('working_hours', 'working_days'), false) THEN RETURN NULL; END IF;
  remaining := p_amount * CASE WHEN p_unit = 'working_days' THEN span_seconds ELSE 3600 END;
  WHILE true LOOP
    IF extract(isodow FROM day_cursor) <= 5 AND NOT EXISTS (
      SELECT 1 FROM public.holidays WHERE country_code = p_country AND day = day_cursor
    ) THEN
      cursor_at := greatest(p_start, (day_cursor + p_open) AT TIME ZONE p_tz);
      capacity := greatest(0, extract(epoch FROM ((day_cursor + p_close) AT TIME ZONE p_tz) - cursor_at));
      IF remaining <= capacity THEN RETURN cursor_at + remaining * interval '1 second'; END IF;
      remaining := remaining - capacity;
    END IF;
    day_cursor := day_cursor + 1;
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION public.apply_plant_sla_schedule() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  plant public.sites%ROWTYPE;
  terms jsonb;
  notified_at timestamptz;
  local_time time;
  band jsonb;
  band_start time;
  band_end time;
  resolution jsonb;
  routed boolean;
BEGIN
  routed := TG_OP = 'INSERT' OR NEW.site_id IS DISTINCT FROM OLD.site_id;
  IF NOT routed AND NEW.sla_resolution_type IS NOT DISTINCT FROM OLD.sla_resolution_type THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.sla_resolution_type IS DISTINCT FROM OLD.sla_resolution_type
    AND auth.uid() IS NOT NULL AND (
      OLD.status IN ('resolved', 'closed')
      OR NOT coalesce(public.requester_is_active() AND (
        public.my_role() IN ('admin', 'dispatcher', 'pm')
        OR (public.my_role() IN ('engineer', 'tech_manager') AND OLD.assigned_to = auth.uid())
      ), false)
    ) THEN RAISE EXCEPTION 'You cannot change the resolution type for this ticket'; END IF;
  SELECT * INTO plant FROM public.sites WHERE id = NEW.site_id;
  terms := plant.plant_sla;
  IF NOT coalesce(plant.support_type IN ('ltsa', 'std_sla') AND NOT plant.is_inbox, false) THEN
    NEW.sla_resolution_type := NULL;
    RETURN NEW;
  END IF;
  notified_at := coalesce(NEW.first_notified_at, NEW.created_at);
  IF routed AND terms ? 'onsite_bands' THEN
    NEW.sla_onsite_at := NULL;
    local_time := (notified_at AT TIME ZONE (terms->>'timezone'))::time;
    FOR band IN SELECT value FROM jsonb_array_elements(terms->'onsite_bands') LOOP
      IF band->>'enabled' IS DISTINCT FROM 'true' THEN CONTINUE; END IF;
      band_start := (band->>'start')::time;
      band_end := (band->>'end')::time;
      IF (band_start = time '00:00' AND band_end = band_start)
        OR (band_start < band_end AND local_time >= band_start AND local_time < band_end)
        OR (band_start > band_end AND (local_time >= band_start OR local_time < band_end)) THEN
        NEW.sla_onsite_at := notified_at + (band->>'minutes')::integer * interval '1 minute';
        EXIT;
      END IF;
    END LOOP;
  END IF;
  IF NEW.sla_resolution_type IS NOT NULL THEN
    resolution := terms->'resolution_types'->NEW.sla_resolution_type;
    IF resolution IS NULL THEN
      IF NOT routed THEN RAISE EXCEPTION 'This resolution type is not configured for the project'; END IF;
      NEW.sla_resolution_type := NULL;
    ELSE
      NEW.sla_resolve_at := public.plant_working_deadline(notified_at,
        (resolution->>'value')::numeric, resolution->>'unit', terms->>'timezone', plant.country,
        (terms->'working_schedule'->>'start')::time, (terms->'working_schedule'->>'end')::time);
    END IF;
  ELSIF NOT routed THEN
    NEW.sla_resolve_at := public.plant_sla_deadline(notified_at, terms->'resolution', terms->>'timezone', plant.country);
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS z_apply_plant_sla_schedule ON public.tickets;
CREATE TRIGGER z_apply_plant_sla_schedule BEFORE INSERT OR UPDATE ON public.tickets
FOR EACH ROW EXECUTE FUNCTION public.apply_plant_sla_schedule();

NOTIFY pgrst, 'reload schema';
COMMIT;
