BEGIN;

CREATE OR REPLACE FUNCTION public.move_repository_document(p_document uuid, p_folder uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT public.repository_staff() THEN
    RAISE EXCEPTION 'Repository access denied' USING ERRCODE = '42501';
  END IF;

  UPDATE public.repository_documents AS doc
  SET folder_id = p_folder
  WHERE doc.id = p_document AND doc.ready AND (
    p_folder IS NULL OR EXISTS (
      SELECT 1 FROM public.repository_folders AS folder
      WHERE folder.id = p_folder AND folder.scope = doc.scope
        AND folder.owner_id = doc.owner_id
    )
  );
  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.move_repository_document(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.move_repository_document(uuid, uuid) TO authenticated;
NOTIFY pgrst, 'reload schema';

COMMIT;
