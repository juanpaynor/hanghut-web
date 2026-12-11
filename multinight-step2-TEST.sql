-- STEP 2 TEST — one atomic DO block. Installs the NEW book_seats_for_intent
-- from the DEPLOY file's exact text, runs 6 checks on the HIDDEN test event
-- "Revel At The Palace" using two FAKE orders, then RAISES on purpose so all of
-- it -- including the function change -- rolls back.
-- Success = 'ALL 6 CHECKS PASSED (rolled back)'.
do $test$
declare
  v_revel  uuid := '266b9025-5970-453f-867d-09bcb76e5dba';
  v_seat_a uuid; v_seat_b uuid; v_t0 uuid; v_t1 uuid;
  v_i0 uuid; v_i1 uuid; v_night uuid;
  v_n int; v_status text; v_log text := '';
begin
  CREATE OR REPLACE FUNCTION public.book_seats_for_intent(p_intent_id uuid)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
AS $function$
DECLARE
  v_count integer;
BEGIN
  -- Multi-night order: the seat is taken for THAT night only, and the ticket's
  -- occurrence_id already says so. Leave the all-nights flag alone.
  IF EXISTS (SELECT 1 FROM purchase_intents
             WHERE id = p_intent_id AND occurrence_id IS NOT NULL) THEN
    SELECT count(*) INTO v_count FROM tickets
    WHERE purchase_intent_id = p_intent_id AND seat_id IS NOT NULL;
  ELSE
  UPDATE seats
  SET status = 'booked'
  WHERE id IN (
    SELECT seat_id FROM tickets
    WHERE purchase_intent_id = p_intent_id AND seat_id IS NOT NULL
  );
  GET DIAGNOSTICS v_count = ROW_COUNT;
  END IF;

  DELETE FROM seat_holds WHERE session_id = p_intent_id::text;
  RETURN v_count;
END;
$function$;

  select id into v_seat_a from seats where event_id = v_revel and status = 'available' order by id limit 1;
  select id into v_seat_b from seats where event_id = v_revel and status = 'available' and id <> v_seat_a order by id limit 1;
  select id into v_t0 from tickets where event_id = v_revel and status = 'available' and seat_id is null order by id limit 1;
  select id into v_t1 from tickets where event_id = v_revel and status = 'available' and seat_id is null and id <> v_t0 order by id limit 1;
  if v_seat_a is null or v_seat_b is null or v_t0 is null or v_t1 is null then
    raise exception 'TEST SETUP FAILED: fixtures not found';
  end if;

  -- ── A. ORDER WITH NO NIGHT (exactly TRESPASSING's situation) ──
  insert into purchase_intents (event_id, quantity, unit_price, subtotal, platform_fee, total_amount, expires_at, status, guest_name, guest_email)
  values (v_revel, 1, 0, 0, 0, 0, now(), 'expired', 'Step2 Test', 'step2-test@hanghut.internal')
  returning id into v_i0;
  update tickets set purchase_intent_id = v_i0, seat_id = v_seat_a where id = v_t0;
  insert into seat_holds (seat_id, session_id, expires_at, origin)
  values (v_seat_a, v_i0::text, now() + interval '5 min', 'pick');

  v_n := public.book_seats_for_intent(v_i0);
  -- 1. returns the count of seats booked, as before
  if v_n is distinct from 1 then raise exception 'TEST 1 FAILED: returned %', v_n; end if;
  v_log := v_log || ' 1:ok';
  -- 2. the seat IS marked booked, as before
  select status into v_status from seats where id = v_seat_a;
  if v_status <> 'booked' then raise exception 'TEST 2 FAILED: seat is %', v_status; end if;
  v_log := v_log || ' 2:ok';
  -- 3. the order's hold IS cleared, as before
  if exists (select 1 from seat_holds where session_id = v_i0::text) then raise exception 'TEST 3 FAILED: hold left behind'; end if;
  v_log := v_log || ' 3:ok';

  -- ── B. ORDER WITH A NIGHT (the new case) ──
  insert into event_occurrences (event_id, starts_at) values (v_revel, '2027-06-01 12:00+00') returning id into v_night;
  insert into purchase_intents (event_id, quantity, unit_price, subtotal, platform_fee, total_amount, expires_at, status, guest_name, guest_email, occurrence_id)
  values (v_revel, 1, 0, 0, 0, 0, now(), 'expired', 'Step2 Test', 'step2-test@hanghut.internal', v_night)
  returning id into v_i1;
  update tickets set purchase_intent_id = v_i1, seat_id = v_seat_b, occurrence_id = v_night where id = v_t1;
  insert into seat_holds (seat_id, session_id, expires_at, origin, occurrence_id)
  values (v_seat_b, v_i1::text, now() + interval '5 min', 'pick', v_night);

  v_n := public.book_seats_for_intent(v_i1);
  -- 4. still reports one seated ticket, so the callers' log line stays true
  if v_n is distinct from 1 then raise exception 'TEST 4 FAILED: returned %', v_n; end if;
  v_log := v_log || ' 4:ok';
  -- 5. the seat is NOT marked booked for every night
  select status into v_status from seats where id = v_seat_b;
  if v_status <> 'available' then raise exception 'TEST 5 FAILED: seat became %', v_status; end if;
  v_log := v_log || ' 5:ok';
  -- 6. the order's hold IS still cleared
  if exists (select 1 from seat_holds where session_id = v_i1::text) then raise exception 'TEST 6 FAILED: hold left behind'; end if;
  v_log := v_log || ' 6:ok';

  raise exception 'ALL 6 CHECKS PASSED (rolled back):%', v_log;
end
$test$;
