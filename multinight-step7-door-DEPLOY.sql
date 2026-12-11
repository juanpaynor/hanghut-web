-- ============================================================================
-- MULTI-NIGHT SEATS — STEP 7: THE DOOR KNOWS WHICH NIGHT A TICKET IS FOR
--
-- Two triggers on public.tickets. No existing function is edited -- not
-- scan_ticket, not any of the six other paths that can admit someone.
--
-- A. clear_night_on_release
--    A ticket returned to the pool (status -> 'available') forgets its night,
--    the same way a_clear_seat_on_release already makes it forget its seat.
--    Without this, an abandoned Saturday order leaves 'Saturday' on a pool
--    ticket; a general-admission buyer could later be issued that ticket and be
--    turned away on Sunday by guard B.
--
-- B. require_right_night_at_door
--    A ticket for a specific night can only be admitted on that night.
--    One guard on the table instead of seven edits, because SEVEN things can
--    admit a ticket: scan_ticket, admit_ticket_at_door, replay_door_check_ins,
--    create_box_office_order (admit now), kiosk_check_in, validate_ticket, and
--    the public API's check-in route. A check in only some of them is a door
--    with a back entrance.
--
-- WHY THIS CANNOT AFFECT TRESPASSING (or any event without nights)
-- Both triggers carry a WHEN clause requiring occurrence_id IS NOT NULL. Every
-- ticket on the platform today has occurrence_id NULL, so Postgres does not
-- even call the functions. TRESPASSING's door on 19 Dec runs exactly the code
-- it runs today.
--
-- WHAT COUNTS AS "ADMITTING"
--   checked_in_at goes from NULL to a value   (first person through)
--   admitted goes up                           (2nd..Nth person on a table)
--   status becomes 'used'                      (last person through)
-- Undoing a check-in, refunds, and every other update are left alone.
--
-- THE TIME RULE
--   A night is open from 8 hours before it starts until it ends (ends_at), or
--   12 hours after it starts when no end is set. For nights 24h apart (Chrome)
--   the windows never overlap. SAME-DAY multiple shows need ends_at set and can
--   still overlap on early entry -- a known limit, documented, not needed now.
--   Judged at:
--     - the moment of THIS admission (now) for live scans and later arrivals
--       on the same table -- NOT the first person's check-in time;
--     - the recorded check-in time when checked_in_at is newly set to a time
--       in the past (the offline scanner syncing later).
--   And: a recorded check-in more than 2 minutes old is ACCEPTED even outside
--   the window. replay_door_check_ins applies a whole offline batch with no
--   per-ticket exception handling, so refusing one ticket would lose every
--   check-in in the batch, forever. That person is already inside; the record
--   should say so.
--
-- ERROR: P0013, message starts 'WRONG_NIGHT', hint WRONG_NIGHT / NIGHT_CANCELLED.
-- P0010..P0012 are step 1's; P0013 is unused (checked 2026-12-11).
-- ============================================================================

begin;
set local lock_timeout = '3s';

-- ── A. a released ticket forgets its night ──────────────────────────────────
create function public.clear_night_on_release()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $fn$
begin
  NEW.occurrence_id := NULL;
  return NEW;
end
$fn$;
revoke all on function public.clear_night_on_release() from public, anon, authenticated;

create trigger a_clear_night_on_release
  before update of status on public.tickets
  for each row
  when (NEW.status = 'available'
        and OLD.status is distinct from 'available'
        and NEW.occurrence_id is not null)
  execute function public.clear_night_on_release();

-- ── B. right night at the door ──────────────────────────────────────────────
create function public.require_right_night_at_door()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_starts timestamptz;
  v_ends   timestamptz;
  v_status text;
  v_tz     text;
  v_when   timestamptz;
begin
  select o.starts_at, o.ends_at, o.status, coalesce(e.timezone, 'Asia/Manila')
    into v_starts, v_ends, v_status, v_tz
  from event_occurrences o
  join events e on e.id = o.event_id
  where o.id = NEW.occurrence_id;

  -- The FK guarantees the night exists; be defensive rather than block a door.
  if v_starts is null then
    return NEW;
  end if;

  -- When is this admission happening?
  if OLD.checked_in_at is null and NEW.checked_in_at is not null then
    v_when := NEW.checked_in_at;           -- first person; may be an offline replay
  else
    v_when := now();                       -- a later person on the same ticket
  end if;

  -- An offline check-in being RECORDED after the fact: the person is already
  -- inside. Refusing would fail replay_door_check_ins' whole batch.
  if v_when < now() - interval '2 minutes' then
    return NEW;
  end if;

  if v_status = 'cancelled' then
    raise exception 'WRONG_NIGHT: this ticket is for a night that was cancelled.'
      using errcode = 'P0013', hint = 'NIGHT_CANCELLED';
  end if;

  if v_when < v_starts - interval '8 hours'
     or v_when > coalesce(v_ends, v_starts + interval '12 hours') then
    raise exception 'WRONG_NIGHT: this ticket is for %.',
      to_char(v_starts at time zone v_tz, 'Dy DD Mon, HH12:MI AM')
      using errcode = 'P0013', hint = 'WRONG_NIGHT';
  end if;

  return NEW;
end
$fn$;
revoke all on function public.require_right_night_at_door() from public, anon, authenticated;

create trigger c_require_right_night_at_door
  before update of status, checked_in_at, admitted on public.tickets
  for each row
  when (NEW.occurrence_id is not null and (
            (OLD.checked_in_at is null and NEW.checked_in_at is not null)
         or (coalesce(NEW.admitted, 0) > coalesce(OLD.admitted, 0))
         or (NEW.status = 'used' and OLD.status is distinct from 'used')))
  execute function public.require_right_night_at_door();

commit;

-- ============================================================================
-- VERIFY
-- select tgname, pg_get_triggerdef(oid) from pg_trigger
--  where tgrelid = 'public.tickets'::regclass
--    and tgname in ('a_clear_night_on_release','c_require_right_night_at_door');
--
-- ROLLBACK (instant; nothing depends on them):
-- drop trigger if exists c_require_right_night_at_door on public.tickets;
-- drop trigger if exists a_clear_night_on_release on public.tickets;
-- drop function if exists public.require_right_night_at_door();
-- drop function if exists public.clear_night_on_release();
-- ============================================================================
