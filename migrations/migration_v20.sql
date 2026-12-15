-- Run after v19 to allow both dedicated warehouse owners on one plant.
BEGIN;

ALTER TABLE public.sites
  ADD COLUMN IF NOT EXISTS dedicated_warehouse_owners text[]
    CHECK (dedicated_warehouse_owners <@ ARRAY['longi', 'customer']::text[]
      AND array_position(dedicated_warehouse_owners, NULL) IS NULL
      AND cardinality(dedicated_warehouse_owners) <= 2);

CREATE OR REPLACE FUNCTION public.create_configured_warehouse() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  owner text;
BEGIN
  IF TG_TABLE_NAME = 'project_zones' THEN
    IF NEW.create_warehouse THEN
      INSERT INTO public.warehouses (code, name, zone_id, inventory_owner, created_from_project)
      VALUES ('ZONE-' || NEW.id, NEW.name || ' Warehouse', NEW.id, 'longi', true)
      ON CONFLICT (zone_id) WHERE created_from_project AND zone_id IS NOT NULL DO NOTHING;
    END IF;
  ELSIF NOT NEW.is_inbox THEN
    FOREACH owner IN ARRAY coalesce(NEW.dedicated_warehouse_owners,
      array_remove(ARRAY[NEW.dedicated_warehouse_owner], NULL)) LOOP
      INSERT INTO public.warehouses (code, name, site_id, inventory_owner, created_from_project, type)
      VALUES ('SITE-' || NEW.id || '-' || upper(owner),
        NEW.name || CASE owner WHEN 'customer' THEN ' Customer Warehouse' ELSE ' LONGi Warehouse' END,
        NEW.id, owner, true, 'on_site')
      ON CONFLICT (site_id, inventory_owner) WHERE created_from_project AND site_id IS NOT NULL DO NOTHING;
    END LOOP;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS create_site_warehouse ON public.sites;
CREATE TRIGGER create_site_warehouse AFTER INSERT OR UPDATE OF dedicated_warehouse_owner, dedicated_warehouse_owners ON public.sites
FOR EACH ROW EXECUTE FUNCTION public.create_configured_warehouse();

NOTIFY pgrst, 'reload schema';
COMMIT;
