BEGIN;

CREATE TABLE IF NOT EXISTS public.ticket_mail_sync_state (
  mailbox text PRIMARY KEY,
  uid_validity text NOT NULL,
  last_uid bigint NOT NULL DEFAULT 0 CHECK (last_uid >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.ticket_mail_sync_state ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.ticket_mail_sync_state FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.ticket_mail_sync_state TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
