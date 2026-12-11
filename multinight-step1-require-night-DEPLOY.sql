-- ============================================================================
-- MULTI-NIGHT SEATS — STEP 1: A SEAT ON A MULTI-NIGHT EVENT MUST NAME ITS NIGHT
--
-- WHY THIS GOES FIRST
-- Chrome Dinagyang (23-24 Jan 2027) will sell each couch once PER NIGHT. The
-- website will learn to pick a night. The Flutter app will not, at first --
-- and the app calls hold_seat / hold_best_available directly. Without a guard,
-- an app buyer could hold and buy a Chrome couch with NO night: it would belong
-- to neither Saturday nor Sunday, and the per-night uniqueness rule treats
-- (couch, NULL) as different from (couch, Saturday), so the same couch could
-- be sold twice.
--
-- So before anything can sell by night, this makes "a seat with no night, on
-- an event that has nights" impossible -- from the web, the app, the public
-- API, the box office, or any function written later.
--
-- WHY TRIGGERS AND NOT EDITS TO hold_seat ETC.
-- Every seat sale must write a seat_holds row or set tickets.seat_id. Guarding
-- those two tables is ONE check that covers every caller, and it does not edit
-- a single function TRESPASSING runs. Editing hold_seat now would mean editing
-- it twice (again in step 5).
--
-- WHY THIS IS A NO-OP TODAY
-- The refusal needs the event to have a row in event_occurrences. There are
-- ZERO such rows on the platform (verified 2026-12-11), so every insert and
-- update takes the "return NEW" branch unchanged. TRESPASSING has no nights
-- and never will.
--
-- COST ON THE HOT PATH
-- tickets: only fires when seat_id or occurrence_id is in the SET list (or on
-- INSERT) -- a status change, a check-in, a refund do not fire it. One indexed
-- EXISTS on event_occurrences(event_id, starts_at).
-- seat_holds: one primary-key lookup on seats plus the same EXISTS.
--
-- ORDERING
-- Named b_... so it runs AFTER a_clear_seat_on_release (BEFORE triggers fire
-- alphabetically). A release that nulls seat_id is therefore seen with
-- seat_id NULL and passes.
--
-- ERROR CODES -- P0010..P0012 are unused (P0001..P0006 are taken).
--   P0010  NIGHT_REQUIRED    multi-night event, no night given
--   P0011  NIGHT_MISMATCH    the night belongs to a different event
--   P0012  NIGHT_CANCELLED   holding a seat on a cancelled night (holds only;
--                            existing tickets on a cancelled night must stay
--                            editable for refunds)
-- ============================================================================

begin;

create or replace function public.require_night_for_seat()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_event      uuid;
  v_occ_event  uuid;
  v_occ_status text;
begin
  -- Not a seat: GA tickets, released tickets. Nothing to check.
  if NEW.seat_id is null then
    return NEW;
  end if;

  -- seat_holds does not record the event; the seat does.
  if TG_TABLE_NAME = 'seat_holds' then
    select s.event_id into v_event from seats s where s.id = NEW.seat_id;
  else
    v_event := NEW.event_id;
  end if;

  if NEW.occurrence_id is null then
    -- The single-night case: every event on the platform today.
    if v_event is not null
       and exists (select 1 from event_occurrences o where o.event_id = v_event) then
      raise exception 'This event runs on more than one night. Choose a night before picking a seat.'
        using errcode = 'P0010', hint = 'NIGHT_REQUIRED';
    end if;
    return NEW;
  end if;

  -- A night was given. The FK already guarantees it exists; check it is THIS
  -- event's night.
  select o.event_id, o.status into v_occ_event, v_occ_status
  from event_occurrences o where o.id = NEW.occurrence_id;

  if v_occ_event is distinct from v_event then
    raise exception 'That night does not belong to this event.'
      using errcode = 'P0011', hint = 'NIGHT_MISMATCH';
  end if;

  if TG_TABLE_NAME = 'seat_holds' and v_occ_status = 'cancelled' then
    raise exception 'That night has been cancelled.'
      using errcode = 'P0012', hint = 'NIGHT_CANCELLED';
  end if;

  return NEW;
end
$fn$;

-- A trigger function cannot be called directly, but grant nothing anyway.
revoke all on function public.require_night_for_seat() from public, anon, authenticated;

drop trigger if exists b_require_night_for_seat on public.tickets;
create trigger b_require_night_for_seat
  before insert or update of seat_id, occurrence_id on public.tickets
  for each row execute function public.require_night_for_seat();

drop trigger if exists b_require_night_for_seat on public.seat_holds;
create trigger b_require_night_for_seat
  before insert or update of seat_id, occurrence_id on public.seat_holds
  for each row execute function public.require_night_for_seat();

commit;

-- ============================================================================
-- VERIFY (expect: 2 triggers, function SECURITY DEFINER, anon cannot execute,
-- still 0 occurrences so nothing is enforced yet)
-- ============================================================================
-- select c.relname, t.tgname, pg_get_triggerdef(t.oid)
-- from pg_trigger t join pg_class c on c.oid = t.tgrelid
-- where t.tgname = 'b_require_night_for_seat';
--
-- select prosecdef, has_function_privilege('anon', oid, 'execute') as anon_exec
-- from pg_proc where proname = 'require_night_for_seat';
--
-- select count(*) from event_occurrences;   -- expect 0
--
-- ROLLBACK (instant, nothing else depends on it)
-- drop trigger if exists b_require_night_for_seat on public.tickets;
-- drop trigger if exists b_require_night_for_seat on public.seat_holds;
-- drop function if exists public.require_night_for_seat();
-- ============================================================================
