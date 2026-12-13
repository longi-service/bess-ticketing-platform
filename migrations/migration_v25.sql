-- Preserve independent email conversations when triaging INBOX tickets.
BEGIN;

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
COMMIT;
