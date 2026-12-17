BEGIN;

CREATE OR REPLACE FUNCTION public.create_ticket_from_mail_thread(p_ticket uuid, p_thread uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  source_ticket public.tickets%ROWTYPE;
  conversation public.ticket_mail_threads%ROWTYPE;
  first_email public.ticket_mail_messages%ROWTYPE;
  new_ticket public.tickets%ROWTYPE;
  new_priority public.tickets.priority%TYPE;
BEGIN
  IF NOT coalesce(public.requester_is_active() AND public.my_role() IN ('admin', 'dispatcher'), false)
    OR NOT public.can_use_ticket_mail(p_ticket)
  THEN RAISE EXCEPTION 'Email triage requires Help Desk access' USING ERRCODE = '42501'; END IF;

  -- Use the same lock order as inbox triage, and serialize against incoming mail and sends.
  PERFORM t.id FROM public.tickets t
  WHERE t.id = p_ticket OR t.id = (
    SELECT origin_ticket_id FROM public.ticket_mail_threads WHERE id = p_thread AND ticket_id = p_ticket
  )
  ORDER BY t.id FOR UPDATE;

  SELECT * INTO source_ticket FROM public.tickets WHERE id = p_ticket;
  SELECT * INTO conversation FROM public.ticket_mail_threads
  WHERE id = p_thread AND ticket_id = p_ticket AND NOT is_primary;
  IF conversation.id IS NULL OR source_ticket.mail_merged_into IS NOT NULL THEN
    RAISE EXCEPTION 'This conversation is no longer linked to this ticket';
  END IF;

  SELECT * INTO first_email FROM public.ticket_mail_messages
  WHERE thread_id = conversation.id AND ticket_id = p_ticket AND direction = 'inbound'
  ORDER BY created_at, id LIMIT 1;
  IF first_email.id IS NULL THEN
    RAISE EXCEPTION 'This conversation has no incoming email';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.ticket_mail_messages
    WHERE thread_id = conversation.id AND ticket_id = p_ticket AND status = 'sending'
  ) THEN RAISE EXCEPTION 'Wait for pending sends before moving this conversation'; END IF;

  new_priority := CASE WHEN source_ticket.is_ltsa THEN 'high' ELSE 'low' END;
  INSERT INTO public.tickets (
    title, description, site_id, intake_zone_id, intake_segment,
    tracker, workflow_key, status, priority, is_ltsa, source, reported_via, created_by
  ) VALUES (
    left(coalesce(nullif(btrim(first_email.subject), ''), '(No subject)'), 240),
    first_email.body, source_ticket.site_id, source_ticket.intake_zone_id, source_ticket.intake_segment,
    source_ticket.tracker, source_ticket.workflow_key, 'open',
    new_priority, source_ticket.is_ltsa, 'internal_discovery', 'email', auth.uid()
  ) RETURNING * INTO new_ticket;

  UPDATE public.ticket_mail_threads SET ticket_id = new_ticket.id, is_primary = true
  WHERE id = conversation.id;
  UPDATE public.ticket_mail_messages SET ticket_id = new_ticket.id
  WHERE thread_id = conversation.id AND ticket_id = p_ticket;

  UPDATE public.tickets SET mail_merged_into = new_ticket.id
  WHERE id = conversation.origin_ticket_id AND mail_merged_into = p_ticket;

  INSERT INTO public.ticket_events(ticket_id, actor_id, kind, detail) VALUES
    (p_ticket, auth.uid(), 'status', 'Moved email conversation to ticket ' || new_ticket.ticket_no),
    (new_ticket.id, auth.uid(), 'status', 'Created from email conversation on ticket ' || source_ticket.ticket_no);
  UPDATE public.tickets SET updated_at = clock_timestamp() WHERE id = p_ticket;
  RETURN new_ticket.id;
END;
$$;

REVOKE ALL ON FUNCTION public.create_ticket_from_mail_thread(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_ticket_from_mail_thread(uuid, uuid) TO authenticated;

NOTIFY pgrst, 'reload schema';
COMMIT;
