BEGIN;
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS event_started_at timestamptz;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid = 'public.tickets'::regclass
      AND conname = 'tickets_event_before_notification'
  ) THEN
    ALTER TABLE public.tickets ADD CONSTRAINT tickets_event_before_notification
      CHECK (event_started_at IS NULL OR first_notified_at IS NULL OR event_started_at <= first_notified_at);
  END IF;
END;
$$;
NOTIFY pgrst, 'reload schema';
COMMIT;
