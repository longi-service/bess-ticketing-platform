-- migration_20261215_engineer_ticket_visibility.sql
-- 2026-12-15. Request: Manolo (Jiang Xuejun), 2026-12-14 — "Can you make
-- all the engineers see all European tickets? Currently it seems they only
-- can see some specific tickets."
-- Baseline measured 2026-12-15 (simulated sessions): Hassan (engineer)
-- saw 4 of 11 tickets, Ioannis (tech_manager) saw 6 of 11.
-- User decision same day: PM included — every internal role sees every
-- ticket; only customers stay isolated to their own.
--
-- Changes:
--   1. ticket_visible(): admin/dispatcher/pm/engineer/tech_manager can
--      ticket_comments, ticket_attachments, ticket_events,
--      ticket_watchers, ticket_contacts, ticket_links and
--      part_transactions reference ticket_visible(), so they follow
--      automatically — no other policy edits needed.
--   2. v1_profiles_select: internal roles can read all active profiles,
--      so creator/assignee names resolve on tickets they can now see.
--      (Before: pm/engineer could not see tech_manager profiles at all;
--      tech_manager could only see their own profile.)
--
-- Unchanged on purpose:
--   - Ticket UPDATE rights (v2_tickets_update): engineer/tech_manager
--     still only modify tickets they created or are assigned to.
--   - Customer isolation: customers still see only their own tickets,
--     and only their own profile.
--   - PM project_scope still governs site/warehouse dropdowns and
--     transfer scope; it no longer limits ticket visibility.
--   - Insert/delete policies.
--
-- Frontend counterpart: v9.4.2 + v9.4.3 (logic.js canViewTicket/
-- visibilityReason, app.js baseTicketQuery). Either side can go first;
-- RLS is the real filter, so nothing breaks in between.
-- Run in the Supabase SQL Editor. Idempotent.

CREATE OR REPLACE FUNCTION public.ticket_visible(tid uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
AS $function$
  WITH me AS (
    SELECT role, is_active FROM public.profiles WHERE id = auth.uid()
  ),
  t AS (
    SELECT created_by, assigned_to, site_id FROM public.tickets WHERE id = tid
  )
  SELECT COALESCE((SELECT is_active FROM me), false)
     AND EXISTS (SELECT 1 FROM t)
     AND (
       (SELECT role FROM me) IN ('admin', 'dispatcher', 'pm', 'engineer', 'tech_manager')
       OR (SELECT created_by FROM t) = auth.uid()
       OR (SELECT assigned_to FROM t) = auth.uid()
     )
$function$;

DROP POLICY IF EXISTS v1_profiles_select ON public.profiles;
CREATE POLICY v1_profiles_select ON public.profiles
  FOR SELECT
  USING (
    requester_is_active() AND (
      auth.uid() = id
      OR my_role() = 'admin'
      OR (my_role() IN ('dispatcher', 'pm', 'engineer', 'tech_manager') AND is_active)
    )
  );

-- Verify after running (simulated sessions; expect visible = total = 11):
--   begin;
--   select set_config('request.jwt.claims',
--     '{"sub":"b2b262b9-915b-4bae-b822-3425169b7908","role":"authenticated"}', true);
--   set local role authenticated;
--   select count(*) as hassan_visible from public.tickets;   -- was 4
--   rollback;
-- Same with Ioannis cfdb0edf-046a-4731-9f9b-f74c66c8910f (was 6) and
-- Guan Xin (pm) 723ffbca-41cd-468d-8b29-ba6b7410d83f.
