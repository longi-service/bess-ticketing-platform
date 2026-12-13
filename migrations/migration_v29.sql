BEGIN;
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
COMMIT;
