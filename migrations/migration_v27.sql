-- Account-specific interface language, with English for existing unset profiles.
BEGIN;
DO $$
DECLARE
  language_constraint record;
BEGIN
  FOR language_constraint IN
    SELECT c.conname FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND c.conkey = ARRAY[a.attnum]
    WHERE c.conrelid = 'public.profiles'::regclass AND c.contype = 'c' AND a.attname = 'language'
  LOOP
    EXECUTE format('ALTER TABLE public.profiles DROP CONSTRAINT %I', language_constraint.conname);
  END LOOP;
END $$;

ALTER TABLE public.profiles ALTER COLUMN language SET DEFAULT 'en';
UPDATE public.profiles SET language = 'en'
  WHERE language IS NULL OR language NOT IN ('en', 'it', 'fr', 'de', 'es', 'pt', 'zh');
ALTER TABLE public.profiles ADD CONSTRAINT profiles_language_check
  CHECK (language IN ('en', 'it', 'fr', 'de', 'es', 'pt', 'zh'));

ALTER TABLE public.custom_fields ADD COLUMN IF NOT EXISTS translations jsonb NOT NULL DEFAULT '{}'::jsonb
  CHECK (jsonb_typeof(translations) = 'object');

NOTIFY pgrst, 'reload schema';
COMMIT;
