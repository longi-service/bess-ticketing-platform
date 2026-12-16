BEGIN;

ALTER TABLE public.contacts
  ADD COLUMN IF NOT EXISTS training_completed_on date,
  ADD COLUMN IF NOT EXISTS training_certificate_id uuid REFERENCES public.repository_documents(id);

CREATE OR REPLACE FUNCTION public.validate_contact_training() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.training_completed_on IS NOT NULL AND NEW.subcontractor_id IS NULL THEN
    RAISE EXCEPTION 'Training is recorded for subcontractor contacts';
  END IF;
  IF NEW.training_certificate_id IS NOT NULL AND (
    NEW.training_completed_on IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.repository_documents doc
      WHERE doc.id = NEW.training_certificate_id AND doc.ready AND doc.scope = 'subcontractor'
        AND doc.owner_id = NEW.subcontractor_id
        AND doc.mime_type IN ('application/pdf', 'image/jpeg', 'image/png', 'image/webp')
    )
  ) THEN RAISE EXCEPTION 'Choose a training date and a certificate from the contact’s subcontractor'; END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS validate_contact_training ON public.contacts;
CREATE TRIGGER validate_contact_training BEFORE INSERT OR UPDATE OF
  training_completed_on, training_certificate_id, subcontractor_id ON public.contacts
FOR EACH ROW EXECUTE FUNCTION public.validate_contact_training();

NOTIFY pgrst, 'reload schema';
COMMIT;
