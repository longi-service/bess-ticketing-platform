-- Communication activity, acknowledgements and internal response times.
BEGIN;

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
COMMIT;
