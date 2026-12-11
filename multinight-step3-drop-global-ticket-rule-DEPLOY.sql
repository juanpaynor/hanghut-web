-- ============================================================================
-- MULTI-NIGHT SEATS — STEP 3: RETIRE "ONE LIVE TICKET PER SEAT, EVER"
--
-- THE PROBLEM
-- tickets carries TWO unique rules on seat_id today:
--   OLD  tickets_one_live_ticket_per_seat        (seat_id)
--   NEW  tickets_one_live_ticket_per_seat_night  (seat_id, occurrence_id) NULLS NOT DISTINCT
-- both WHERE seat_id IS NOT NULL AND status IN ('valid','used','approved').
-- The OLD rule makes a second night impossible: Chrome's Sunday sale of couch
-- VIP 05 would be refused because Saturday already holds a live ticket on it.
--
-- WHY DROPPING IT CHANGES NOTHING FOR TRESPASSING
-- NULLS NOT DISTINCT makes (seat, NULL) collide with (seat, NULL). Every ticket
-- on the platform has occurrence_id NULL, so for every existing event the NEW
-- rule refuses exactly the duplicates the OLD rule refuses. Proven in Phase 2c
-- (2026-11-05) and again by multinight-step3-TEST.sql against this change.
--
-- WHAT DEPENDS ON THE OLD RULE -- checked 2026-12-11, nothing:
--   * no SQL function names it
--   * no web or edge-function code names it; no 23505 handler is on the
--     ticket/seat path
--   * NO `ON CONFLICT` targets tickets: all four ON CONFLICT clauses in the
--     seat functions are on seat_holds (that is step 4's problem, not this one)
--   * query planner: used 20 times ever (last 2026-11-19); seat lookups use
--     idx_tickets_seat_id (11,756 scans), which stays
--
-- THE ONE VISIBLE DIFFERENCE: if a duplicate is ever attempted, the error now
-- names tickets_one_live_ticket_per_seat_night instead. Same code (23505).
--
-- LOCKING: DROP INDEX briefly takes an exclusive lock on tickets. lock_timeout
-- makes it give up after 3s rather than queue behind a long transaction and
-- stall checkout. If it times out, nothing happened -- just run it again.
-- ============================================================================

begin;
set local lock_timeout = '3s';

-- Refuse to drop the old rule unless the new one is really there and usable.
do $guard$
begin
  if not exists (
    select 1 from pg_index i join pg_class c on c.oid = i.indexrelid
    where c.relname = 'tickets_one_live_ticket_per_seat_night'
      and i.indisunique and i.indisvalid and i.indisready and i.indislive
  ) then
    raise exception 'ABORTED: per-night rule missing or not valid -- old rule NOT dropped';
  end if;
end
$guard$;

drop index public.tickets_one_live_ticket_per_seat;

commit;

-- ============================================================================
-- VERIFY
-- select c.relname, i.indisunique, i.indisvalid
-- from pg_index i join pg_class c on c.oid = i.indexrelid
-- where c.relname like 'tickets_one_live_ticket_per_seat%';
-- -- expect ONE row: tickets_one_live_ticket_per_seat_night, true, true
--
-- ROLLBACK (recreates the old rule exactly as it was):
-- create unique index tickets_one_live_ticket_per_seat on public.tickets
--   using btree (seat_id)
--   where ((seat_id is not null) and (status = any (array['valid'::ticket_status,
--          'used'::ticket_status, 'approved'::ticket_status])));
-- Note: once a multi-night event has legitimately sold one seat on two
-- nights, this rollback will (correctly) refuse to build.
-- ============================================================================
