-- Explicit email handling, group chat and communication timeline.
BEGIN;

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
COMMIT;
