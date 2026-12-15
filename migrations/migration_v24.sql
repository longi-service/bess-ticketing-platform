-- Massimo VERSION: team coverage and ticket correspondence.
BEGIN;

ALTER TABLE public.groups ADD COLUMN IF NOT EXISTS zone_id uuid
  REFERENCES public.project_zones(id) ON DELETE SET NULL;

ALTER TABLE public.ltsa_contracts
  ADD COLUMN IF NOT EXISTS contract_reference text,
  ADD COLUMN IF NOT EXISTS contract_counterparty text;

CREATE TABLE IF NOT EXISTS public.ltsa_profile_assignments (
  site_id uuid NOT NULL REFERENCES public.sites(id) ON DELETE CASCADE,
  profile_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  PRIMARY KEY (site_id, profile_id)
);
ALTER TABLE public.ltsa_profile_assignments ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ltsa_profile_assignments_read ON public.ltsa_profile_assignments;
CREATE POLICY ltsa_profile_assignments_read ON public.ltsa_profile_assignments FOR SELECT TO authenticated
  USING (public.requester_is_active() AND (profile_id = auth.uid() OR public.my_role() IN ('admin','dispatcher')));
GRANT SELECT ON public.ltsa_profile_assignments TO authenticated;

CREATE OR REPLACE FUNCTION public.save_operations_user_assignments(p_profile uuid, p_groups uuid[], p_ltsa_sites uuid[])
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT coalesce(public.requester_is_active() AND public.my_role() = 'admin', false)
  THEN RAISE EXCEPTION 'User administration requires permission'; END IF;
  PERFORM 1 FROM public.profiles WHERE id = p_profile FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'User not found'; END IF;
  IF EXISTS (
    SELECT 1 FROM unnest(p_ltsa_sites) AS selected(id)
    WHERE NOT EXISTS (SELECT 1 FROM public.ltsa_contracts c WHERE c.site_id = selected.id)
  ) THEN RAISE EXCEPTION 'LTSA contract not found'; END IF;

  DELETE FROM public.group_members WHERE member_type = 'profile' AND member_id = p_profile
    AND NOT (group_id = ANY(coalesce(p_groups, '{}'::uuid[])));
  INSERT INTO public.group_members (group_id, member_type, member_id)
    SELECT DISTINCT id, 'profile', p_profile FROM unnest(p_groups) AS selected(id)
    ON CONFLICT DO NOTHING;
  DELETE FROM public.ltsa_profile_assignments WHERE profile_id = p_profile
    AND NOT (site_id = ANY(coalesce(p_ltsa_sites, '{}'::uuid[])));
  INSERT INTO public.ltsa_profile_assignments (site_id, profile_id)
    SELECT DISTINCT id, p_profile FROM unnest(p_ltsa_sites) AS selected(id)
    ON CONFLICT DO NOTHING;
END;
$$;
REVOKE ALL ON FUNCTION public.save_operations_user_assignments(uuid, uuid[], uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.save_operations_user_assignments(uuid, uuid[], uuid[]) TO authenticated;

-- Account administrators and account owners manage notification preferences.
DROP POLICY IF EXISTS np_read ON public.notification_preferences;
DROP POLICY IF EXISTS np_write ON public.notification_preferences;
CREATE POLICY np_read ON public.notification_preferences FOR SELECT TO authenticated
  USING (public.requester_is_active() AND (auth.uid() = user_id OR public.my_role() = 'admin'));
CREATE POLICY np_write ON public.notification_preferences FOR ALL TO authenticated
  USING (public.requester_is_active() AND (auth.uid() = user_id OR public.my_role() = 'admin'))
  WITH CHECK (public.requester_is_active() AND (auth.uid() = user_id OR public.my_role() = 'admin'));

CREATE TABLE IF NOT EXISTS public.ticket_mail_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id uuid NOT NULL REFERENCES public.tickets(id) ON DELETE CASCADE,
  author_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  direction text NOT NULL CHECK (direction IN ('inbound','outbound')),
  status text NOT NULL CHECK (status IN ('draft','sending','sent','failed','received')),
  sender_email text,
  sender_name text,
  recipients_to text[] NOT NULL DEFAULT '{}',
  recipients_cc text[] NOT NULL DEFAULT '{}',
  subject text NOT NULL CHECK (length(subject) BETWEEN 1 AND 240 AND subject !~ '[[:cntrl:]]'),
  body text NOT NULL CHECK (length(body) BETWEEN 1 AND 50000),
  reply_to_message_id uuid REFERENCES public.ticket_mail_messages(id) ON DELETE SET NULL,
  rfc_message_id text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz
);
CREATE INDEX IF NOT EXISTS ticket_mail_messages_ticket_time ON public.ticket_mail_messages(ticket_id,created_at);
CREATE TABLE IF NOT EXISTS public.ticket_mail_bcc (
  message_id uuid PRIMARY KEY REFERENCES public.ticket_mail_messages(id) ON DELETE CASCADE,
  recipients text[] NOT NULL
);
ALTER TABLE public.ticket_mail_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ticket_mail_bcc ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.can_use_ticket_mail(p_ticket uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT coalesce(public.requester_is_active() AND public.my_role() IN ('admin','dispatcher','pm','engineer','tech_manager')
    AND public.ticket_visible(p_ticket), false)
$$;

DROP POLICY IF EXISTS ticket_mail_read ON public.ticket_mail_messages;
CREATE POLICY ticket_mail_read ON public.ticket_mail_messages FOR SELECT TO authenticated
  USING (public.can_use_ticket_mail(ticket_id) AND (status <> 'draft' OR author_id = auth.uid()));
DROP POLICY IF EXISTS ticket_mail_bcc_read ON public.ticket_mail_bcc;
CREATE POLICY ticket_mail_bcc_read ON public.ticket_mail_bcc FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.ticket_mail_messages m WHERE m.id = message_id AND m.author_id = auth.uid()));
GRANT SELECT ON public.ticket_mail_messages, public.ticket_mail_bcc TO authenticated;
GRANT SELECT, UPDATE ON public.ticket_mail_messages TO service_role;

CREATE OR REPLACE FUNCTION public.save_ticket_mail_draft(
  p_ticket uuid, p_draft uuid, p_to text[], p_cc text[], p_bcc text[], p_subject text, p_body text, p_reply uuid
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE saved uuid;
BEGIN
  IF NOT public.can_use_ticket_mail(p_ticket) THEN RAISE EXCEPTION 'Ticket email requires permission'; END IF;
  IF cardinality(coalesce(p_to,'{}')) = 0 OR
    cardinality(coalesce(p_to,'{}') || coalesce(p_cc,'{}') || coalesce(p_bcc,'{}')) > 50 OR EXISTS (
      SELECT 1 FROM unnest(coalesce(p_to,'{}') || coalesce(p_cc,'{}') || coalesce(p_bcc,'{}')) AS addresses(email)
      WHERE email IS NULL OR length(email) > 254 OR email !~ '^[A-Za-z0-9.!#$%&''*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$'
    )
  THEN RAISE EXCEPTION 'Enter at least one valid To address and no more than 50 recipients'; END IF;
  IF p_reply IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.ticket_mail_messages WHERE id = p_reply AND ticket_id = p_ticket AND status IN ('received','sent')
  ) THEN RAISE EXCEPTION 'Reply message not found'; END IF;
  IF p_draft IS NULL THEN
    INSERT INTO public.ticket_mail_messages(ticket_id,author_id,direction,status,recipients_to,recipients_cc,subject,body,reply_to_message_id)
    VALUES(p_ticket,auth.uid(),'outbound','draft',p_to,coalesce(p_cc,'{}'),p_subject,p_body,p_reply)
    RETURNING id INTO saved;
  ELSE
    UPDATE public.ticket_mail_messages SET recipients_to = p_to, recipients_cc = coalesce(p_cc,'{}'),
      subject = p_subject, body = p_body, reply_to_message_id = p_reply
    WHERE id = p_draft AND ticket_id = p_ticket AND author_id = auth.uid() AND status = 'draft'
    RETURNING id INTO saved;
    IF saved IS NULL THEN RAISE EXCEPTION 'Draft is no longer editable'; END IF;
  END IF;
  INSERT INTO public.ticket_mail_bcc(message_id,recipients) VALUES(saved,coalesce(p_bcc,'{}'))
    ON CONFLICT(message_id) DO UPDATE SET recipients = EXCLUDED.recipients;
  RETURN saved;
END;
$$;

CREATE OR REPLACE FUNCTION public.claim_ticket_mail(p_message uuid)
RETURNS public.ticket_mail_messages LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE claimed public.ticket_mail_messages;
BEGIN
  UPDATE public.ticket_mail_messages
  SET status = 'sending'
  WHERE id = p_message AND author_id = auth.uid() AND status = 'draft' AND public.can_use_ticket_mail(ticket_id)
  RETURNING * INTO claimed;
  IF claimed.id IS NULL THEN RAISE EXCEPTION 'Draft is unavailable or has already been submitted'; END IF;
  RETURN claimed;
END;
$$;

CREATE OR REPLACE FUNCTION public.record_ticket_mail_received(
  p_ticket uuid, p_sender text, p_sender_name text, p_subject text, p_body text
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE saved uuid;
BEGIN
  IF NOT public.can_use_ticket_mail(p_ticket) THEN RAISE EXCEPTION 'Ticket email requires permission'; END IF;
  IF coalesce(p_sender,'') !~ '^[^[:space:]<>@]+@[^[:space:]<>@]+\.[^[:space:]<>@]+$'
  THEN RAISE EXCEPTION 'Enter a valid sender address'; END IF;
  INSERT INTO public.ticket_mail_messages(ticket_id,author_id,direction,status,sender_email,sender_name,subject,body)
  VALUES(p_ticket,auth.uid(),'inbound','received',p_sender,p_sender_name,p_subject,p_body) RETURNING id INTO saved;
  RETURN saved;
END;
$$;

REVOKE ALL ON FUNCTION public.save_ticket_mail_draft(uuid,uuid,text[],text[],text[],text,text,uuid),
  public.claim_ticket_mail(uuid), public.record_ticket_mail_received(uuid,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.save_ticket_mail_draft(uuid,uuid,text[],text[],text[],text,text,uuid),
  public.claim_ticket_mail(uuid), public.record_ticket_mail_received(uuid,text,text,text,text) TO authenticated;

NOTIFY pgrst, 'reload schema';
COMMIT;
