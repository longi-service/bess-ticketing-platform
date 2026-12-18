BEGIN;

ALTER TABLE public.sites ADD COLUMN IF NOT EXISTS payment_status text CHECK (payment_status IN ('ok','anomaly')),
  ADD COLUMN IF NOT EXISTS quotation_project boolean NOT NULL DEFAULT false;
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS aftersales_manager boolean NOT NULL DEFAULT false;
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS customer_id uuid REFERENCES public.customers(id),
  ADD COLUMN IF NOT EXISTS support_coverage text CHECK (support_coverage IN ('sla','standard')),
  ADD COLUMN IF NOT EXISTS subticket_kind text CHECK (subticket_kind IN ('spares','onsite','rma'));

CREATE TABLE IF NOT EXISTS public.master_products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  segment text NOT NULL CHECK (segment IN ('ci','utility')),
  category text NOT NULL CHECK (btrim(category) <> ''),
  family text NOT NULL CHECK (btrim(family) <> ''),
  code text NOT NULL CHECK (btrim(code) <> ''),
  UNIQUE (segment, category, code)
);
CREATE TABLE IF NOT EXISTS public.master_alarms (
  family text NOT NULL CHECK (btrim(family) <> ''),
  code text NOT NULL CHECK (btrim(code) <> ''),
  description text NOT NULL DEFAULT '',
  PRIMARY KEY (family,code)
);
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS product_id uuid REFERENCES public.master_products(id);

CREATE TABLE IF NOT EXISTS public.master_field_rules (
  state text NOT NULL,
  field text NOT NULL,
  label text NOT NULL,
  required boolean NOT NULL DEFAULT false,
  condition text,
  PRIMARY KEY (state,field)
);
CREATE TABLE IF NOT EXISTS public.master_field_options (
  field text NOT NULL CHECK (field IN ('tests_performed','solution')),
  value text NOT NULL CHECK (btrim(value) <> ''),
  PRIMARY KEY (field,value)
);
DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['master_products','master_alarms','master_field_rules','master_field_options'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',table_name);
    EXECUTE format('DROP POLICY IF EXISTS master_read ON public.%I',table_name);
    EXECUTE format('CREATE POLICY master_read ON public.%I FOR SELECT TO authenticated USING (public.requester_is_active())',table_name);
    EXECUTE format('GRANT SELECT ON public.%I TO authenticated',table_name);
    IF table_name <> 'master_field_rules' THEN
      EXECUTE format('DROP POLICY IF EXISTS master_catalog_admin ON public.%I',table_name);
      EXECUTE format('CREATE POLICY master_catalog_admin ON public.%I FOR ALL TO authenticated USING (public.requester_is_active() AND public.my_role() = ''admin'') WITH CHECK (public.requester_is_active() AND public.my_role() = ''admin'')',table_name);
      EXECUTE format('GRANT INSERT, UPDATE, DELETE ON public.%I TO authenticated',table_name);
    END IF;
  END LOOP;
END $$;

INSERT INTO public.ticket_workflows (key,name) VALUES ('master','Master Ticket') ON CONFLICT DO NOTHING;
INSERT INTO public.workflow_states (workflow_key,key,name_en,name_zh,kind,sort)
SELECT 'master',key,label,label,kind,position FROM (VALUES
 ('open','New','start',10), ('verification','Verification','normal',20),
 ('out_of_warranty','Out of warranty coverage','normal',25), ('payment_check','Payment check','normal',30),
 ('manager_approval','Manager approval','normal',35), ('rejected','Rejected','normal',37),
 ('troubleshooting','Troubleshooting','normal',40), ('resolution','Resolution','normal',50),
 ('solution_check','Solution check','normal',60), ('warranty_statement','Warranty statement','normal',70),
 ('closed','Closed','end',80)
) AS states(key,label,kind,position) ON CONFLICT DO NOTHING;

ALTER TABLE public.workflow_transitions ADD COLUMN IF NOT EXISTS condition_key text;
INSERT INTO public.workflow_transitions(workflow_key,from_key,to_key,condition_key)
SELECT 'master',source,target,rule FROM (VALUES
 ('open','verification',NULL), ('verification','out_of_warranty','expired'),
 ('verification','payment_check','covered'), ('out_of_warranty','payment_check',NULL),
 ('payment_check','manager_approval','payment_anomaly'), ('payment_check','troubleshooting','payment_ok'),
 ('manager_approval','rejected','rejected'), ('manager_approval','troubleshooting','approved'),
 ('rejected','closed',NULL), ('troubleshooting','resolution',NULL),
 ('resolution','troubleshooting',NULL), ('resolution','solution_check',NULL),
 ('solution_check','troubleshooting','not_solved'), ('solution_check','warranty_statement','solved'),
 ('warranty_statement','closed',NULL)
) AS edges(source,target,rule) ON CONFLICT DO NOTHING;

INSERT INTO public.master_field_rules(state,field,label,required,condition) VALUES
 ('open','tracker','Tracker',false,NULL), ('open','customer_id','Customer',false,NULL),
 ('open','customer_contacts','Customer contacts',false,NULL), ('open','description','Fault description',false,NULL),
 ('open','site_id','Plant',false,NULL), ('open','product_id','Product code',false,NULL),
 ('verification','tracker','Tracker',true,NULL), ('verification','site_id','Plant',true,NULL),
 ('verification','product_id','Product code',true,NULL), ('verification','serial_number','Serial number',true,NULL),
 ('verification','sale_date','Sale date',true,NULL), ('verification','sales_contract_no','Sales contract no.',false,NULL),
 ('verification','warranty_years','Warranty period (years)',false,NULL),
 ('payment_check','payment_status','Payment status',true,NULL),
 ('payment_check','sales_referent','Sales referent',true,'non_ltsa'),
 ('manager_approval','approval','Approval',true,NULL), ('manager_approval','approval_note','Approval note',true,'approved'),
 ('troubleshooting','operating_condition','Operating condition',true,NULL),
 ('troubleshooting','active_alarm','Active alarm',true,NULL), ('troubleshooting','alarm_code','Alarm code',true,'alarm_active'),
 ('troubleshooting','support_level','Support level',true,NULL),
 ('resolution','tests_performed','Tests performed',false,NULL),
 ('resolution','troubleshooting_notes','Troubleshooting performed / tests requested from customer',true,NULL),
 ('resolution','solution','Solution',true,NULL), ('solution_check','solved','Solved',true,NULL),
 ('warranty_statement','fault_attribution','Fault attribution',true,NULL)
ON CONFLICT DO NOTHING;

INSERT INTO public.master_field_options(field,value) VALUES
 ('solution','Standby – sub-ticket open'), ('solution','Resolved with software update'),
 ('solution','Resolved with component replacement'), ('solution','Resolved with remote reset')
ON CONFLICT DO NOTHING;

WITH defaults AS (
  SELECT jsonb_agg(jsonb_build_object('key',key,'name_en',label,'name_zh',label,
    'color','#4f8ef7','prefix','T','workflow_key',CASE WHEN key='quotation_request' THEN '' ELSE 'master' END)) AS items
  FROM (VALUES ('technical_support','Technical support'), ('onsite_request','On-site intervention request'),
    ('spare_parts_request','Spare parts request'), ('rma_request','RMA'),
    ('quotation_request','Quotation request')) AS trackers(key,label)
)
INSERT INTO public.app_settings AS settings(key,value)
SELECT row.key,row.value FROM defaults,
  jsonb_populate_record(NULL::public.app_settings,jsonb_build_object('key','trackers','value',items)) row
ON CONFLICT (key) DO UPDATE SET value = (
  jsonb_populate_record(NULL::public.app_settings,jsonb_build_object('value',settings.value::jsonb ||
    coalesce((SELECT jsonb_agg(candidate) FROM jsonb_array_elements(EXCLUDED.value::jsonb) candidate
      WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(settings.value::jsonb) registered
        WHERE registered->>'key'=candidate->>'key')), '[]'::jsonb)))
).value;

CREATE OR REPLACE FUNCTION public.guard_aftersales_manager() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF (CASE WHEN TG_OP='INSERT' THEN NEW.aftersales_manager
      ELSE NEW.aftersales_manager IS DISTINCT FROM OLD.aftersales_manager END)
    AND NOT coalesce(public.requester_is_active() AND public.my_role()='admin',false)
  THEN RAISE EXCEPTION 'Only administrators can assign the Aftersales Manager permission' USING ERRCODE='42501'; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS guard_aftersales_manager ON public.profiles;
CREATE TRIGGER guard_aftersales_manager BEFORE INSERT OR UPDATE OF aftersales_manager ON public.profiles
FOR EACH ROW EXECUTE FUNCTION public.guard_aftersales_manager();

INSERT INTO public.email_templates (key,lang,subject,body_html) VALUES
 ('master_admin_rejection','en','Service request update',
  'At this time, we are unable to proceed with your service request for administrative reasons.')
ON CONFLICT (key,lang) DO NOTHING;

CREATE OR REPLACE FUNCTION public.master_can_access_quotations(p_site uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
 SELECT public.requester_is_active() AND (
  public.my_role()='admin' OR (public.my_role() IN ('dispatcher','pm','engineer','tech_manager')
    AND public.ticket_team_covers(auth.uid(),p_site,NULL,true))
 )
$$;
REVOKE ALL ON FUNCTION public.master_can_access_quotations(uuid) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.master_can_access_quotations(uuid) TO authenticated;
DROP POLICY IF EXISTS master_quotation_scope ON public.tickets;
CREATE POLICY master_quotation_scope ON public.tickets AS RESTRICTIVE FOR ALL TO authenticated
 USING (tracker <> 'quotation_request' OR public.master_can_access_quotations(site_id))
 WITH CHECK (tracker <> 'quotation_request' OR public.master_can_access_quotations(site_id));

CREATE OR REPLACE FUNCTION public.ticket_visible(tid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.tickets ticket
    JOIN public.profiles profile ON profile.id = auth.uid() AND profile.is_active
    WHERE ticket.id = tid
      AND (ticket.tracker <> 'quotation_request' OR public.master_can_access_quotations(ticket.site_id))
      AND (
      profile.role IN ('admin', 'dispatcher', 'pm')
      OR ticket.created_by = profile.id OR ticket.assigned_to = profile.id
      OR (profile.role IN ('engineer','tech_manager') AND (
        public.ticket_team_covers(profile.id, ticket.site_id, ticket.intake_zone_id, false)
        OR EXISTS (SELECT 1 FROM public.ticket_watchers w WHERE w.ticket_id = tid AND w.user_id = profile.id)
        OR EXISTS (SELECT 1 FROM public.ticket_tasks task WHERE task.ticket_id = tid AND task.assignee_id = profile.id)
      ))
    )
  );
$$;

CREATE OR REPLACE FUNCTION public.master_can_manage(p_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
 SELECT public.requester_is_active() AND EXISTS (
   SELECT 1 FROM public.tickets t JOIN public.profiles p ON p.id=auth.uid()
   WHERE t.id=p_id AND public.ticket_visible(t.id) AND
   (p.role IN ('admin','dispatcher') OR (p.role IN ('pm','engineer','tech_manager') AND
      (p.aftersales_manager OR t.created_by=p.id OR t.assigned_to=p.id)))
 )
$$;

CREATE OR REPLACE FUNCTION public.guard_master_ticket() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  plant public.sites%ROWTYPE;
  v jsonb := coalesce(NEW.custom_values,'{}'::jsonb);
  field_values jsonb;
  missing text;
  pending text;
  branch text;
  payment text;
  in_warranty boolean;
  product_family text;
  chosen_rule text;
  standard_policy public.sla_policies%ROWTYPE;
BEGIN
  IF TG_OP='UPDATE' AND NEW.parent_ticket_id IS DISTINCT FROM OLD.parent_ticket_id
    AND OLD.parent_ticket_id IS NOT NULL THEN
    PERFORM 1 FROM public.tickets WHERE id=OLD.parent_ticket_id AND workflow_key='master' FOR UPDATE;
  END IF;
  IF NEW.parent_ticket_id IS NULL AND NEW.subticket_kind IS NOT NULL THEN
    RAISE EXCEPTION 'A sub-ticket requires a parent ticket';
  END IF;
  IF NEW.parent_ticket_id IS NOT NULL THEN
    PERFORM 1 FROM public.tickets WHERE id=NEW.parent_ticket_id AND workflow_key='master' FOR UPDATE;
    IF NEW.subticket_kind IS NOT NULL AND (TG_OP='INSERT' OR NEW.parent_ticket_id IS DISTINCT FROM OLD.parent_ticket_id)
      AND NOT EXISTS (SELECT 1 FROM public.tickets WHERE id=NEW.parent_ticket_id AND workflow_key='master' AND status='resolution')
    THEN RAISE EXCEPTION 'Create this sub-ticket from a master in Resolution'; END IF;
    IF FOUND AND NEW.status NOT IN ('closed','resolved','rejected') AND EXISTS (
      SELECT 1 FROM public.tickets WHERE id=NEW.parent_ticket_id AND status='closed'
    ) THEN RAISE EXCEPTION 'Reopen the master ticket before opening a sub-ticket'; END IF;
  END IF;

  IF TG_OP='UPDATE' AND OLD.workflow_key='master'
    AND NEW.workflow_key IS DISTINCT FROM OLD.workflow_key THEN
    IF OLD.status='open' AND NEW.site_id IS DISTINCT FROM OLD.site_id THEN
      NEW.workflow_key := 'master';
    ELSE RAISE EXCEPTION 'The Master workflow cannot be changed on this ticket'; END IF;
  END IF;
  IF TG_OP='UPDATE' AND OLD.workflow_key<>'master' AND NEW.workflow_key='master' THEN
    RAISE EXCEPTION 'Existing tickets keep their workflow';
  END IF;
  IF TG_OP='INSERT' AND NEW.parent_ticket_id IS NULL AND (NEW.intake_channel IS NOT NULL OR NEW.workflow_key='master') THEN
    NEW.workflow_key := 'master';
    IF NEW.intake_channel IS NOT NULL THEN NEW.tracker := ''; END IF;
  END IF;
  IF NEW.workflow_key<>'master' THEN
    IF plant.quotation_project AND NEW.tracker <> 'quotation_request' THEN
    RAISE EXCEPTION 'This commercial project is reserved for quotation requests';
  END IF;
  IF NEW.tracker='quotation_request' THEN RAISE EXCEPTION 'Use the commercial project for a quotation request'; END IF;
    RETURN NEW;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.workflow_states WHERE workflow_key='master' AND key=NEW.status) THEN
    RAISE EXCEPTION 'Unknown Master Ticket state';
  END IF;
  SELECT * INTO plant FROM public.sites WHERE id=NEW.site_id;
  IF plant.id IS NOT NULL AND NOT plant.is_inbox THEN NEW.customer_id := plant.customer_id; END IF;
  IF NEW.tracker='quotation_request' THEN
    IF NOT coalesce(plant.quotation_project,false) THEN
      RAISE EXCEPTION 'Quotation request requires a commercial project';
    END IF;
    IF auth.uid() IS NOT NULL AND NOT public.master_can_access_quotations(plant.id) THEN
      RAISE EXCEPTION 'You are not assigned to this commercial project' USING ERRCODE='42501';
    END IF;
  END IF;
  IF NEW.tracker IS NOT NULL AND NEW.tracker NOT IN ('','technical_support','onsite_request','spare_parts_request','rma_request','quotation_request') THEN
    RAISE EXCEPTION 'Choose a Master tracker';
  END IF;
  IF TG_OP='INSERT' THEN
    IF NEW.status <> 'open' THEN RAISE EXCEPTION 'New tickets must start in New'; END IF;
    IF v ? 'approval' OR v ? 'approval_note' THEN RAISE EXCEPTION 'Approval is entered in Manager approval'; END IF;
  ELSE
    IF (v->'approval' IS DISTINCT FROM OLD.custom_values->'approval'
      OR v->'approval_note' IS DISTINCT FROM OLD.custom_values->'approval_note')
      AND NOT (OLD.status='manager_approval' AND EXISTS (
        SELECT 1 FROM public.profiles WHERE id=auth.uid() AND is_active AND aftersales_manager
      )) THEN RAISE EXCEPTION 'Only the Aftersales Manager can record approval'; END IF;
  END IF;
  IF NEW.product_id IS NOT NULL THEN
    SELECT family INTO product_family FROM public.master_products WHERE id=NEW.product_id
      AND (NEW.intake_segment IS NULL OR segment=NEW.intake_segment);
    IF NOT FOUND THEN RAISE EXCEPTION 'Product code does not match the plant segment'; END IF;
  END IF;
  IF nullif(v->>'alarm_code','') IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.master_alarms WHERE family=product_family AND code=v->>'alarm_code'
  ) THEN RAISE EXCEPTION 'Alarm code does not match the product family'; END IF;
  IF nullif(v->>'warranty_years','') IS NOT NULL AND (
    (v->>'warranty_years') !~ '^[0-9]{1,3}$' OR (v->>'warranty_years')::int > 100
  ) THEN RAISE EXCEPTION 'Warranty period must be between 0 and 100 years'; END IF;
  IF nullif(v->>'sale_date','') IS NOT NULL AND (v->>'sale_date')::date > current_date THEN
    RAISE EXCEPTION 'Sale date cannot be in the future';
  END IF;
  IF (v ? 'payment_status' AND v->>'payment_status' NOT IN ('ok','anomaly'))
    OR (v ? 'approval' AND v->>'approval' NOT IN ('approved','rejected'))
    OR (v ? 'active_alarm' AND v->>'active_alarm' NOT IN ('yes','no'))
    OR (v ? 'solved' AND v->>'solved' NOT IN ('yes','no'))
    OR (v ? 'support_level' AND v->>'support_level' NOT IN ('l1','l2','l3'))
    OR (v ? 'operating_condition' AND v->>'operating_condition' NOT IN ('operating','limited','stopped'))
    OR (v ? 'fault_attribution' AND v->>'fault_attribution' NOT IN ('longi','external'))
  THEN RAISE EXCEPTION 'A workflow field contains an invalid value'; END IF;

  IF TG_OP='UPDATE' THEN NEW.support_coverage := OLD.support_coverage;
  ELSE NEW.support_coverage := NULL; END IF;
  IF TG_OP='UPDATE' AND OLD.status IS DISTINCT FROM NEW.status THEN
    IF NOT public.master_can_manage(OLD.id) THEN RAISE EXCEPTION 'You cannot change this ticket status' USING ERRCODE='42501'; END IF;
    IF OLD.status='closed' THEN
      IF public.my_role()<>'admin' THEN RAISE EXCEPTION 'Only administrators can reopen a closed ticket' USING ERRCODE='42501'; END IF;
      NEW.closed_at := NULL;
      RETURN NEW;
    END IF;
    IF NEW.tracker='quotation_request' OR OLD.tracker='quotation_request' THEN
      RAISE EXCEPTION 'The Quotation request workflow is pending configuration';
    END IF;
    IF plant.is_inbox THEN RAISE EXCEPTION 'Route the email to a project before changing its status'; END IF;
    payment := CASE WHEN plant.support_type='ltsa' THEN plant.payment_status ELSE v->>'payment_status' END;
    field_values := v || jsonb_build_object('tracker',NEW.tracker,
      'site_id',CASE WHEN plant.is_inbox THEN NULL ELSE plant.id END,'product_id',NEW.product_id,
      'serial_number',NEW.serial_number,'payment_status',payment);
    SELECT string_agg(label,', ' ORDER BY label) INTO missing FROM public.master_field_rules
      WHERE state=OLD.status AND required AND
        (condition IS NULL OR (condition='non_ltsa' AND plant.support_type IS DISTINCT FROM 'ltsa')
          OR (condition='approved' AND v->>'approval'='approved')
          OR (condition='alarm_active' AND v->>'active_alarm'='yes'))
        AND (field_values->field IS NULL OR field_values->field IN ('null'::jsonb,'[]'::jsonb)
          OR btrim(field_values->>field)='');
    IF missing IS NOT NULL THEN RAISE EXCEPTION 'Required fields: %',missing; END IF;
    IF OLD.status='verification' THEN
      in_warranty := coalesce(plant.support_type='ltsa',false) OR
        current_date <= (v->>'sale_date')::date + make_interval(years=>coalesce(nullif(v->>'warranty_years','')::int,5));
      branch := CASE WHEN in_warranty THEN 'covered' ELSE 'expired' END;
      NEW.support_coverage := CASE WHEN in_warranty THEN 'sla' ELSE 'standard' END;
      IF in_warranty AND NEW.sla_response_at IS NULL AND plant.support_type IS DISTINCT FROM 'ltsa' THEN
        SELECT * INTO standard_policy FROM public.sla_policies
        WHERE priority::text IN (NEW.priority::text,'medium')
        ORDER BY (priority::text=NEW.priority::text) DESC LIMIT 1;
        NEW.sla_response_at := NEW.first_notified_at + make_interval(secs=>3600 * coalesce(standard_policy.response_hours,8));
        NEW.sla_onsite_at := NEW.first_notified_at + make_interval(secs=>3600 * coalesce(standard_policy.onsite_hours,72));
        NEW.sla_resolve_at := NEW.first_notified_at + make_interval(secs=>3600 * coalesce(standard_policy.resolve_hours,168));
      END IF;
    ELSIF OLD.status='payment_check' THEN
      IF plant.support_type IS DISTINCT FROM 'ltsa' AND NOT EXISTS (
        SELECT 1 FROM public.profiles WHERE id=(v->>'sales_referent')::uuid AND is_active AND role<>'customer'
      ) THEN RAISE EXCEPTION 'Choose an active staff member as Sales referent'; END IF;
      branch := 'payment_' || payment;
    ELSIF OLD.status='manager_approval' THEN branch := v->>'approval';
    ELSIF OLD.status='solution_check' THEN branch := CASE WHEN v->>'solved'='yes' THEN 'solved' ELSE 'not_solved' END;
    END IF;
    SELECT condition_key INTO chosen_rule FROM public.workflow_transitions
      WHERE workflow_key='master' AND from_key=OLD.status AND to_key=NEW.status;
    IF NOT FOUND OR NOT public.tracker_transition_is_enabled(NEW.tracker,'master',OLD.status,NEW.status)
      OR (chosen_rule IS NOT NULL AND chosen_rule IS DISTINCT FROM branch)
      OR (branch IS NOT NULL AND NEW.status IS DISTINCT FROM
        CASE branch WHEN 'expired' THEN 'out_of_warranty' WHEN 'covered' THEN 'payment_check'
          WHEN 'payment_anomaly' THEN 'manager_approval' WHEN 'payment_ok' THEN 'troubleshooting'
          WHEN 'approved' THEN 'troubleshooting' WHEN 'rejected' THEN 'rejected'
          WHEN 'solved' THEN 'warranty_statement' WHEN 'not_solved' THEN 'troubleshooting' END)
    THEN
      RAISE EXCEPTION 'This transition is unavailable with the current workflow values';
    END IF;
    IF NEW.status='closed' OR (OLD.status='resolution' AND NEW.status='solution_check') THEN
      SELECT string_agg('T-' || lpad(ticket_no::text,greatest(4,length(ticket_no::text)),'0') || ' ' || title,
        ', ' ORDER BY ticket_no) INTO pending FROM public.tickets
        WHERE parent_ticket_id=OLD.id AND status NOT IN ('closed','resolved','rejected') AND mail_merged_into IS NULL;
      IF pending IS NOT NULL THEN RAISE EXCEPTION 'Open sub-tickets: %',pending; END IF;
    END IF;
    IF OLD.status='resolution' AND NOT EXISTS (
      SELECT 1 FROM public.master_field_options WHERE field='solution' AND value=v->>'solution'
    ) THEN RAISE EXCEPTION 'Choose a configured Solution'; END IF;
    IF NEW.status='closed' THEN NEW.closed_at := now(); END IF;
  END IF;
  IF NEW.support_coverage='standard' THEN
    NEW.sla_response_at := NULL;
    NEW.sla_onsite_at := NULL;
    NEW.sla_resolve_at := NULL;
    NEW.sla_reaction_minutes := 0;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS zz_master_ticket ON public.tickets;
CREATE TRIGGER zz_master_ticket BEFORE INSERT OR UPDATE ON public.tickets
FOR EACH ROW EXECUTE FUNCTION public.guard_master_ticket();

CREATE OR REPLACE FUNCTION public.validate_tracker_field_workflow() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  config jsonb := public.workflow_tracker_config(NEW.tracker, NEW.workflow_key);
  rules jsonb := config->'field_rules'->NEW.status;
  missing text;
BEGIN
  IF TG_OP='UPDATE' AND NEW.workflow_key='master' AND OLD.status='closed'
    AND NEW.status IS DISTINCT FROM OLD.status AND public.requester_is_active() AND public.my_role()='admin'
  THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.status IS DISTINCT FROM OLD.status AND NEW.tracker IS NOT DISTINCT FROM OLD.tracker
      AND NEW.workflow_key IS NOT DISTINCT FROM OLD.workflow_key
      AND NOT public.tracker_transition_is_enabled(NEW.tracker, NEW.workflow_key, OLD.status, NEW.status)
    THEN RAISE EXCEPTION 'This status transition is disabled for this tracker'; END IF;

    IF NEW.status IS NOT DISTINCT FROM OLD.status AND NEW.custom_values IS NOT DISTINCT FROM OLD.custom_values
    THEN RETURN NEW; END IF;
  END IF;

  -- Automated intake can arrive before Help Desk knows its destination or field values.
  IF TG_OP = 'INSERT' AND NEW.intake_channel IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.sites WHERE id = NEW.site_id AND is_inbox
  ) THEN RETURN NEW; END IF;

  IF EXISTS (
    SELECT 1 FROM jsonb_each_text(CASE WHEN jsonb_typeof(rules) = 'object' THEN rules ELSE '{}'::jsonb END) AS r
    JOIN public.custom_fields f ON f.key = r.key AND f.is_active
    WHERE r.value IN ('readonly','hidden') AND NEW.custom_values->r.key IS DISTINCT FROM
      CASE WHEN TG_OP = 'UPDATE' THEN OLD.custom_values->r.key ELSE NULL END
  ) THEN RAISE EXCEPTION 'A read-only or hidden custom field cannot be changed in this state'; END IF;

  missing := public.tracker_missing_required_field(rules, NEW.custom_values);
  IF missing IS NOT NULL THEN RAISE EXCEPTION 'Required custom field: %', missing; END IF;
  RETURN NEW;
END;
$$;
CREATE OR REPLACE FUNCTION public.log_master_status() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  INSERT INTO public.ticket_events(ticket_id,actor_id,kind,detail)
    VALUES (NEW.id,auth.uid(),'status',OLD.status || ' → ' || NEW.status);
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS log_master_status ON public.tickets;
CREATE TRIGGER log_master_status AFTER UPDATE ON public.tickets FOR EACH ROW
WHEN (NEW.workflow_key='master' AND OLD.status IS DISTINCT FROM NEW.status)
EXECUTE FUNCTION public.log_master_status();

CREATE OR REPLACE FUNCTION public.save_master_approval(p_ticket uuid,p_approval text,p_note text,p_next text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT public.master_can_manage(p_ticket) OR NOT EXISTS (
    SELECT 1 FROM public.profiles WHERE id=auth.uid() AND is_active AND aftersales_manager
  ) THEN RAISE EXCEPTION 'Only the Aftersales Manager can record approval' USING ERRCODE='42501'; END IF;
  IF p_next IS NOT NULL AND p_next NOT IN ('rejected','troubleshooting') THEN
    RAISE EXCEPTION 'Invalid approval destination';
  END IF;
  UPDATE public.tickets SET status=coalesce(p_next,status),
    custom_values=jsonb_strip_nulls(custom_values || jsonb_build_object('approval',p_approval,'approval_note',p_note))
  WHERE id=p_ticket AND workflow_key='master' AND status='manager_approval';
  IF NOT FOUND THEN RAISE EXCEPTION 'Reload the ticket before recording approval'; END IF;
END $$;
REVOKE ALL ON FUNCTION public.save_master_approval(uuid,text,text,text),public.master_can_manage(uuid) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.save_master_approval(uuid,text,text,text),public.master_can_manage(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.take_ticket_in_charge(p_ticket_id uuid)
RETURNS void LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  UPDATE public.tickets
  SET taken_in_charge_at = now(), status = CASE WHEN workflow_key <> 'master' AND status IN ('open', 'assigned')
    AND public.tracker_state_is_enabled(tracker, workflow_key, 'in_progress')
    AND public.tracker_transition_is_enabled(tracker, workflow_key, status, 'in_progress')
    AND public.tracker_missing_required_field(
      public.workflow_tracker_config(tracker, workflow_key)->'field_rules'->'in_progress', custom_values
    ) IS NULL THEN 'in_progress' ELSE status END
  WHERE id = p_ticket_id AND status NOT IN ('closed', 'resolved')
    AND taken_in_charge_at IS NULL AND public.requester_is_active()
    AND (public.my_role() IN ('admin', 'dispatcher')
      OR (public.my_role() IN ('engineer', 'tech_manager') AND assigned_to = auth.uid()));
  IF NOT FOUND THEN RAISE EXCEPTION 'The ticket cannot be taken in charge. Reload it and verify the assignment.'; END IF;
  INSERT INTO public.ticket_events (ticket_id, actor_id, kind, detail)
  VALUES (p_ticket_id, auth.uid(), 'status', 'Taken in charge');
END;
$$;

CREATE OR REPLACE FUNCTION public.validate_ticket_tracker()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.tracker IS NULL OR (NEW.workflow_key='master' AND NEW.tracker='') THEN
    RETURN NEW;
  END IF;
  IF NEW.tracker = ANY (ARRAY['support', 'maintenance', 'spare', 'quality']) THEN
    RETURN NEW;
  END IF;
  IF EXISTS (
    SELECT 1
    FROM public.app_settings s
    WHERE s.key = 'trackers'
      AND EXISTS (
        SELECT 1
        FROM jsonb_array_elements(CASE WHEN s.key = 'trackers' THEN s.value::jsonb ELSE '[]'::jsonb END) AS t
        WHERE t ->> 'key' = NEW.tracker
      )
  ) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'unknown tracker: %', NEW.tracker;
END;
$$;

NOTIFY pgrst,'reload schema';
COMMIT;
