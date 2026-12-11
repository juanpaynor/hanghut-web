-- STEP 9 TEST — runs the exact Chrome setup, then really holds seats on Chrome
-- per night through the real functions, then RAISES so everything rolls back.
-- Success = 'ALL 8 CHECKS PASSED (rolled back)'.
do $test$
declare
  v_ev  uuid := 'e9c85386-110e-4f8c-97f4-4b829c9b24ad';
  v_n1 uuid; v_n2 uuid; v_seat uuid; v_ok boolean; v_st json; v_r jsonb;
  v_log text := '';
begin
  perform set_config('lock_timeout', '3s', true);

  -- ── the setup, EXACTLY as the deploy file runs it ──
  execute $sql$do $go$
declare
  v_ev   uuid := 'e9c85386-110e-4f8c-97f4-4b829c9b24ad';
  v_sec  uuid;
  v_idx  int;
  v_n    int;
begin
  -- ── guards ──
  if (select count(*) from event_occurrences where event_id = v_ev) <> 0 then
    raise exception 'STOP: Chrome already has nights';
  end if;
  if (select count(*) from purchase_intents where event_id = v_ev) <> 0 then
    raise exception 'STOP: Chrome already has orders';
  end if;
  if exists (select 1 from ticket_tiers where event_id = v_ev and quantity_sold <> 0) then
    raise exception 'STOP: a Chrome tier has sales';
  end if;
  select count(*) into v_n from ticket_tiers where event_id = v_ev and (
       (id = '8e3847ed-c59c-4f7e-aee7-6f4436084174' and quantity_total = 12)    -- COCKTAIL TABLE
    or (id = '48de9d7e-f4f5-40c1-8274-8334b616e216' and quantity_total = 6)     -- VVIP COUCH
    or (id = 'cd27d55e-fce7-4816-a234-835e74cc49eb' and quantity_total = 20)    -- VIP COUCH
    or (id = '1a34a731-8397-4204-9321-897d1870ae76' and quantity_total = 22));  -- VIP COCKTAIL
  if v_n <> 4 then raise exception 'STOP: furniture tier totals are not 12/6/20/22'; end if;

  select id into v_sec from event_sections
   where event_id = v_ev and label = 'VIP 09' and unit_capacity = 8 and is_active;
  if v_sec is null then raise exception 'STOP: VIP 09 not found at 8 people'; end if;

  select (i - 1) into v_idx
    from event_seat_maps m, jsonb_array_elements(m.canvas_data -> 'sections') with ordinality a(s, i)
   where m.event_id = v_ev and a.s ->> 'label' = 'VIP 09' and (a.s ->> 'unitCapacity')::int = 8;
  if v_idx is null then raise exception 'STOP: VIP 09 not found at 8 in the saved map'; end if;
  if exists (select 1 from seat_map_drafts where event_id = v_ev) then
    raise exception 'STOP: an unpublished seat map draft exists; it would put VIP 09 back to 8';
  end if;

  -- ── 1. nights ──
  insert into event_occurrences (event_id, starts_at, ends_at) values
    (v_ev, '2027-01-23 19:00+08', '2027-01-24 05:00+08'),
    (v_ev, '2027-01-24 19:00+08', '2027-01-25 05:00+08');

  -- ── 2. furniture totals x2 ──
  update ticket_tiers set quantity_total = quantity_total * 2
   where event_id = v_ev and id in ('8e3847ed-c59c-4f7e-aee7-6f4436084174','48de9d7e-f4f5-40c1-8274-8334b616e216',
                                    'cd27d55e-fce7-4816-a234-835e74cc49eb','1a34a731-8397-4204-9321-897d1870ae76');
  get diagnostics v_n = row_count;
  if v_n <> 4 then raise exception 'STOP: expected 4 tiers updated, got %', v_n; end if;

  -- ── 3. VIP 09 = 12 people ──
  update event_sections set unit_capacity = 12 where id = v_sec;
  update event_seat_maps
     set canvas_data = jsonb_set(canvas_data, array['sections', v_idx::text, 'unitCapacity'], '12'::jsonb),
         updated_at  = now()      -- new map version, so buyers' cached maps refresh
   where event_id = v_ev;
end
$go$$sql$;

  select id into v_n1 from event_occurrences where event_id = v_ev order by starts_at limit 1;
  select id into v_n2 from event_occurrences where event_id = v_ev order by starts_at offset 1 limit 1;

  -- 1. two nights, right times (Manila)
  if (select count(*) from event_occurrences where event_id = v_ev) <> 2
     or to_char((select starts_at from event_occurrences where id = v_n1) at time zone 'Asia/Manila', 'YYYY-MM-DD HH24:MI') <> '2027-01-23 19:00'
     or to_char((select ends_at   from event_occurrences where id = v_n2) at time zone 'Asia/Manila', 'YYYY-MM-DD HH24:MI') <> '2027-01-25 05:00' then
    raise exception 'TEST 1 FAILED: nights wrong';
  end if;
  v_log := v_log || ' 1:ok';

  -- 2. furniture doubled, GA untouched
  if (select string_agg(name || '=' || quantity_total, ', ' order by sort_order) from ticket_tiers where event_id = v_ev)
     <> 'Early Bird Ticket - 2 Day Access=400, Early Bird - 1 Day Access (Saturday)=200, Early Bird Ticket - 1 Day Access (Sunday)=200, COCKTAIL TABLE=24, VVIP COUCH=12, VIP COUCH=40, VIP COCKTAIL=44' then
    raise exception 'TEST 2 FAILED: %', (select string_agg(name || '=' || quantity_total, ', ' order by sort_order) from ticket_tiers where event_id = v_ev);
  end if;
  v_log := v_log || ' 2:ok';

  -- 3. VIP 09 = 12 in the live section AND the saved map
  if (select unit_capacity from event_sections where event_id = v_ev and label = 'VIP 09') <> 12
     or (select count(*) from event_seat_maps m, jsonb_array_elements(m.canvas_data -> 'sections') a(s)
          where m.event_id = v_ev and a.s ->> 'label' = 'VIP 09' and (a.s ->> 'unitCapacity')::int = 12) <> 1
     or (select count(*) from event_sections where event_id = v_ev and unit_capacity = 8 and label like 'VIP %') <> 0 then
    raise exception 'TEST 3 FAILED: VIP 09 not 12 everywhere';
  end if;
  v_log := v_log || ' 3:ok';

  select x.id into v_seat from seats x join event_sections s on s.id = x.section_id
   where s.event_id = v_ev and s.label = 'VIP 09';

  -- 4. the OLD no-night hold is refused on Chrome now
  begin
    v_ok := public.hold_seat(v_seat, 'step9-test-old');
    if v_ok then raise exception 'TEST 4 FAILED: no-night hold accepted'; end if;
    v_log := v_log || ' 4:ok(false)';
  exception when sqlstate 'P0010' then v_log := v_log || ' 4:ok';
  end;

  -- 5. Saturday: VIP 09 can be held
  if not public.hold_seat_night(v_seat, v_n1, 'step9-test-a') then raise exception 'TEST 5 FAILED'; end if;
  v_log := v_log || ' 5:ok';

  -- 6. Saturday again, someone else: refused (one couch, one night)
  if public.hold_seat_night(v_seat, v_n1, 'step9-test-b') then raise exception 'TEST 6 FAILED: double hold'; end if;
  v_log := v_log || ' 6:ok';

  -- 7. SUNDAY: the same couch is still free and can be held
  if not public.hold_seat_night(v_seat, v_n2, 'step9-test-b') then raise exception 'TEST 7 FAILED: Sunday blocked by Saturday'; end if;
  v_log := v_log || ' 7:ok';

  -- 8. the per-night map agrees: taken on Saturday, taken on Sunday (by b), and
  --    a third night-free check: after releasing b, Sunday shows it free again
  v_st := public.get_event_seat_status_night(v_ev, v_n1);
  if not exists (select 1 from json_array_elements(v_st -> 'taken') t where t ->> 'id' = v_seat::text) then
    raise exception 'TEST 8 FAILED: Saturday map shows VIP 09 free';
  end if;
  perform public.release_seat_hold(v_seat, 'step9-test-b');
  v_st := public.get_event_seat_status_night(v_ev, v_n2);
  if exists (select 1 from json_array_elements(v_st -> 'taken') t where t ->> 'id' = v_seat::text) then
    raise exception 'TEST 8 FAILED: Sunday map still shows VIP 09 taken';
  end if;
  v_log := v_log || ' 8:ok';

  raise exception 'ALL 8 CHECKS PASSED (rolled back):%', v_log;
end
$test$;
