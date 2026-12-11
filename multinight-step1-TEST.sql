-- STEP 1 TEST — one atomic DO block. Builds the guard from the DEPLOY file's
-- exact text, runs 9 checks on the HIDDEN test event "Revel At The Palace",
-- then RAISES on purpose so the whole thing rolls back. Success is the message
-- 'ALL 9 CHECKS PASSED (rolled back)'. Nothing persists either way.
do $test$
declare
  v_revel  uuid := '266b9025-5970-453f-867d-09bcb76e5dba';  -- hidden, 0 live tickets
  v_salty  uuid := '01e19544-d2d6-44d3-9e40-321c16abbfd9';  -- hidden, used for the mismatch case
  v_tres   uuid := '932bd447-a2ed-4137-9ed4-d2729ec20f76';  -- TRESPASSING: read only
  v_seat_a uuid; v_seat_b uuid; v_ticket uuid;
  v_n1 uuid; v_ncan uuid; v_nx uuid;
  v_state text; v_log text := '';
begin
  -- ── install the guard exactly as the DEPLOY file does ──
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

  select id into v_seat_a from seats where event_id = v_revel and status = 'available' order by id limit 1;
  select id into v_seat_b from seats where event_id = v_revel and status = 'available' and id <> v_seat_a order by id limit 1;
  select id into v_ticket from tickets where event_id = v_revel and status = 'available' and seat_id is null limit 1;
  if v_seat_a is null or v_seat_b is null or v_ticket is null then
    raise exception 'TEST SETUP FAILED: test fixtures not found';
  end if;

  -- 1. EVENT WITH NO NIGHTS (= TRESPASSING's situation): a hold with no night works
  insert into seat_holds (seat_id, session_id, expires_at, origin)
  values (v_seat_a, 'step1-test', now() + interval '5 min', 'pick');
  delete from seat_holds where session_id = 'step1-test';
  v_log := v_log || ' 1:ok';

  -- 2. EVENT WITH NO NIGHTS: giving a ticket a seat with no night works
  update tickets set seat_id = v_seat_a where id = v_ticket;
  update tickets set seat_id = null     where id = v_ticket;
  v_log := v_log || ' 2:ok';

  -- give Revel two nights (one cancelled), and Salty Dogs one night
  insert into event_occurrences (event_id, starts_at) values (v_revel, '2027-06-01 12:00+00') returning id into v_n1;
  insert into event_occurrences (event_id, starts_at, status) values (v_revel, '2027-06-02 12:00+00', 'cancelled') returning id into v_ncan;
  insert into event_occurrences (event_id, starts_at) values (v_salty, '2027-06-01 12:00+00') returning id into v_nx;

  -- 3. multi-night event, hold with NO night -> P0010
  begin
    insert into seat_holds (seat_id, session_id, expires_at, origin)
    values (v_seat_a, 'step1-test', now() + interval '5 min', 'pick');
    raise exception 'TEST 3 FAILED: hold without a night was accepted';
  exception when sqlstate 'P0010' then v_log := v_log || ' 3:ok';
  end;

  -- 4. multi-night event, hold WITH its night -> accepted
  insert into seat_holds (seat_id, session_id, expires_at, origin, occurrence_id)
  values (v_seat_a, 'step1-test', now() + interval '5 min', 'pick', v_n1);
  v_log := v_log || ' 4:ok';

  -- 5. hold using ANOTHER event's night -> P0011
  begin
    insert into seat_holds (seat_id, session_id, expires_at, origin, occurrence_id)
    values (v_seat_b, 'step1-test', now() + interval '5 min', 'pick', v_nx);
    raise exception 'TEST 5 FAILED: foreign night was accepted';
  exception when sqlstate 'P0011' then v_log := v_log || ' 5:ok';
  end;

  -- 6. hold on a CANCELLED night -> P0012
  begin
    insert into seat_holds (seat_id, session_id, expires_at, origin, occurrence_id)
    values (v_seat_b, 'step1-test', now() + interval '5 min', 'pick', v_ncan);
    raise exception 'TEST 6 FAILED: cancelled night was accepted';
  exception when sqlstate 'P0012' then v_log := v_log || ' 6:ok';
  end;

  -- 7. multi-night event, ticket gets a seat with NO night -> P0010
  begin
    update tickets set seat_id = v_seat_b where id = v_ticket;
    raise exception 'TEST 7 FAILED: seated ticket without a night was accepted';
  exception when sqlstate 'P0010' then v_log := v_log || ' 7:ok';
  end;

  -- 8. ticket gets a seat WITH its night, then is released -> both accepted
  update tickets set seat_id = v_seat_b, occurrence_id = v_n1 where id = v_ticket;
  update tickets set seat_id = null, occurrence_id = null where id = v_ticket;
  v_log := v_log || ' 8:ok';

  -- 9. TRESPASSING has no nights, so it can never reach a refusal
  if exists (select 1 from event_occurrences where event_id = v_tres) then
    raise exception 'TEST 9 FAILED: TRESPASSING has a night';
  end if;
  v_log := v_log || ' 9:ok';

  raise exception 'ALL 9 CHECKS PASSED (rolled back):%', v_log;
end
$test$;
