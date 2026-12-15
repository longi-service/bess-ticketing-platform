BEGIN;

CREATE TABLE IF NOT EXISTS public.subcontractors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_name text NOT NULL CHECK (btrim(company_name) <> ''),
  vat_id text,
  address text,
  city text,
  postal_code text,
  province text,
  country text,
  note text
);

ALTER TABLE public.subcontractors ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS subcontractor_read ON public.subcontractors;
CREATE POLICY subcontractor_read ON public.subcontractors FOR SELECT TO authenticated
  USING (public.requester_is_active() AND public.my_role() <> 'customer');
DROP POLICY IF EXISTS subcontractor_manage ON public.subcontractors;
CREATE POLICY subcontractor_manage ON public.subcontractors FOR ALL TO authenticated
  USING (public.requester_is_active() AND public.my_role() IN ('admin', 'dispatcher', 'pm'))
  WITH CHECK (public.requester_is_active() AND public.my_role() IN ('admin', 'dispatcher', 'pm'));
GRANT SELECT, INSERT, UPDATE ON public.subcontractors TO authenticated;

ALTER TABLE public.customers
  ADD COLUMN IF NOT EXISTS address text,
  ADD COLUMN IF NOT EXISTS city text,
  ADD COLUMN IF NOT EXISTS postal_code text,
  ADD COLUMN IF NOT EXISTS province text;

ALTER TABLE public.contacts
  ADD COLUMN IF NOT EXISTS customer_id uuid REFERENCES public.customers(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS subcontractor_id uuid REFERENCES public.subcontractors(id) ON DELETE SET NULL;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.contacts'::regclass
    AND conname = 'contacts_one_company') THEN
    ALTER TABLE public.contacts ADD CONSTRAINT contacts_one_company
      CHECK (num_nonnulls(customer_id, subcontractor_id) <= 1);
  END IF;
END;
$$;

DROP POLICY IF EXISTS company_contacts_staff_read ON public.contacts;
CREATE POLICY company_contacts_staff_read ON public.contacts AS RESTRICTIVE FOR SELECT TO authenticated
  USING ((customer_id IS NULL AND subcontractor_id IS NULL)
    OR (public.requester_is_active() AND public.my_role() <> 'customer'));

ALTER TABLE public.sites ADD COLUMN IF NOT EXISTS subcontractor_id uuid
  REFERENCES public.subcontractors(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS sites_subcontractor_id ON public.sites(subcontractor_id);
CREATE INDEX IF NOT EXISTS contacts_customer_id ON public.contacts(customer_id);
CREATE INDEX IF NOT EXISTS contacts_subcontractor_id ON public.contacts(subcontractor_id);

-- Link existing contacts only when their company name matches a unique customer.
WITH unique_customers AS (
  SELECT lower(btrim(company_name)) AS name_key, (array_agg(id))[1] AS id
  FROM public.customers GROUP BY lower(btrim(company_name)) HAVING count(*) = 1
)
UPDATE public.contacts AS contact SET customer_id = customer.id
FROM unique_customers AS customer
WHERE contact.customer_id IS NULL AND contact.subcontractor_id IS NULL
  AND lower(btrim(contact.company)) = customer.name_key;

NOTIFY pgrst, 'reload schema';
COMMIT;
