-- ============================================================================
-- MULTI-NIGHT — REAL-MONEY TEST ON PICC (hidden test event, ₱1 seats)
-- Event 9650bdf7-3dce-4faf-a407-e6ade364a264 "PICC - Seat Map Example"
--
-- Gives PICC two nights so the whole chain can be tested with real payments:
--   Night A  Fri 11 Dec 2026, 10:00 PM -> Sat 12 Dec, 6:00 AM   (OPEN NOW, door open now)
--   Night B  Sat 12 Dec 2026, 10:00 PM -> Sun 13 Dec, 6:00 AM   (door opens Sat 2:00 PM)
--
-- After this, PICC can ONLY be booked with a night (as Chrome). PICC is a
-- test event, so that is fine. Its 2 existing ₱1 tickets keep working: they
-- have no night, and the door only checks tickets that have one.
--
-- Guarded: stops if PICC already has nights or has someone mid-checkout.
-- ============================================================================

begin;
set local lock_timeout = '3s';

do $go$
declare
  v_ev uuid := '9650bdf7-3dce-4faf-a407-e6ade364a264';
begin
  if (select status from events where id = v_ev) <> 'hidden' then
    raise exception 'STOP: PICC is not hidden';
  end if;
  if exists (select 1 from event_occurrences where event_id = v_ev) then
    raise exception 'STOP: PICC already has nights';
  end if;
  if exists (select 1 from purchase_intents where event_id = v_ev and status = 'pending') then
    raise exception 'STOP: someone is mid-checkout on PICC; try again in 15 minutes';
  end if;

  insert into event_occurrences (event_id, starts_at, ends_at) values
    (v_ev, '2026-12-11 22:00+08', '2026-12-12 06:00+08'),
    (v_ev, '2026-12-12 22:00+08', '2026-12-13 06:00+08');
end
$go$;

commit;

-- ============================================================================
-- UNDO (only possible while NO order used a night; afterwards the tickets
-- point at the nights, so leave them -- harmless on a hidden test event):
-- delete from event_occurrences where event_id = '9650bdf7-3dce-4faf-a407-e6ade364a264'
--   and not exists (select 1 from purchase_intents pi where pi.occurrence_id = event_occurrences.id);
-- ============================================================================
