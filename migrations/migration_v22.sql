-- Run after v21. Register custom workflows without changing workflow keys on existing tickets.
BEGIN;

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
COMMIT;
