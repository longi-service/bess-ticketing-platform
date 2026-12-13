BEGIN;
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
COMMIT;
