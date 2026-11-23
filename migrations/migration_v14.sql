/* migration_v14 — fix engineer / tech_manager ticket UPDATE (Hassan assign bug)
 * Run in Supabase SQL Editor (single transaction), then NOTIFY is included.
 *
 * ROOT CAUSE (2026-11-20, ticket T-0137 "Temperature Sensor replacement Chiller"):
 * Hassan Benali (engineer) created T-0137 himself and tried 4x to assign it
 * (to himself and to Ioannis Kotsis). Each attempt logged 'assigned' +
 * 'status: open → assigned' events and showed "saved", but the ticket stayed
 * open / Unassigned. The events prove the app ran the UPDATE without error;
 * the row proves the UPDATE changed nothing.
 *
 * Why: v2_tickets_update let an engineer UPDATE a ticket ONLY when the old
 * row already had assigned_to = auth.uid(). Hassan was not the assignee yet
 * (assigned_to was NULL), so the UPDATE matched 0 rows. PostgREST returns
 * 0 rows with NO error in that case, and app.js only checks r.error — so it
 * logged the audit events and toasted "saved" while nothing changed.
 * Triggers on tickets (notify_ticket, trg_tickets_touch,
 * trg_tickets_tracker_chk) do not touch assigned_to; they are not involved.
 *
 * SECOND GAP fixed here: 'tech_manager' did not appear in v2_tickets_update
 * at all, so a tech_manager (Ioannis Kotsis, Bartosz Golczak) could not
 * UPDATE any ticket. Both now get the same update rights as engineers.
 *
 * New engineer/tech_manager rule (USING = old row, WITH CHECK = new row):
 *   - old row: assigned to me OR created by me
 *   - new row: assigned to me OR created by me OR unassigned
 *     (the "unassigned" arm in WITH CHECK makes unassign work: unassign
 *     sets assigned_to = NULL, which would otherwise fail WITH CHECK)
 * What this does NOT grant: an engineer still cannot take over / reassign a
 * ticket created by someone else and assigned to a third person — that stays
 * a dispatcher/admin job. Engineers also cannot see unassigned tickets they
 * did not create (ticket_visible + list query), so self-claim of other
 * people's unassigned tickets is out of scope here.
 * admin / dispatcher / pm / customer branches are unchanged. */

DROP POLICY IF EXISTS v2_tickets_update ON public.tickets;

CREATE POLICY v2_tickets_update ON public.tickets FOR UPDATE
USING (requester_is_active() AND (
  my_role() = ANY (ARRAY['admin'::text, 'dispatcher'::text])
  OR ((my_role() = ANY (ARRAY['engineer'::text, 'tech_manager'::text]))
      AND ((assigned_to = auth.uid()) OR (created_by = auth.uid())))
  OR ((my_role() = 'pm'::text) AND (created_by = auth.uid()))
  OR ((my_role() = 'customer'::text) AND (created_by = auth.uid())
      AND (status = ANY (ARRAY['open'::text, 'pending_customer'::text])))
))
WITH CHECK (requester_is_active() AND (
  my_role() = ANY (ARRAY['admin'::text, 'dispatcher'::text])
  OR ((my_role() = ANY (ARRAY['engineer'::text, 'tech_manager'::text]))
      AND ((assigned_to = auth.uid()) OR (created_by = auth.uid()) OR (assigned_to IS NULL)))
  OR ((my_role() = 'pm'::text) AND (created_by = auth.uid()))
  OR ((my_role() = 'customer'::text) AND (created_by = auth.uid())
      AND (status = ANY (ARRAY['open'::text, 'pending_customer'::text, 'closed'::text])))
));

NOTIFY pgrst, 'reload schema';

-- Verify: expect 1 row, policyname = v2_tickets_update, cmd = UPDATE.
SELECT policyname, cmd FROM pg_policies
 WHERE schemaname = 'public' AND tablename = 'tickets' AND cmd = 'UPDATE';
