BEGIN;

CREATE OR REPLACE FUNCTION public.delete_ticket(p_ticket uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT coalesce(public.requester_is_active() AND public.my_role() = 'admin', false) THEN
    RAISE EXCEPTION 'Ticket deletion requires an active administrator' USING ERRCODE = '42501';
  END IF;

  PERFORM 1 FROM public.tickets WHERE id = p_ticket FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;

  IF EXISTS (
    SELECT 1 FROM public.tickets
    WHERE parent_ticket_id = p_ticket OR mail_merged_into = p_ticket
  ) THEN
    RAISE EXCEPTION 'This ticket has linked sub-tickets or merged email tickets';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.ticket_mail_messages
    WHERE ticket_id = p_ticket AND status = 'sending'
  ) THEN
    RAISE EXCEPTION 'An email is still being sent for this ticket';
  END IF;

  DELETE FROM public.tickets WHERE id = p_ticket;
  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.delete_ticket(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_ticket(uuid) TO authenticated;

NOTIFY pgrst, 'reload schema';
COMMIT;
