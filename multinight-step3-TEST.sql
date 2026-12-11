-- STEP 3 TEST — one atomic DO block. Drops the OLD rule (inside the block
-- only), then tries to break the NEW one on the HIDDEN event "Revel At The
-- Palace". RAISES at the end so everything -- including the drop -- rolls back.
-- Success = 'ALL 5 CHECKS PASSED (rolled back)'.
do $test$
declare
  v_revel uuid := '266b9025-5970-453f-867d-09bcb76e5dba';
  v_seat_a uuid; v_seat_b uuid;
  v_t0 uuid; v_t1 uuid; v_t2 uuid; v_t3 uuid; v_t4 uuid;
  v_n1 uuid; v_n2 uuid; v_con text; v_log text := '';
begin
  -- Give up after 3s rather than queue behind a long transaction and stall
  -- ticket traffic. If it times out, nothing happened; just run it again.
  perform set_config('lock_timeout', '3s', true);
  drop index public.tickets_one_live_ticket_per_seat;

  select id into v_seat_a from seats where event_id = v_revel and status = 'available' order by id limit 1;
  select id into v_seat_b from seats where event_id = v_revel and status = 'available' and id <> v_seat_a order by id limit 1;
  select id into v_t0 from tickets where event_id = v_revel and status = 'available' and seat_id is null order by id limit 1 offset 0;
  select id into v_t1 from tickets where event_id = v_revel and status = 'available' and seat_id is null order by id limit 1 offset 1;
  select id into v_t2 from tickets where event_id = v_revel and status = 'available' and seat_id is null order by id limit 1 offset 2;
  select id into v_t3 from tickets where event_id = v_revel and status = 'available' and seat_id is null order by id limit 1 offset 3;
  select id into v_t4 from tickets where event_id = v_revel and status = 'available' and seat_id is null order by id limit 1 offset 4;
  if v_t4 is null or v_seat_b is null then raise exception 'TEST SETUP FAILED: fixtures not found'; end if;

  -- ── NO NIGHTS (TRESPASSING's situation), old rule GONE ──
  -- 1. one live ticket on seat A: fine
  update tickets set seat_id = v_seat_a, status = 'valid' where id = v_t0;
  v_log := v_log || ' 1:ok';

  -- 2. a SECOND live ticket on seat A must still be refused -- by the NEW rule
  begin
    update tickets set seat_id = v_seat_a, status = 'valid' where id = v_t1;
    raise exception 'TEST 2 FAILED: duplicate seat accepted with the old rule gone';
  exception when unique_violation then
    get stacked diagnostics v_con = constraint_name;
    if v_con is distinct from 'tickets_one_live_ticket_per_seat_night' then
      raise exception 'TEST 2 FAILED: refused by % instead of the per-night rule', v_con;
    end if;
    v_log := v_log || ' 2:ok';
  end;

  -- ── WITH NIGHTS (Chrome's situation) ──
  insert into event_occurrences (event_id, starts_at) values (v_revel, '2027-06-01 12:00+00') returning id into v_n1;
  insert into event_occurrences (event_id, starts_at) values (v_revel, '2027-06-02 12:00+00') returning id into v_n2;

  -- 3. seat B sold for night 1: fine
  update tickets set seat_id = v_seat_b, occurrence_id = v_n1, status = 'valid' where id = v_t2;
  v_log := v_log || ' 3:ok';

  -- 4. the SAME seat B sold for night 2: now allowed (this is the whole point)
  update tickets set seat_id = v_seat_b, occurrence_id = v_n2, status = 'valid' where id = v_t3;
  v_log := v_log || ' 4:ok';

  -- 5. seat B sold AGAIN for night 1: refused
  begin
    update tickets set seat_id = v_seat_b, occurrence_id = v_n1, status = 'valid' where id = v_t4;
    raise exception 'TEST 5 FAILED: same seat sold twice on one night';
  exception when unique_violation then v_log := v_log || ' 5:ok';
  end;

  raise exception 'ALL 5 CHECKS PASSED (rolled back):%', v_log;
end
$test$;
