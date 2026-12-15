-- Run after v18. Existing inventory stays in its current warehouse.
BEGIN;

ALTER TABLE public.project_zones
  ADD COLUMN IF NOT EXISTS warehouse_ref_id uuid REFERENCES public.warehouses(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS create_warehouse boolean NOT NULL DEFAULT false;
ALTER TABLE public.sites
  ADD COLUMN IF NOT EXISTS warehouse_ref_id uuid REFERENCES public.warehouses(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS dedicated_warehouse_owner text CHECK (dedicated_warehouse_owner IN ('longi', 'customer'));
ALTER TABLE public.warehouses
  ADD COLUMN IF NOT EXISTS zone_id uuid REFERENCES public.project_zones(id) ON DELETE RESTRICT
    CHECK (zone_id IS NULL OR site_id IS NULL),
  ADD COLUMN IF NOT EXISTS inventory_owner text CHECK (inventory_owner IN ('longi', 'customer')),
  ADD COLUMN IF NOT EXISTS created_from_project boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX IF NOT EXISTS warehouses_one_generated_zone
  ON public.warehouses(zone_id) WHERE created_from_project AND zone_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS warehouses_one_generated_site_owner
  ON public.warehouses(site_id, inventory_owner) WHERE created_from_project AND site_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.create_configured_warehouse() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_TABLE_NAME = 'project_zones' THEN
    IF NEW.create_warehouse THEN
      INSERT INTO public.warehouses (code, name, zone_id, inventory_owner, created_from_project)
      VALUES ('ZONE-' || NEW.id, NEW.name || ' Warehouse', NEW.id, 'longi', true)
      ON CONFLICT (zone_id) WHERE created_from_project AND zone_id IS NOT NULL DO NOTHING;
    END IF;
  ELSIF NOT NEW.is_inbox AND NEW.dedicated_warehouse_owner IS NOT NULL THEN
    INSERT INTO public.warehouses (code, name, site_id, inventory_owner, created_from_project, type)
    VALUES ('SITE-' || NEW.id || '-' || upper(NEW.dedicated_warehouse_owner),
      NEW.name || CASE NEW.dedicated_warehouse_owner WHEN 'customer' THEN ' Customer Warehouse' ELSE ' LONGi Warehouse' END,
      NEW.id, NEW.dedicated_warehouse_owner, true, 'on_site')
    ON CONFLICT (site_id, inventory_owner) WHERE created_from_project AND site_id IS NOT NULL DO NOTHING;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS create_zone_warehouse ON public.project_zones;
CREATE TRIGGER create_zone_warehouse AFTER INSERT OR UPDATE OF create_warehouse ON public.project_zones
FOR EACH ROW EXECUTE FUNCTION public.create_configured_warehouse();
DROP TRIGGER IF EXISTS create_site_warehouse ON public.sites;
CREATE TRIGGER create_site_warehouse AFTER INSERT OR UPDATE OF dedicated_warehouse_owner ON public.sites
FOR EACH ROW EXECUTE FUNCTION public.create_configured_warehouse();

-- Update the same edit operation introduced in v16, including cycle protection.
CREATE OR REPLACE FUNCTION public.edit_project_zone(
  p_zone_id uuid, p_name text, p_parent_id uuid, p_warehouse_ref_id uuid, p_create_warehouse boolean
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM public.edit_project_zone(p_zone_id, p_name, p_parent_id);
  UPDATE public.project_zones SET warehouse_ref_id = p_warehouse_ref_id,
    create_warehouse = p_create_warehouse WHERE id = p_zone_id;
END;
$$;
REVOKE ALL ON FUNCTION public.edit_project_zone(uuid, text, uuid, uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.edit_project_zone(uuid, text, uuid, uuid, boolean) TO authenticated;

-- The closest configured zone provides the shared warehouse when the site
-- does not specify one. Warehouses physically attached to the site remain usable.
CREATE OR REPLACE FUNCTION public.site_issue_warehouse_ids(p_site_id uuid) RETURNS SETOF uuid
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  WITH RECURSIVE lineage AS (
    SELECT z.id, z.parent_id, z.warehouse_ref_id, 0 AS depth
    FROM public.sites s JOIN public.project_zones z ON z.id = s.zone_id WHERE s.id = p_site_id
    UNION ALL
    SELECT z.id, z.parent_id, z.warehouse_ref_id, l.depth + 1
    FROM lineage l JOIN public.project_zones z ON z.id = l.parent_id
  ), shared AS (
    SELECT coalesce(s.warehouse_ref_id, (
      SELECT coalesce(l.warehouse_ref_id, w.id)
      FROM lineage l LEFT JOIN public.warehouses w ON w.zone_id = l.id AND w.created_from_project
      WHERE l.warehouse_ref_id IS NOT NULL OR w.id IS NOT NULL
      ORDER BY l.depth LIMIT 1
    )) AS id
    FROM public.sites s WHERE s.id = p_site_id
  )
  SELECT id FROM public.warehouses WHERE site_id = p_site_id AND p_site_id IS NOT NULL
  UNION SELECT w.id FROM shared JOIN public.warehouses w ON w.id = shared.id
    WHERE w.inventory_owner IS DISTINCT FROM 'customer'
$$;
REVOKE ALL ON FUNCTION public.site_issue_warehouse_ids(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.site_issue_warehouse_ids(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.issue_spare_part(p_ticket_id uuid, p_part_id uuid, p_qty numeric, p_warehouse_id uuid DEFAULT NULL::uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_actor    uuid := auth.uid();
  v_site     uuid;
  v_wh       uuid;
  v_qty      numeric;
  v_reserved numeric;
  v_txn_id   uuid;
BEGIN
  -- 1. Quantity must be a positive number.
  IF p_qty IS NULL OR p_qty <= 0 THEN
    RAISE EXCEPTION 'Quantity must be a positive number';
  END IF;

  -- 2. Caller must be signed in.
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;
  IF NOT coalesce(public.requester_is_active() AND
      public.my_role() IN ('admin', 'dispatcher', 'pm', 'engineer', 'tech_manager'), false) THEN
    RAISE EXCEPTION 'Warehouse access required';
  END IF;

  -- 3. Caller must see the ticket (active user + v1 visibility rule).
  --    A missing ticket is not visible, so this also rejects bad ids.
  IF NOT public.ticket_visible(p_ticket_id) THEN
    RAISE EXCEPTION 'Ticket not visible or not found';
  END IF;

  SELECT site_id INTO v_site FROM public.tickets WHERE id = p_ticket_id;

  -- 4. Resolve the physical warehouse within the project's supply scope.
  IF p_warehouse_id IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM public.site_issue_warehouse_ids(v_site) AS allowed(id)
      WHERE id = p_warehouse_id) THEN
      RAISE EXCEPTION 'Warehouse is not linked to this ticket''s site';
    END IF;
    v_wh := p_warehouse_id;
  ELSE
    SELECT w.id INTO v_wh
    FROM public.warehouses w JOIN public.site_issue_warehouse_ids(v_site) AS allowed(id) ON allowed.id = w.id
    ORDER BY (w.site_id = v_site) DESC NULLS LAST, w.created_at, w.id LIMIT 1;
    IF NOT FOUND THEN RAISE EXCEPTION 'No warehouse linked to this ticket''s site'; END IF;
  END IF;

  -- 5. Lock the stock row; a missing row counts as 0 available.
  --    v12 (M9-06): available = on hand - reserved, not on hand alone.
  SELECT qty, reserved_qty INTO v_qty, v_reserved
    FROM public.stock_levels
   WHERE warehouse_id = v_wh AND part_id = p_part_id
   FOR UPDATE;
  IF NOT FOUND THEN
    v_qty := 0;
    v_reserved := 0;
  END IF;
  IF (v_qty - v_reserved) < p_qty THEN
    RAISE EXCEPTION 'Insufficient stock: have %, need %', (v_qty - v_reserved), p_qty;
  END IF;

  -- 6. Reserve + ledger row, atomically (any failure rolls back).
  --    v12 (M9-06): qty is untouched until the approval finalizes it.
  UPDATE public.stock_levels
     SET reserved_qty = reserved_qty + p_qty
   WHERE warehouse_id = v_wh AND part_id = p_part_id;

  INSERT INTO public.part_transactions
    (warehouse_id, part_id, qty_delta, ticket_id, actor_id, reservation_status)
  VALUES (v_wh, p_part_id, -p_qty, p_ticket_id, v_actor, 'reserved')
  RETURNING id INTO v_txn_id;

  RETURN v_txn_id;
END;
$function$;

NOTIFY pgrst, 'reload schema';
COMMIT;
