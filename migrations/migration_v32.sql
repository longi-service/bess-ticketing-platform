BEGIN;

ALTER TABLE public.sites ADD COLUMN IF NOT EXISTS service_draft jsonb
  CHECK (service_draft IS NULL OR jsonb_typeof(service_draft) = 'object');

NOTIFY pgrst, 'reload schema';

COMMIT;
