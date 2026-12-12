-- Run after v22. Tracker-specific edges and custom field rules are stored in the tracker registry.
BEGIN;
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
COMMIT;
