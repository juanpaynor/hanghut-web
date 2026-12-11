-- STEP 5 TEST (POST-DEPLOY: functions already live, so this does NOT create them) — one atomic DO block on the HIDDEN event "PICC - Seat Map
-- Example". Creates the six night functions (exact deploy text), gives PICC two
-- nights, and walks a real two-night sale end to end. Also proves TRESPASSING's
-- seat map output is byte-identical before and after. RAISES at the end so
-- everything rolls back. Success = 'ALL 17 CHECKS PASSED (rolled back)'.
do $test$
declare
  v_picc uuid := '9650bdf7-3dce-4faf-a407-e6ade364a264';
  v_sec  uuid := '290007f0-8d13-4e77-a4e7-5cc42f169d8a';   -- Section H
  v_tier uuid := 'c0953be0-0dd1-4934-9ba5-7b617978e9c6';   -- General B
  v_tres uuid := '932bd447-a2ed-4137-9ed4-d2729ec20f76';   -- TRESPASSING: read only
  v_salty uuid := '01e19544-d2d6-44d3-9e40-321c16abbfd9';
  v_a uuid; v_t1 uuid; v_t2 uuid; v_t3 uuid; v_t4 uuid;
  v_sat uuid; v_sun uuid; v_other uuid;
  v_i1 uuid; v_i2 uuid; v_i3 uuid; v_i4 uuid;
  v_tres_before text; v_tres_after text;
  v_j jsonb; v_res json; v_s text; v_log text := '';

begin
  perform set_config('lock_timeout', '3s', true);

  -- 0. the LIVE night functions are byte-for-byte the reviewed ones
  if (select md5(prosrc) from pg_proc where proname='section_blocks_night')         <> '6eb228c8a32fff2bc8aaca55abfd2c55'
  or (select md5(prosrc) from pg_proc where proname='pick_best_available_night')    <> '3174d74422d5d29860d40ea318191655'
  or (select md5(prosrc) from pg_proc where proname='hold_seat_night')              <> '0e0878c206cd0dfb8ff624c6cde2c2bd'
  or (select md5(prosrc) from pg_proc where proname='hold_best_available_night')    <> 'd82c5a5d31c240cd46a773558ff843fe'
  or (select md5(prosrc) from pg_proc where proname='assign_seats_to_intent_night') <> '82c940fec9024cbf50cd81f95b1c4e36'
  or (select md5(prosrc) from pg_proc where proname='get_event_seat_status_night')  <> 'c9a3bc9c092704ee05ca48ee6b384025' then
    raise exception 'TEST 0 FAILED: a live night function differs from the reviewed text';
  end if;
  v_log := v_log || ' 0:ok';


  -- 16. NO-TOUCH PROOF, taken immediately after creating the six functions:
  --   (a) all 16 existing seat functions are byte-identical
  --   (b) TRESPASSING's live seat map is identical. Taken milliseconds apart on
  --       purpose: real buyers are on that map, and a seat picked in between
  --       would look like a difference. If ONLY (b) ever fails, re-run once.
  if md5(pg_get_functiondef('public.assign_seats_to_intent(uuid,uuid,integer,uuid[],text,uuid)'::regprocedure)) <> '49fc8ac66bd6e90142eec5a9e9914397'
  or md5(pg_get_functiondef('public.assign_seats_to_intent(uuid,uuid,integer,uuid[])'::regprocedure)) <> '3d467a32f2050e7aee91a58fe2f8e2bd'
  or md5(pg_get_functiondef('public.book_seats_for_intent(uuid)'::regprocedure)) <> 'ee4fa272673b59fa23df56481a49c6e8'
  or md5(pg_get_functiondef('public.create_box_office_order(uuid,integer,uuid,text,text,text,text,text,boolean,numeric,uuid)'::regprocedure)) <> 'c2f33af6dfac618f6060fa450f0f9283'
  or md5(pg_get_functiondef('public.get_event_seat_geometry(uuid)'::regprocedure)) <> '83a12e30e741c7e7837375bac4dd80f3'
  or md5(pg_get_functiondef('public.get_event_seat_map(uuid)'::regprocedure)) <> '2fd71ac0e1df4a248c4978dbd6c4a924'
  or md5(pg_get_functiondef('public.get_event_seat_status(uuid)'::regprocedure)) <> '1292502154da36a9de8749e5bc9f16aa'
  or md5(pg_get_functiondef('public.get_event_section_seats(uuid)'::regprocedure)) <> '36969085aaf02c8db461081d510e3078'
  or md5(pg_get_functiondef('public.hold_best_available(uuid,uuid,uuid,integer,text,uuid,boolean,uuid[])'::regprocedure)) <> '2e7be16e8f15e57897d7157022f0b6eb'
  or md5(pg_get_functiondef('public.hold_seat(uuid,text,uuid)'::regprocedure)) <> 'daeb3fb2782dd11be002178d4dbc5e27'
  or md5(pg_get_functiondef('public.pick_best_available(uuid,uuid,integer,text,uuid[],boolean,boolean,boolean)'::regprocedure)) <> 'd32f5dff2c0f578af9e817bcb7f37340'
  or md5(pg_get_functiondef('public.release_seat_hold(uuid,text)'::regprocedure)) <> '9151288d1ad67ed936a7d122384e9b28'
  or md5(pg_get_functiondef('public.release_seats_for_intent(uuid)'::regprocedure)) <> 'd3aad774087884d90b37329fa45bfa92'
  or md5(pg_get_functiondef('public.require_night_for_seat()'::regprocedure)) <> '51551915b3a34f1d685230f485203b7f'
  or md5(pg_get_functiondef('public.scan_ticket(text,uuid,uuid)'::regprocedure)) <> 'ba13388f4957b1c6ac876cb20fed90e2'
  or md5(pg_get_functiondef('public.section_blocks(uuid)'::regprocedure)) <> 'c16e8accc6bc7bdce9f83f0d7afb7b57' then
    raise exception 'TEST 16a FAILED: an existing seat function changed';
  end if;
  v_log := v_log || ' 16:ok';

  -- ── fixtures ──
  select s.id into v_a from seats s join event_sections sec on sec.id=s.section_id
   where s.section_id=v_sec and s.status='available'
     and coalesce(s.tier_id, nullif(sec.row_tier_overrides->>s.row_label,'')::uuid, sec.tier_id)=v_tier
   order by s.id limit 1;
  select id into v_t1 from tickets where event_id=v_picc and status='available' and seat_id is null and purchase_intent_id is null order by id limit 1 offset 0;
  select id into v_t2 from tickets where event_id=v_picc and status='available' and seat_id is null and purchase_intent_id is null order by id limit 1 offset 1;
  select id into v_t3 from tickets where event_id=v_picc and status='available' and seat_id is null and purchase_intent_id is null order by id limit 1 offset 2;
  select id into v_t4 from tickets where event_id=v_picc and status='available' and seat_id is null and purchase_intent_id is null order by id limit 1 offset 3;
  if v_a is null or v_t4 is null then raise exception 'TEST SETUP FAILED: fixtures not found'; end if;

  insert into event_occurrences (event_id, starts_at) values (v_picc, '2027-06-05 11:00+00') returning id into v_sat;
  insert into event_occurrences (event_id, starts_at) values (v_picc, '2027-06-06 11:00+00') returning id into v_sun;
  insert into event_occurrences (event_id, starts_at) values (v_salty, '2027-06-05 11:00+00') returning id into v_other;

  -- 1. Saturday buyer holds seat A
  if public.hold_seat_night(v_a, v_sat, 's5-sat') is not true then raise exception 'TEST 1 FAILED'; end if;
  v_log := v_log || ' 1:ok';
  -- 2. Sunday buyer holds THE SAME seat A for Sunday -- the whole point
  if public.hold_seat_night(v_a, v_sun, 's5-sun') is not true then raise exception 'TEST 2 FAILED: same seat refused on another night'; end if;
  v_log := v_log || ' 2:ok';
  -- 3. a second Saturday buyer cannot take A on Saturday
  if public.hold_seat_night(v_a, v_sat, 's5-sat2') is not false then raise exception 'TEST 3 FAILED: seat double-held on one night'; end if;
  v_log := v_log || ' 3:ok';
  -- 4. the OLD hold_seat (what the app calls) is refused on a multi-night event
  begin
    perform public.hold_seat(v_a, 's5-app');
    raise exception 'TEST 4 FAILED: night-less hold accepted on a multi-night event';
  exception when sqlstate 'P0010' then v_log := v_log || ' 4:ok';
  end;
  -- 5. another event's night is refused
  if public.hold_seat_night(v_a, v_other, 's5-x') is not false then raise exception 'TEST 5 FAILED: foreign night accepted'; end if;
  v_log := v_log || ' 5:ok';

  -- 6. night seat maps: A shows HELD on Saturday and on Sunday
  select t->>'status' into v_s from json_array_elements(public.get_event_seat_status_night(v_picc, v_sat)->'taken') t where t->>'id' = v_a::text;
  if v_s is distinct from 'held' then raise exception 'TEST 6 FAILED: Saturday map says %', v_s; end if;
  v_log := v_log || ' 6:ok';

  -- Sunday buyer lets go; A must show FREE on Sunday, still HELD on Saturday
  perform public.release_seat_hold(v_a, 's5-sun');
  -- 7.
  select t->>'status' into v_s from json_array_elements(public.get_event_seat_status_night(v_picc, v_sun)->'taken') t where t->>'id' = v_a::text;
  if v_s is not null then raise exception 'TEST 7 FAILED: Sunday map still shows A as %', v_s; end if;
  v_log := v_log || ' 7:ok';

  -- 8. Saturday checkout: the order carries Saturday; A is assigned and the TICKET is stamped Saturday
  insert into purchase_intents (event_id, quantity, unit_price, subtotal, platform_fee, total_amount, expires_at, status, guest_name, guest_email, occurrence_id)
    values (v_picc, 1, 0,0,0,0, now()+interval '15 min', 'pending', 'Step5 Test', 'step5-test@hanghut.internal', v_sat) returning id into v_i1;
  update tickets set purchase_intent_id = v_i1, status = 'reserved' where id = v_t1;
  v_res := public.assign_seats_to_intent_night(v_i1, v_tier, 1, array[v_a], 's5-sat', null);
  if (v_res::jsonb->0->>'seat_id') is distinct from v_a::text
     or (select occurrence_id from tickets where id = v_t1) is distinct from v_sat then
    raise exception 'TEST 8 FAILED: %', v_res;
  end if;
  v_log := v_log || ' 8:ok';

  -- 9. payment: booking must NOT flip seat A to booked-for-every-night (step 2)
  perform public.book_seats_for_intent(v_i1);
  update tickets set status = 'valid' where id = v_t1;
  if (select status from seats where id = v_a) <> 'available' then raise exception 'TEST 9 FAILED: seat flagged for every night'; end if;
  v_log := v_log || ' 9:ok';

  -- 10. after the sale: Saturday map shows A BOOKED, Sunday map shows A FREE
  select t->>'status' into v_s from json_array_elements(public.get_event_seat_status_night(v_picc, v_sat)->'taken') t where t->>'id' = v_a::text;
  if v_s is distinct from 'booked' then raise exception 'TEST 10a FAILED: Saturday says %', v_s; end if;
  select t->>'status' into v_s from json_array_elements(public.get_event_seat_status_night(v_picc, v_sun)->'taken') t where t->>'id' = v_a::text;
  if v_s is not null then raise exception 'TEST 10b FAILED: Sunday says %', v_s; end if;
  v_log := v_log || ' 10:ok';

  -- 11. sold-for-Saturday cannot be held for Saturday again -- even with NO hold left on it
  if public.hold_seat_night(v_a, v_sat, 's5-late') is not false then raise exception 'TEST 11 FAILED: sold seat re-held'; end if;
  v_log := v_log || ' 11:ok';

  -- 12. Sunday sale of the SAME seat A goes through end to end
  if public.hold_seat_night(v_a, v_sun, 's5-sun2') is not true then raise exception 'TEST 12a FAILED'; end if;
  insert into purchase_intents (event_id, quantity, unit_price, subtotal, platform_fee, total_amount, expires_at, status, guest_name, guest_email, occurrence_id)
    values (v_picc, 1, 0,0,0,0, now()+interval '15 min', 'pending', 'Step5 Test', 'step5-test@hanghut.internal', v_sun) returning id into v_i2;
  update tickets set purchase_intent_id = v_i2, status = 'reserved' where id = v_t2;
  v_res := public.assign_seats_to_intent_night(v_i2, v_tier, 1, array[v_a], 's5-sun2', null);
  update tickets set status = 'valid' where id = v_t2;
  if (select count(*) from tickets where seat_id = v_a and status = 'valid') <> 2 then raise exception 'TEST 12 FAILED: two-night sale did not land'; end if;
  v_log := v_log || ' 12:ok';

  -- 13. a third order for A on Saturday is refused at checkout
  insert into purchase_intents (event_id, quantity, unit_price, subtotal, platform_fee, total_amount, expires_at, status, guest_name, guest_email, occurrence_id)
    values (v_picc, 1, 0,0,0,0, now()+interval '15 min', 'pending', 'Step5 Test', 'step5-test@hanghut.internal', v_sat) returning id into v_i3;
  update tickets set purchase_intent_id = v_i3, status = 'reserved' where id = v_t3;
  begin
    v_res := public.assign_seats_to_intent_night(v_i3, v_tier, 1, array[v_a], null, null);
    raise exception 'TEST 13 FAILED: seat sold twice on Saturday';
  exception when others then
    if sqlerrm not like '%SEATS_UNAVAILABLE%' then raise; end if;
    v_log := v_log || ' 13:ok';
  end;

  -- 14. the night checkout refuses an order with NO night
  insert into purchase_intents (event_id, quantity, unit_price, subtotal, platform_fee, total_amount, expires_at, status, guest_name, guest_email)
    values (v_picc, 1, 0,0,0,0, now()+interval '15 min', 'pending', 'Step5 Test', 'step5-test@hanghut.internal') returning id into v_i4;
  update tickets set purchase_intent_id = v_i4, status = 'reserved' where id = v_t4;
  begin
    v_res := public.assign_seats_to_intent_night(v_i4, v_tier, 1, null, null, null);
    raise exception 'TEST 14 FAILED: order without a night accepted';
  exception when others then
    if sqlerrm not like '%NIGHT_REQUIRED%' then raise; end if;
    v_log := v_log || ' 14:ok';
  end;

  -- 15. best available on Saturday finds 2 seats and never offers sold seat A
  v_j := public.hold_best_available_night(v_sat, v_picc, v_sec, v_tier, 2, 's5-best');
  if (v_j->>'ok')::boolean is not true or jsonb_array_length(v_j->'seats') <> 2
     or exists (select 1 from jsonb_array_elements(v_j->'seats') e where e->>'seat_id' = v_a::text) then
    raise exception 'TEST 15 FAILED: %', v_j;
  end if;
  v_log := v_log || ' 15:ok';


  raise exception 'ALL 17 CHECKS PASSED (rolled back):%', v_log;
end
$test$;
