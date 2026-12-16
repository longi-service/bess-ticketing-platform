BEGIN;

ALTER POLICY repository_documents_finish ON public.repository_documents
  WITH CHECK (public.repository_staff() AND created_by = auth.uid() AND ready
    AND EXISTS (
      SELECT 1
      FROM storage.objects AS obj
      WHERE obj.bucket_id = 'project-repository'
        AND obj.name = repository_documents.id::text
    ));

COMMIT;
