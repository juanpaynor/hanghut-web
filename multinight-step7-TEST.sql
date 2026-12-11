-- STEP 7 TEST — one atomic DO block on the HIDDEN event "PICC - Seat Map
-- Example". Installs both door triggers from the DEPLOY file's exact text, then
-- admits tickets through the REAL scan_ticket and admit_ticket_at_door. RAISES
-- at the end so everything rolls back. Success = 'ALL 11 CHECKS PASSED (rolled back)'.
do $test$
declare
  v_picc  uuid := '9650bdf7-3dce-4faf-a407-e6ade364a264';
  v_scanner uuid := '12f3de21-914a-4967-bbe6-2913790a2aa1';   -- PICC's organizer (allowed to scan)
  v_tier  uuid := 'c0953be0-0dd1-4934-9ba5-7b617978e9c6';
  v_sx uuid; v_sy uuid;
  v_plain uuid; v_now uuid; v_later uuid; v_later2 uuid; v_later3 uuid; v_cxl uuid; v_rel uuid;
  n_now uuid; n_later uuid; n_cxl uuid;
  v_r jsonb; v_log text := '';
begin
  perform set_config('lock_timeout', '3s', true);

  -- ── install the two triggers EXACTLY as the deploy file does ──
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


  -- 0. no door function was edited (all fingerprints unchanged)
  if md5(pg_get_functiondef('public.admit_ticket_at_door(uuid)'::regprocedure)) <> '7202b1473baf15aad26b3cad1fccb7e3'
  or md5(pg_get_functiondef('public.clear_seat_on_release()'::regprocedure)) <> '7221adae245acca459af417689995504'
  or md5(pg_get_functiondef('public.create_box_office_order(uuid,integer,uuid,text,text,text,text,text,boolean,numeric,uuid)'::regprocedure)) <> 'c2f33af6dfac618f6060fa450f0f9283'
  or md5(pg_get_functiondef('public.kiosk_check_in(uuid,text,text,integer)'::regprocedure)) <> '13fa4b6aaf9db480becaa6118590159b'
  or md5(pg_get_functiondef('public.replay_door_check_ins(uuid,jsonb)'::regprocedure)) <> '83aa78e40acc2c32a33a9238e874dc46'
  or md5(pg_get_functiondef('public.require_night_for_seat()'::regprocedure)) <> '51551915b3a34f1d685230f485203b7f'
  or md5(pg_get_functiondef('public.scan_ticket(text,uuid,uuid)'::regprocedure)) <> 'ba13388f4957b1c6ac876cb20fed90e2'
  or md5(pg_get_functiondef('public.validate_ticket(text,uuid)'::regprocedure)) <> 'ffb95ddaf532c1982d591bdf75ad6372' then
    raise exception 'TEST 0 FAILED: a door function changed';
  end if;
  v_log := v_log || ' 0:ok';

  -- fixtures: two free seats, seven clean pool tickets
  select s.id into v_sx from seats s where s.event_id = v_picc and s.status = 'available' order by s.id limit 1 offset 10;
  select s.id into v_sy from seats s where s.event_id = v_picc and s.status = 'available' order by s.id limit 1 offset 11;
  select id into v_plain  from tickets where event_id=v_picc and status='available' and seat_id is null and purchase_intent_id is null order by id limit 1 offset 0;
  select id into v_now    from tickets where event_id=v_picc and status='available' and seat_id is null and purchase_intent_id is null order by id limit 1 offset 1;
  select id into v_later  from tickets where event_id=v_picc and status='available' and seat_id is null and purchase_intent_id is null order by id limit 1 offset 2;
  select id into v_later2 from tickets where event_id=v_picc and status='available' and seat_id is null and purchase_intent_id is null order by id limit 1 offset 3;
  select id into v_later3 from tickets where event_id=v_picc and status='available' and seat_id is null and purchase_intent_id is null order by id limit 1 offset 4;
  select id into v_cxl    from tickets where event_id=v_picc and status='available' and seat_id is null and purchase_intent_id is null order by id limit 1 offset 5;
  select id into v_rel    from tickets where event_id=v_picc and status='available' and seat_id is null and purchase_intent_id is null order by id limit 1 offset 6;
  if v_rel is null or v_sy is null then raise exception 'TEST SETUP FAILED'; end if;

  -- 1. a ticket with NO night (TRESPASSING's case) scans in normally
  update tickets set status = 'valid' where id = v_plain;
  v_r := public.scan_ticket(v_plain::text, v_scanner, v_picc);
  if (v_r->>'success')::boolean is not true then raise exception 'TEST 1 FAILED: %', v_r; end if;
  v_log := v_log || ' 1:ok';

  -- nights: one OPEN now, one TOMORROW (closed), one CANCELLED
  insert into event_occurrences (event_id, starts_at) values (v_picc, now() + interval '1 hour')  returning id into n_now;
  insert into event_occurrences (event_id, starts_at) values (v_picc, now() + interval '30 hours') returning id into n_later;
  insert into event_occurrences (event_id, starts_at, status) values (v_picc, now() + interval '2 hours', 'cancelled') returning id into n_cxl;

  update tickets set status='valid', seat_id=v_sx, occurrence_id=n_now   where id = v_now;
  update tickets set status='valid', seat_id=v_sy, occurrence_id=n_later where id = v_later;
  update tickets set status='valid', occurrence_id=n_later where id in (v_later2, v_later3);
  update tickets set status='valid', occurrence_id=n_cxl   where id = v_cxl;

  -- 2. TONIGHT's ticket scans in through the real scan_ticket
  v_r := public.scan_ticket(v_now::text, v_scanner, v_picc);
  if (v_r->>'success')::boolean is not true then raise exception 'TEST 2 FAILED: %', v_r; end if;
  v_log := v_log || ' 2:ok';

  -- 3. TOMORROW's ticket is refused by the real scan_ticket
  begin
    v_r := public.scan_ticket(v_later::text, v_scanner, v_picc);
    raise exception 'TEST 3 FAILED: wrong-night ticket admitted: %', v_r;
  exception when sqlstate 'P0013' then
    if sqlerrm not like 'WRONG_NIGHT%' then raise; end if;
    v_log := v_log || ' 3:ok';
  end;

  -- 4. ...and is still unscanned afterwards (nothing half-applied)
  if (select checked_in_at from tickets where id = v_later) is not null
     or (select status from tickets where id = v_later) <> 'valid' then
    raise exception 'TEST 4 FAILED: refused ticket was partly checked in';
  end if;
  v_log := v_log || ' 4:ok';

  -- 5. the box office 'admit' button cannot let it in either
  begin
    perform public.admit_ticket_at_door(v_later);
    raise exception 'TEST 5 FAILED: box office admitted a wrong-night ticket';
  exception when sqlstate 'P0013' then v_log := v_log || ' 5:ok';
            when others then
              -- admit_ticket_at_door checks can_sell_at_door(auth.uid()) first; in the
              -- SQL editor auth.uid() is NULL, so it may refuse on permission instead.
              -- Either way it did NOT admit -- prove that directly:
              if (select checked_in_at from tickets where id = v_later) is not null then
                raise exception 'TEST 5 FAILED: admitted (%)', sqlerrm;
              end if;
              v_log := v_log || ' 5:ok(perm)';
  end;

  -- 6. any direct write that admits a wrong-night ticket is refused (the API, the dashboard...)
  begin
    update tickets set status = 'used', checked_in_at = now() where id = v_later;
    raise exception 'TEST 6 FAILED: direct admit accepted';
  exception when sqlstate 'P0013' then v_log := v_log || ' 6:ok';
  end;

  -- 7. an OFFLINE check-in recorded later (scanned an hour ago) is ACCEPTED, so a
  --    replay batch cannot fail -- the person is already inside
  update tickets set status = 'used', checked_in_at = now() - interval '1 hour' where id = v_later2;
  if (select status from tickets where id = v_later2) <> 'used' then raise exception 'TEST 7 FAILED'; end if;
  v_log := v_log || ' 7:ok';

  -- 8. a LATER person on a table is judged by NOW, not by when the first one came in
  update tickets set checked_in_at = now() - interval '3 hours' where id = v_later3;   -- history, allowed
  begin
    update tickets set admitted = coalesce(admitted, 0) + 1 where id = v_later3;
    raise exception 'TEST 8 FAILED: second person admitted on the wrong night';
  exception when sqlstate 'P0013' then v_log := v_log || ' 8:ok';
  end;

  -- 9. a ticket for a CANCELLED night is refused
  begin
    update tickets set status = 'used', checked_in_at = now() where id = v_cxl;
    raise exception 'TEST 9 FAILED: cancelled-night ticket admitted';
  exception when sqlstate 'P0013' then
    if sqlerrm not like '%cancelled%' then raise; end if;
    v_log := v_log || ' 9:ok';
  end;

  -- 10. a ticket RELEASED back to the pool forgets its night (and its seat)
  update tickets set status = 'reserved', occurrence_id = n_now where id = v_rel;
  update tickets set status = 'available' where id = v_rel;
  if (select occurrence_id from tickets where id = v_rel) is not null then
    raise exception 'TEST 10 FAILED: released ticket kept its night';
  end if;
  v_log := v_log || ' 10:ok';

  raise exception 'ALL 11 CHECKS PASSED (rolled back):%', v_log;
end
$test$;
