-- ============================================================================
-- MULTI-NIGHT SEATS — STEP 9: CHROME DINAGYANG GOES TWO-NIGHT
-- Event e9c85386-110e-4f8c-97f4-4b829c9b24ad (hidden, 0 orders when written).
--
-- 1. Two nights (Manila time):
--      Sat 23 Jan 2027, 7:00 PM  ->  Sun 24 Jan, 5:00 AM
--      Sun 24 Jan 2027, 7:00 PM  ->  Mon 25 Jan, 5:00 AM
--    (= the event's own start/end, split per night.)
-- 2. Furniture tiers doubled: every table/couch can now sell once PER NIGHT, and
--    the tier total is the sold-out ceiling across BOTH nights.
--      COCKTAIL TABLE 12 -> 24   VVIP COUCH 6 -> 12
--      VIP COUCH      20 -> 40   VIP COCKTAIL 22 -> 44
--    The 3 general admission tiers are NOT touched (GA is not per night).
-- 3. VIP 09 seats 12 people (was 8), in the live section AND the saved map, so
--    re-opening the seat map editor does not put it back to 8.
--
-- Guarded: every number above is checked before anything changes; any
-- surprise (an order already placed, a total already changed) stops it whole.
-- ============================================================================

begin;
set local lock_timeout = '3s';

do $go$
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
$go$;

commit;

-- ============================================================================
-- ROLLBACK (only while Chrome has NO orders):
-- begin;
-- delete from event_occurrences where event_id = 'e9c85386-110e-4f8c-97f4-4b829c9b24ad';
-- update ticket_tiers set quantity_total = quantity_total / 2
--  where id in ('8e3847ed-c59c-4f7e-aee7-6f4436084174','48de9d7e-f4f5-40c1-8274-8334b616e216',
--               'cd27d55e-fce7-4816-a234-835e74cc49eb','1a34a731-8397-4204-9321-897d1870ae76');
-- commit;
-- (VIP 09 at 12 is Chrome's real answer; leave it.)
-- ============================================================================
