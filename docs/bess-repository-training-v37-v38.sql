-- Repository e certificati di training. Eseguire tutto insieme nel SQL Editor.
BEGIN;

-- v37
CREATE TABLE IF NOT EXISTS public.repository_folders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scope text NOT NULL CHECK (scope IN ('shared', 'site', 'subcontractor')),
  owner_id uuid NOT NULL,
  path text[] NOT NULL CHECK (cardinality(path) BETWEEN 1 AND 12),
  UNIQUE (scope, owner_id, path)
);

CREATE TABLE IF NOT EXISTS public.repository_documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scope text NOT NULL CHECK (scope IN ('shared', 'site', 'subcontractor')),
  owner_id uuid NOT NULL,
  folder_id uuid REFERENCES public.repository_folders(id),
  alias text NOT NULL CHECK (length(btrim(alias)) BETWEEN 1 AND 180),
  file_name text NOT NULL,
  mime_type text NOT NULL,
  created_by uuid NOT NULL DEFAULT auth.uid(),
  ready boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS repository_document_unique_alias
  ON public.repository_documents(scope, owner_id, lower(btrim(alias)));

CREATE TABLE IF NOT EXISTS public.ticket_repository_documents (
  ticket_id uuid NOT NULL REFERENCES public.tickets(id) ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES public.repository_documents(id),
  PRIMARY KEY (ticket_id, document_id)
);

CREATE OR REPLACE FUNCTION public.repository_staff() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT coalesce(public.requester_is_active() AND public.my_role() <> 'customer', false)
$$;

CREATE OR REPLACE FUNCTION public.repository_owner_exists(p_scope text, p_owner uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT CASE p_scope
    WHEN 'shared' THEN p_owner = '00000000-0000-0000-0000-000000000000'::uuid
    WHEN 'site' THEN EXISTS (SELECT 1 FROM public.sites WHERE id = p_owner AND NOT coalesce(is_inbox, false))
    WHEN 'subcontractor' THEN EXISTS (SELECT 1 FROM public.subcontractors WHERE id = p_owner)
    ELSE false END
$$;

CREATE OR REPLACE FUNCTION public.repository_can_read_document(p_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.repository_documents d WHERE d.id = p_id AND (
      public.repository_staff() OR
      (d.ready AND d.scope = 'shared' AND public.requester_is_active() AND EXISTS (
        SELECT 1 FROM public.ticket_repository_documents link
        WHERE link.document_id = d.id AND public.ticket_visible(link.ticket_id)
      ))
    )
  )
$$;

ALTER TABLE public.repository_folders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.repository_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ticket_repository_documents ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS repository_folders_read ON public.repository_folders;
CREATE POLICY repository_folders_read ON public.repository_folders FOR SELECT TO authenticated
  USING (public.repository_staff());
DROP POLICY IF EXISTS repository_folders_create ON public.repository_folders;
CREATE POLICY repository_folders_create ON public.repository_folders FOR INSERT TO authenticated
  WITH CHECK (public.repository_staff() AND public.repository_owner_exists(scope, owner_id));

DROP POLICY IF EXISTS repository_documents_read ON public.repository_documents;
CREATE POLICY repository_documents_read ON public.repository_documents FOR SELECT TO authenticated
  USING (public.repository_staff() OR public.repository_can_read_document(id));
DROP POLICY IF EXISTS repository_documents_create ON public.repository_documents;
CREATE POLICY repository_documents_create ON public.repository_documents FOR INSERT TO authenticated
  WITH CHECK (public.repository_staff() AND created_by = auth.uid() AND NOT ready
    AND public.repository_owner_exists(scope, owner_id)
    AND (folder_id IS NULL OR EXISTS (SELECT 1 FROM public.repository_folders folder
      WHERE folder.id = folder_id AND folder.scope = repository_documents.scope
        AND folder.owner_id = repository_documents.owner_id)));
DROP POLICY IF EXISTS repository_documents_finish ON public.repository_documents;
CREATE POLICY repository_documents_finish ON public.repository_documents FOR UPDATE TO authenticated
  USING (public.repository_staff() AND created_by = auth.uid() AND NOT ready)
  WITH CHECK (public.repository_staff() AND created_by = auth.uid() AND ready
    AND EXISTS (SELECT 1 FROM storage.objects obj
      WHERE obj.bucket_id = 'project-repository' AND obj.name = id::text));
DROP POLICY IF EXISTS repository_documents_discard ON public.repository_documents;
CREATE POLICY repository_documents_discard ON public.repository_documents FOR DELETE TO authenticated
  USING (public.repository_staff() AND created_by = auth.uid() AND NOT ready);

DROP POLICY IF EXISTS ticket_repository_documents_read ON public.ticket_repository_documents;
CREATE POLICY ticket_repository_documents_read ON public.ticket_repository_documents FOR SELECT TO authenticated
  USING (public.requester_is_active() AND public.ticket_visible(ticket_id));
DROP POLICY IF EXISTS ticket_repository_documents_attach ON public.ticket_repository_documents;
CREATE POLICY ticket_repository_documents_attach ON public.ticket_repository_documents FOR INSERT TO authenticated
  WITH CHECK (public.repository_staff() AND public.ticket_visible(ticket_id) AND EXISTS (
    SELECT 1 FROM public.repository_documents doc WHERE doc.id = document_id AND doc.ready AND doc.scope = 'shared'
  ));
DROP POLICY IF EXISTS ticket_repository_documents_detach ON public.ticket_repository_documents;
CREATE POLICY ticket_repository_documents_detach ON public.ticket_repository_documents FOR DELETE TO authenticated
  USING (public.repository_staff() AND public.ticket_visible(ticket_id));

REVOKE ALL ON public.repository_folders, public.repository_documents, public.ticket_repository_documents FROM anon, authenticated;
GRANT SELECT, INSERT ON public.repository_folders TO authenticated;
GRANT SELECT, INSERT, DELETE ON public.repository_documents TO authenticated;
GRANT UPDATE (ready) ON public.repository_documents TO authenticated;
GRANT SELECT, INSERT, DELETE ON public.ticket_repository_documents TO authenticated;

INSERT INTO storage.buckets(id, name, public, file_size_limit, allowed_mime_types)
VALUES ('project-repository', 'project-repository', false, 52428800, ARRAY[
  'application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'image/gif',
  'text/plain', 'text/csv',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/msword', 'application/vnd.ms-excel', 'application/vnd.ms-powerpoint'
])
ON CONFLICT (id) DO NOTHING;

DROP POLICY IF EXISTS project_repository_read ON storage.objects;
CREATE POLICY project_repository_read ON storage.objects FOR SELECT TO authenticated
  USING (bucket_id = 'project-repository' AND
    CASE WHEN name ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
      THEN public.repository_can_read_document(name::uuid) ELSE false END);
DROP POLICY IF EXISTS project_repository_upload ON storage.objects;
CREATE POLICY project_repository_upload ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'project-repository' AND public.repository_staff() AND EXISTS (
    SELECT 1 FROM public.repository_documents doc WHERE doc.id::text = name
      AND doc.created_by = auth.uid() AND NOT doc.ready
  ));
DROP POLICY IF EXISTS project_repository_discard ON storage.objects;
CREATE POLICY project_repository_discard ON storage.objects FOR DELETE TO authenticated
  USING (bucket_id = 'project-repository' AND public.repository_staff() AND EXISTS (
    SELECT 1 FROM public.repository_documents doc WHERE doc.id::text = name
      AND doc.created_by = auth.uid() AND NOT doc.ready
  ));

-- v38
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

SELECT to_regclass('public.repository_documents') IS NOT NULL AS repository,
  EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
    AND table_name = 'contacts' AND column_name = 'training_certificate_id') AS certificati_training;
