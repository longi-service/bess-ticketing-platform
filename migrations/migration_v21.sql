-- Run after v20. Existing address and contact columns remain readable.
BEGIN;
ALTER TABLE public.warehouses
  ADD COLUMN IF NOT EXISTS logistics jsonb CHECK (
    logistics IS NULL OR (
      jsonb_typeof(logistics) = 'object'
      AND (NOT logistics ? 'address' OR jsonb_typeof(logistics->'address') = 'object')
      AND (NOT logistics ? 'contacts' OR jsonb_typeof(logistics->'contacts') = 'array')
    )
  );
NOTIFY pgrst, 'reload schema';
COMMIT;
