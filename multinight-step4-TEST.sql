-- STEP 4 TEST — one atomic DO block on the HIDDEN event "PICC - Seat Map
-- Example" (2,414 free seats, 0 real tickets). It runs ONE purchase scenario
-- twice: first through the CURRENT (old) functions, then -- after applying
-- step 4's exact changes -- through the NEW ones. It requires:
--   (a) both runs give IDENTICAL results, and
--   (b) every result is the CORRECT one.
-- The scenario deliberately hits every ON CONFLICT line, including the
-- "seat already held by someone else" path, which is the one that would raise
-- 42P10 if the repoint were wrong. RAISES at the end so ALL of it rolls back.
-- Success = 'ALL CHECKS PASSED (rolled back)'.
do $test$
declare
  v_picc  uuid := '9650bdf7-3dce-4faf-a407-e6ade364a264';
  v_sec   uuid := '290007f0-8d13-4e77-a4e7-5cc42f169d8a';   -- Section H
  v_tier  uuid := 'c0953be0-0dd1-4934-9ba5-7b617978e9c6';   -- General B
  v_a uuid; v_b uuid; v_c uuid;
  v_t1 uuid; v_t2 uuid; v_t3 uuid;
  v_old jsonb; v_new jsonb; v_log text := '';
begin
  perform set_config('lock_timeout', '3s', true);

  -- ── the same pre-checks the DEPLOY file makes ──
  if md5(pg_get_functiondef('public.hold_seat(uuid,text,uuid)'::regprocedure)) <> '0f060c7f77edaf63193b3aa6d3340249'
  or md5(pg_get_functiondef('public.hold_best_available(uuid,uuid,uuid,integer,text,uuid,boolean,uuid[])'::regprocedure)) <> '9c83d23eb369dbe418b0bb41db674ca5'
  or md5(pg_get_functiondef('public.assign_seats_to_intent(uuid,uuid,integer,uuid[])'::regprocedure)) <> 'd01edad79706c2924cd8b71c6e7a7c3f'
  or md5(pg_get_functiondef('public.assign_seats_to_intent(uuid,uuid,integer,uuid[],text,uuid)'::regprocedure)) <> 'd02748f20bfd7f1ff1db0fe23fee9d8c' then
    raise exception 'TEST ABORTED: prod functions differ from the backup';
  end if;

  -- fixtures: 3 free seats in Section H priced as General B, 3 clean pool tickets
  select s.id into v_a from seats s join event_sections sec on sec.id=s.section_id
   where s.section_id=v_sec and s.status='available'
     and coalesce(s.tier_id, nullif(sec.row_tier_overrides->>s.row_label,'')::uuid, sec.tier_id)=v_tier
   order by s.id limit 1 offset 0;
  select s.id into v_b from seats s join event_sections sec on sec.id=s.section_id
   where s.section_id=v_sec and s.status='available'
     and coalesce(s.tier_id, nullif(sec.row_tier_overrides->>s.row_label,'')::uuid, sec.tier_id)=v_tier
   order by s.id limit 1 offset 1;
  select s.id into v_c from seats s join event_sections sec on sec.id=s.section_id
   where s.section_id=v_sec and s.status='available'
     and coalesce(s.tier_id, nullif(sec.row_tier_overrides->>s.row_label,'')::uuid, sec.tier_id)=v_tier
   order by s.id limit 1 offset 2;
  select id into v_t1 from tickets where event_id=v_picc and status='available' and seat_id is null and purchase_intent_id is null order by id limit 1 offset 0;
  select id into v_t2 from tickets where event_id=v_picc and status='available' and seat_id is null and purchase_intent_id is null order by id limit 1 offset 1;
  select id into v_t3 from tickets where event_id=v_picc and status='available' and seat_id is null and purchase_intent_id is null order by id limit 1 offset 2;
  if v_c is null or v_t3 is null then raise exception 'TEST SETUP FAILED: fixtures not found'; end if;

  -- ── the scenario, written ONCE and run twice ──
  create function pg_temp.step4_scenario(p_event uuid, p_sec uuid, p_tier uuid,
      a uuid, b uuid, c uuid, t1 uuid, t2 uuid, t3 uuid)
  returns jsonb language plpgsql as $sc$
  declare
    r jsonb := '{}'; v_i1 uuid; v_i2 uuid; v_i3 uuid; v_bool boolean; v_j jsonb; v_res json;
  begin
    -- hold_seat: first hold, someone else's attempt (THE conflict path), own re-hold
    r := r || jsonb_build_object('h1_first_hold',      public.hold_seat(a, 's4-x'));
    r := r || jsonb_build_object('h2_other_session',   public.hold_seat(a, 's4-y'));
    r := r || jsonb_build_object('h3_own_rehold',      public.hold_seat(a, 's4-x'));

    -- hold_best_available: two seats, avoiding a/b/c; then again (replaces its own auto holds)
    v_j := public.hold_best_available(p_event, p_sec, p_tier, 2, 's4-z', null, false, array[a,b,c]);
    r := r || jsonb_build_object('b1_ok', v_j->'ok', 'b1_code', v_j->'code',
              'b1_seats', (select jsonb_agg(e->'seat_id' order by e->>'seat_id') from jsonb_array_elements(v_j->'seats') e));
    v_j := public.hold_best_available(p_event, p_sec, p_tier, 2, 's4-z', null, false, array[a,b,c]);
    r := r || jsonb_build_object('b2_ok', v_j->'ok',
              'b2_seats', (select jsonb_agg(e->'seat_id' order by e->>'seat_id') from jsonb_array_elements(v_j->'seats') e));

    -- assign_seats_to_intent (6-arg, the real checkout path): buyer holds b, checks out
    insert into purchase_intents (event_id, quantity, unit_price, subtotal, platform_fee, total_amount, expires_at, status, guest_name, guest_email)
      values (p_event, 1, 0,0,0,0, now()+interval '15 min', 'pending', 'Step4 Test', 'step4-test@hanghut.internal') returning id into v_i1;
    update tickets set purchase_intent_id = v_i1, status = 'reserved' where id = t1;
    r := r || jsonb_build_object('a0_buyer_holds_b', public.hold_seat(b, 's4-b'));
    v_res := public.assign_seats_to_intent(v_i1, p_tier, 1, array[b], 's4-b', null);
    r := r || jsonb_build_object('a1_assigned', v_res::jsonb->0->'seat_id');
    v_res := public.assign_seats_to_intent(v_i1, p_tier, 1, array[b], 's4-b', null);   -- replay: must be a no-op
    r := r || jsonb_build_object('a2_replay', v_res::jsonb->0->'seat_id');

    -- legacy 4-arg assign: seat c
    insert into purchase_intents (event_id, quantity, unit_price, subtotal, platform_fee, total_amount, expires_at, status, guest_name, guest_email)
      values (p_event, 1, 0,0,0,0, now()+interval '15 min', 'pending', 'Step4 Test', 'step4-test@hanghut.internal') returning id into v_i2;
    update tickets set purchase_intent_id = v_i2, status = 'reserved' where id = t2;
    v_res := public.assign_seats_to_intent(v_i2, p_tier, 1, array[c]);
    r := r || jsonb_build_object('l1_legacy_assigned', v_res::jsonb->0->'seat_id');

    -- assign a seat someone else holds (a, held by s4-x): must be refused
    insert into purchase_intents (event_id, quantity, unit_price, subtotal, platform_fee, total_amount, expires_at, status, guest_name, guest_email)
      values (p_event, 1, 0,0,0,0, now()+interval '15 min', 'pending', 'Step4 Test', 'step4-test@hanghut.internal') returning id into v_i3;
    update tickets set purchase_intent_id = v_i3, status = 'reserved' where id = t3;
    begin
      -- no buyer session: skip the own-hold check so this reaches the
      -- 'is anyone else holding it' check, which is the one under test
      v_res := public.assign_seats_to_intent(v_i3, p_tier, 1, array[a], null, null);
      r := r || jsonb_build_object('x1_taken_seat', 'ACCEPTED');
    exception when others then
      r := r || jsonb_build_object('x1_taken_seat', sqlerrm);
    end;

    -- end state: holds per seat never above one, and where the holds landed
    r := r || jsonb_build_object(
      'max_holds_per_seat', (select max(n) from (select count(*) n from seat_holds h join seats s on s.id=h.seat_id where s.event_id=p_event group by h.seat_id) q),
      'holds_on_a', (select jsonb_agg(session_id order by session_id) from seat_holds where seat_id=a),
      'holds_on_b', (select count(*) from seat_holds where seat_id=b),
      'holds_on_c', (select count(*) from seat_holds where seat_id=c));
    return r;
  end
  $sc$;

  -- ── RUN 1: the CURRENT (old) functions, then undo ──
  begin
    v_old := pg_temp.step4_scenario(v_picc, v_sec, v_tier, v_a, v_b, v_c, v_t1, v_t2, v_t3);
    raise exception using errcode = 'P0099', message = 'undo run 1';
  exception when sqlstate 'P0099' then null;
  end;
  v_log := v_log || ' old-run:done';

  -- ── apply step 4 EXACTLY as the DEPLOY file does ──
CREATE OR REPLACE FUNCTION public.hold_seat(p_seat_id uuid, p_session_id text, p_user_id uuid DEFAULT NULL::uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_held boolean;
  v_event_id uuid;
  v_tier_id uuid;
  v_max_per_order integer;
  v_current integer;
BEGIN
  DELETE FROM seat_holds WHERE expires_at < now();

  SELECT s.event_id,
         COALESCE(s.tier_id, NULLIF(sec.row_tier_overrides->>s.row_label, '')::uuid, sec.tier_id)
    INTO v_event_id, v_tier_id
  FROM seats s
  JOIN event_sections sec ON sec.id = s.section_id
  WHERE s.id = p_seat_id AND s.status = 'available';

  IF v_event_id IS NULL THEN
    RETURN false;
  END IF;

  SELECT COALESCE(max_per_order, 10) INTO v_max_per_order
  FROM ticket_tiers WHERE id = v_tier_id;
  v_max_per_order := COALESCE(v_max_per_order, 10);

  SELECT count(*) INTO v_current
  FROM seat_holds h
  JOIN seats s2 ON s2.id = h.seat_id
  WHERE h.session_id = p_session_id
    AND h.expires_at > now()
    AND s2.event_id = v_event_id
    AND h.seat_id <> p_seat_id;

  IF v_current >= v_max_per_order THEN
    RETURN false;
  END IF;

  INSERT INTO seat_holds (seat_id, session_id, user_id)
  VALUES (p_seat_id, p_session_id, p_user_id)
  ON CONFLICT (seat_id, occurrence_id) DO NOTHING;

  SELECT EXISTS (
    SELECT 1 FROM seat_holds
    WHERE seat_id = p_seat_id AND session_id = p_session_id
  ) INTO v_held;

  RETURN v_held;
END;
$function$;

CREATE OR REPLACE FUNCTION public.hold_best_available(p_event_id uuid, p_section_id uuid, p_tier_id uuid, p_quantity integer, p_session_id text, p_user_id uuid DEFAULT NULL::uuid, p_allow_split boolean DEFAULT false, p_exclude uuid[] DEFAULT NULL::uuid[])
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_sec          record;
  v_tier         record;
  v_event        record;
  v_cap          int;
  v_held_other   int;
  v_res          jsonb;
  v_ids          uuid[];
  v_expires      timestamptz;
  v_now          timestamptz := now();
BEGIN
  IF p_session_id IS NULL OR p_session_id = '' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SESSION_REQUIRED');
  END IF;

  DELETE FROM seat_holds WHERE expires_at < v_now;

  SELECT id, event_id, is_active, tier_id INTO v_sec FROM event_sections WHERE id = p_section_id;
  IF v_sec.id IS NULL OR v_sec.event_id <> p_event_id OR v_sec.is_active IS DISTINCT FROM true THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SECTION_NOT_FOUND');
  END IF;

  SELECT seat_selection_mode, avoid_orphan_seats, max_seats_per_order, status
    INTO v_event FROM events WHERE id = p_event_id;
  IF v_event.status NOT IN ('active', 'hidden') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'EVENT_NOT_ON_SALE');
  END IF;
  IF v_event.seat_selection_mode = 'pick' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'AUTO_DISABLED');
  END IF;

  SELECT id, is_active, sales_start, sales_end, max_per_order INTO v_tier
    FROM ticket_tiers WHERE id = p_tier_id AND event_id = p_event_id;
  IF v_tier.id IS NULL
     OR v_tier.is_active IS FALSE
     OR (v_tier.sales_start IS NOT NULL AND v_tier.sales_start > v_now)
     OR (v_tier.sales_end   IS NOT NULL AND v_tier.sales_end   < v_now) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SECTION_NOT_ON_SALE');
  END IF;

  v_cap := LEAST(COALESCE(v_event.max_seats_per_order, 10), COALESCE(v_tier.max_per_order, 10));
  SELECT count(*) INTO v_held_other
  FROM seat_holds h JOIN seats s ON s.id = h.seat_id
  WHERE h.session_id = p_session_id AND h.expires_at > v_now
    AND s.event_id = p_event_id AND h.origin <> 'auto';
  IF p_quantity < 1 OR p_quantity > v_cap - v_held_other THEN
    RETURN jsonb_build_object('ok', false, 'code', 'MAX_PER_ORDER', 'max', GREATEST(v_cap - v_held_other, 0));
  END IF;

  DELETE FROM seat_holds h USING seats s
  WHERE s.id = h.seat_id AND h.session_id = p_session_id AND h.origin = 'auto' AND s.event_id = p_event_id;

  v_res := pick_best_available(p_section_id, p_tier_id, p_quantity, p_session_id, p_exclude,
                               v_event.avoid_orphan_seats, p_allow_split, true);
  IF NOT (v_res->>'ok')::boolean THEN
    RETURN v_res;
  END IF;

  SELECT array_agg((e->>'seat_id')::uuid) INTO v_ids FROM jsonb_array_elements(v_res->'seats') e;
  v_expires := v_now + interval '12 minutes';

  INSERT INTO seat_holds (seat_id, session_id, user_id, expires_at, origin)
  SELECT unnest(v_ids), p_session_id, p_user_id, v_expires, 'auto'
  ON CONFLICT (seat_id, occurrence_id) DO NOTHING;

  IF (SELECT count(*) FROM seat_holds WHERE session_id = p_session_id AND seat_id = ANY(v_ids)) <> p_quantity THEN
    DELETE FROM seat_holds WHERE session_id = p_session_id AND seat_id = ANY(v_ids);
    RETURN jsonb_build_object('ok', false, 'code', 'NOT_ENOUGH');
  END IF;

  RETURN v_res || jsonb_build_object('expires_at', v_expires, 'section_id', p_section_id, 'tier_id', p_tier_id);
END;
$function$;

CREATE OR REPLACE FUNCTION public.assign_seats_to_intent(p_intent_id uuid, p_tier_id uuid, p_quantity integer, p_seat_ids uuid[] DEFAULT NULL::uuid[])
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
AS $function$
DECLARE
  v_event_id uuid;
  v_candidates RECORD;
  v_chosen uuid[];
  v_run uuid[];
  v_best_run uuid[];
  v_prev_section uuid;
  v_prev_row text;
  v_prev_num integer;
  v_held integer;
  v_result json;
BEGIN
  SELECT event_id INTO v_event_id FROM purchase_intents WHERE id = p_intent_id;
  IF v_event_id IS NULL THEN
    RAISE EXCEPTION 'INTENT_NOT_FOUND';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM seats s
    JOIN event_sections sec ON sec.id = s.section_id
    WHERE s.event_id = v_event_id
      AND COALESCE(s.tier_id, NULLIF(sec.row_tier_overrides->>s.row_label, '')::uuid, sec.tier_id) = p_tier_id
  ) THEN
    RETURN NULL;
  END IF;

  IF p_seat_ids IS NOT NULL AND array_length(p_seat_ids, 1) > 0 THEN
    IF array_length(p_seat_ids, 1) != p_quantity THEN
      RAISE EXCEPTION 'SEAT_COUNT_MISMATCH';
    END IF;

    WITH locked AS (
      SELECT s.id
      FROM seats s
      JOIN event_sections sec ON sec.id = s.section_id
      WHERE s.id = ANY(p_seat_ids)
        AND s.event_id = v_event_id
        AND s.status = 'available'
        AND COALESCE(s.tier_id, NULLIF(sec.row_tier_overrides->>s.row_label, '')::uuid, sec.tier_id) = p_tier_id
        AND NOT EXISTS (
          SELECT 1 FROM seat_holds h
          WHERE h.seat_id = s.id AND h.expires_at > now()
            AND h.session_id != p_intent_id::text
        )
      FOR UPDATE OF s SKIP LOCKED
    )
    SELECT array_agg(id) INTO v_chosen FROM locked;

    IF v_chosen IS NULL OR array_length(v_chosen, 1) != p_quantity THEN
      RAISE EXCEPTION 'SEATS_UNAVAILABLE';
    END IF;
  ELSE
    v_run := '{}';
    v_best_run := NULL;
    v_prev_section := NULL;
    v_prev_row := NULL;
    v_prev_num := NULL;
    v_chosen := '{}';

    FOR v_candidates IN
      SELECT s.id, s.section_id, s.row_label, s.seat_number
      FROM seats s
      JOIN event_sections sec ON sec.id = s.section_id
      WHERE s.event_id = v_event_id
        AND s.status = 'available'
        AND COALESCE(s.tier_id, NULLIF(sec.row_tier_overrides->>s.row_label, '')::uuid, sec.tier_id) = p_tier_id
        AND NOT EXISTS (
          SELECT 1 FROM seat_holds h
          WHERE h.seat_id = s.id AND h.expires_at > now()
        )
      ORDER BY sec.sort_order, s.row_label, s.seat_number
      FOR UPDATE OF s SKIP LOCKED
    LOOP
      IF v_prev_section IS DISTINCT FROM v_candidates.section_id
         OR v_prev_row IS DISTINCT FROM v_candidates.row_label
         OR v_candidates.seat_number != v_prev_num + 1 THEN
        v_run := '{}';
      END IF;
      v_run := v_run || v_candidates.id;
      v_prev_section := v_candidates.section_id;
      v_prev_row := v_candidates.row_label;
      v_prev_num := v_candidates.seat_number;

      IF v_best_run IS NULL AND array_length(v_run, 1) >= p_quantity THEN
        v_best_run := v_run[(array_length(v_run,1) - p_quantity + 1) : array_length(v_run,1)];
      END IF;

      IF array_length(v_chosen, 1) IS NULL OR array_length(v_chosen, 1) < p_quantity THEN
        v_chosen := v_chosen || v_candidates.id;
      END IF;
    END LOOP;

    IF v_best_run IS NOT NULL THEN
      v_chosen := v_best_run;
    ELSIF v_chosen IS NULL OR array_length(v_chosen, 1) < p_quantity THEN
      RAISE EXCEPTION 'SEATS_UNAVAILABLE';
    ELSE
      v_chosen := v_chosen[1:p_quantity];
    END IF;
  END IF;

  INSERT INTO seat_holds (seat_id, session_id, user_id, expires_at)
  SELECT unnest(v_chosen), p_intent_id::text,
         (SELECT user_id FROM purchase_intents WHERE id = p_intent_id),
         now() + interval '18 minutes'
  ON CONFLICT (seat_id, occurrence_id) DO NOTHING;

  SELECT count(*) INTO v_held FROM seat_holds
  WHERE session_id = p_intent_id::text AND seat_id = ANY(v_chosen);

  IF v_held != p_quantity THEN
    DELETE FROM seat_holds WHERE session_id = p_intent_id::text;
    RAISE EXCEPTION 'SEATS_UNAVAILABLE';
  END IF;

  WITH ordered_tickets AS (
    SELECT id, row_number() OVER (ORDER BY created_at, id) AS rn
    FROM tickets
    WHERE purchase_intent_id = p_intent_id AND status = 'reserved'
  ),
  ordered_seats AS (
    SELECT s.id AS seat_id,
           jsonb_build_object(
             'section', sec.label,
             'row', s.row_label,
             'seat', s.seat_number,
             'label', s.label
           ) AS info,
           row_number() OVER (ORDER BY sec.sort_order, s.row_label, s.seat_number) AS rn
    FROM seats s
    JOIN event_sections sec ON sec.id = s.section_id
    WHERE s.id = ANY(v_chosen)
  )
  UPDATE tickets t
  SET seat_id = os.seat_id, seat_info = os.info
  FROM ordered_tickets ot
  JOIN ordered_seats os ON os.rn = ot.rn
  WHERE t.id = ot.id;

  SELECT json_agg(jsonb_build_object(
    'seat_id', s.id,
    'section', sec.label,
    'row', s.row_label,
    'seat', s.seat_number,
    'label', s.label
  ) ORDER BY sec.sort_order, s.row_label, s.seat_number)
  INTO v_result
  FROM seats s
  JOIN event_sections sec ON sec.id = s.section_id
  WHERE s.id = ANY(v_chosen);

  RETURN v_result;
END;
$function$;

CREATE OR REPLACE FUNCTION public.assign_seats_to_intent(p_intent_id uuid, p_tier_id uuid, p_quantity integer, p_seat_ids uuid[], p_session_id text, p_section_id uuid DEFAULT NULL::uuid)
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_event_id uuid;
  v_chosen uuid[];
  v_held integer;
  v_own_live integer;
  v_result json;
  v_avoid boolean;
  v_pick jsonb;
  v_sec record;
  -- NEW: idempotency bookkeeping
  v_need integer;
  v_seatless integer;
  v_already uuid[];
  v_want uuid[];
BEGIN
  SELECT event_id INTO v_event_id FROM purchase_intents WHERE id = p_intent_id;
  IF v_event_id IS NULL THEN
    RAISE EXCEPTION 'INTENT_NOT_FOUND';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM seats s
    JOIN event_sections sec ON sec.id = s.section_id
    WHERE s.event_id = v_event_id
      AND COALESCE(s.tier_id, NULLIF(sec.row_tier_overrides->>s.row_label, '')::uuid, sec.tier_id) = p_tier_id
  ) THEN
    RETURN NULL;
  END IF;

  -- ── IDEMPOTENCY GATE ──────────────────────────────────────────────────────
  -- Lock this intent's tickets first, so two concurrent runs cannot both read
  -- "nothing assigned yet". The second waits, then sees the first one's work.
  PERFORM 1 FROM tickets
   WHERE purchase_intent_id = p_intent_id
     AND status NOT IN ('cancelled','refunded')
   FOR UPDATE;

  -- v_already looks at EVERY live ticket on this order, not just the reserved
  -- ones. This is the subtle part. In the Hex Fest replay, run 1's ticket had
  -- already left 'reserved' by the time run 2 looked -- so a reserved-only
  -- scan would have reported "this order holds no seats" and handed out seat
  -- 11 a second time. Counting all live statuses is what actually makes the
  -- replay a no-op.
  --
  SELECT count(*) FILTER (WHERE status = 'reserved' AND seat_id IS NULL),
         array_remove(array_agg(seat_id), NULL)
    INTO v_seatless, v_already
  FROM tickets
  WHERE purchase_intent_id = p_intent_id
    AND status NOT IN ('cancelled','refunded');

  v_already := COALESCE(v_already, '{}'::uuid[]);

  -- v_need is what this CALL still has to do: the seats it asked for, minus
  -- the ones the order already holds.
  --
  -- It is deliberately NOT "every seatless ticket on the order". A mixed
  -- GA-plus-seated order has reserved tickets that are never meant to get a
  -- seat, and counting those would refuse a perfectly good checkout. It is
  -- also not p_quantity alone -- that is the old behaviour, and the bug.
  --
  --   first run        v_already = 0          -> v_need = p_quantity (unchanged)
  --   full re-run      v_already = p_quantity -> v_need = 0, no-op
  --   partial re-run   v_already = 1 of 2     -> v_need = 1, asks for the gap
  v_need := GREATEST(0, p_quantity - COALESCE(array_length(v_already, 1), 0));

  -- Cannot write more seats than there are tickets to put them on.
  IF v_need > v_seatless THEN
    RAISE EXCEPTION 'SEAT_COUNT_MISMATCH';
  END IF;

  -- Already done. Hand back what this order owns and touch nothing.
  IF v_need = 0 THEN
    SELECT json_agg(jsonb_build_object(
      'seat_id', s.id, 'section', sec.label, 'row', s.row_label,
      'seat', s.seat_number, 'label', s.label
    ) ORDER BY sec.sort_order, natsort_key(s.row_label), s.seat_number)
    INTO v_result
    FROM tickets t
    JOIN seats s ON s.id = t.seat_id
    JOIN event_sections sec ON sec.id = s.section_id
    WHERE t.purchase_intent_id = p_intent_id
      AND t.status NOT IN ('cancelled','refunded');
    RETURN v_result;
  END IF;
  -- ──────────────────────────────────────────────────────────────────────────

  IF p_seat_ids IS NOT NULL AND array_length(p_seat_ids, 1) > 0 THEN
    IF array_length(p_seat_ids, 1) != p_quantity THEN
      RAISE EXCEPTION 'SEAT_COUNT_MISMATCH';
    END IF;

    -- Ask only for the seats this order does not already hold. On a first run
    -- v_already is empty and v_want = p_seat_ids exactly.
    SELECT array_agg(x) INTO v_want
    FROM (SELECT unnest(p_seat_ids) EXCEPT SELECT unnest(v_already)) q(x);
    v_want := COALESCE(v_want, '{}'::uuid[]);

    IF COALESCE(array_length(v_want, 1), 0) <> v_need THEN
      -- The caller's seat list and the tickets still needing one disagree.
      -- Refusing is correct: guessing which seat belongs to which ticket is
      -- exactly how the Hex Fest duplicate was made.
      RAISE EXCEPTION 'SEAT_COUNT_MISMATCH';
    END IF;

    IF p_session_id IS NOT NULL AND p_session_id <> '' THEN
      SELECT count(*) INTO v_own_live
      FROM seat_holds h
      WHERE h.seat_id = ANY(v_want)
        AND h.session_id = p_session_id
        AND h.expires_at > now() - interval '30 seconds';

      IF v_own_live <> array_length(v_want, 1) THEN
        RAISE EXCEPTION 'SEATS_EXPIRED';
      END IF;
    END IF;

    WITH locked AS (
      SELECT s.id
      FROM seats s
      JOIN event_sections sec ON sec.id = s.section_id
      WHERE s.id = ANY(v_want)
        AND s.event_id = v_event_id
        AND s.status = 'available'
        AND COALESCE(s.tier_id, NULLIF(sec.row_tier_overrides->>s.row_label, '')::uuid, sec.tier_id) = p_tier_id
        -- NEW: a seat already carried by a live ticket is not free, whatever
        -- seats.status says. seats.status is not flipped until
        -- book_seats_for_intent, which is the window Hex Fest fell through.
        -- 'pending_approval' is in the list because an approval event with a
        -- seat map parks a seat on a ticket that is not sold yet but is also
        -- not free -- see the note on the Phase 1 index at the bottom.
        AND NOT EXISTS (
          SELECT 1 FROM tickets x
          WHERE x.seat_id = s.id
            AND x.status IN ('valid','used','approved','pending_approval','reserved')
        )
        AND NOT EXISTS (
          SELECT 1 FROM seat_holds h
          WHERE h.seat_id = s.id AND h.expires_at > now() - interval '30 seconds'
            AND h.session_id != p_intent_id::text
            AND (p_session_id IS NULL OR h.session_id != p_session_id)
        )
      FOR UPDATE OF s SKIP LOCKED
    )
    SELECT array_agg(id) INTO v_chosen FROM locked;

    IF v_chosen IS NULL OR array_length(v_chosen, 1) != v_need THEN
      RAISE EXCEPTION 'SEATS_UNAVAILABLE';
    END IF;
  ELSE
    SELECT avoid_orphan_seats INTO v_avoid FROM events WHERE id = v_event_id;
    v_pick := NULL;
    FOR v_sec IN
      SELECT sec.id FROM event_sections sec
      WHERE sec.event_id = v_event_id AND sec.is_active
        AND (p_section_id IS NULL OR sec.id = p_section_id)
      ORDER BY sec.sort_order, sec.created_at
    LOOP
      -- v_need, not p_quantity: on a re-run we want only the missing seats.
      v_pick := pick_best_available(v_sec.id, p_tier_id, v_need, p_session_id, NULL, COALESCE(v_avoid, true), true, true);
      EXIT WHEN (v_pick->>'ok')::boolean;
    END LOOP;
    IF v_pick IS NULL OR NOT (v_pick->>'ok')::boolean THEN
      RAISE EXCEPTION 'SEATS_UNAVAILABLE';
    END IF;
    SELECT array_agg((e->>'seat_id')::uuid) INTO v_chosen FROM jsonb_array_elements(v_pick->'seats') e;

    -- Belt and braces: pick_best_available must never return a seat this order
    -- already holds, nor one a live ticket holds. If it does, refuse rather
    -- than write a duplicate and let the Phase 1 index catch it at the UPDATE.
    IF EXISTS (
      SELECT 1 FROM unnest(v_chosen) c(id)
      WHERE c.id = ANY(v_already)
         OR EXISTS (SELECT 1 FROM tickets x
                    WHERE x.seat_id = c.id
                      AND x.status IN ('valid','used','approved','pending_approval','reserved'))
    ) THEN
      RAISE EXCEPTION 'SEATS_UNAVAILABLE';
    END IF;
  END IF;

  IF p_session_id IS NOT NULL AND p_session_id <> '' THEN
    DELETE FROM seat_holds
    WHERE seat_id = ANY(v_chosen) AND session_id = p_session_id;
  END IF;

  INSERT INTO seat_holds (seat_id, session_id, user_id, expires_at, origin)
  SELECT unnest(v_chosen), p_intent_id::text,
         (SELECT user_id FROM purchase_intents WHERE id = p_intent_id),
         now() + interval '18 minutes',
         CASE WHEN p_seat_ids IS NOT NULL AND array_length(p_seat_ids, 1) > 0 THEN 'pick' ELSE 'auto' END
  ON CONFLICT (seat_id, occurrence_id) DO NOTHING;

  SELECT count(*) INTO v_held FROM seat_holds
  WHERE session_id = p_intent_id::text AND seat_id = ANY(v_chosen);

  -- Compared to what we chose, not to p_quantity: on a partial re-run those
  -- differ, and comparing to p_quantity would wipe the order's holds.
  IF v_held != array_length(v_chosen, 1) THEN
    DELETE FROM seat_holds WHERE session_id = p_intent_id::text;
    RAISE EXCEPTION 'SEATS_UNAVAILABLE';
  END IF;

  WITH ordered_tickets AS (
    SELECT id, row_number() OVER (ORDER BY created_at, id) AS rn
    FROM tickets
    WHERE purchase_intent_id = p_intent_id
      AND status = 'reserved'
      AND seat_id IS NULL          -- NEW: never re-point a seated ticket
  ),
  ordered_seats AS (
    SELECT s.id AS seat_id,
           jsonb_build_object(
             'section', sec.label,
             'row', s.row_label,
             'seat', s.seat_number,
             'label', s.label
           ) AS info,
           row_number() OVER (ORDER BY sec.sort_order, natsort_key(s.row_label), s.seat_number) AS rn
    FROM seats s
    JOIN event_sections sec ON sec.id = s.section_id
    WHERE s.id = ANY(v_chosen)
  )
  UPDATE tickets t
  SET seat_id = os.seat_id, seat_info = os.info
  FROM ordered_tickets ot
  JOIN ordered_seats os ON os.rn = ot.rn
  WHERE t.id = ot.id;

  -- Read back from tickets so a re-run returns the whole order's seats, not
  -- just the ones added on this pass.
  SELECT json_agg(jsonb_build_object(
    'seat_id', s.id,
    'section', sec.label,
    'row', s.row_label,
    'seat', s.seat_number,
    'label', s.label
  ) ORDER BY sec.sort_order, natsort_key(s.row_label), s.seat_number)
  INTO v_result
  FROM tickets t
  JOIN seats s ON s.id = t.seat_id
  JOIN event_sections sec ON sec.id = s.section_id
  WHERE t.purchase_intent_id = p_intent_id
    AND t.status NOT IN ('cancelled','refunded');

  RETURN v_result;
END;
$function$;

  alter table public.seat_holds drop constraint seat_holds_seat_id_key;

  if exists (select 1 from pg_proc p where p.pronamespace='public'::regnamespace
             and p.proname in ('hold_seat','hold_best_available','assign_seats_to_intent')
             and (p.prosrc like '%ON CONFLICT (seat_id) DO%'
                  or p.prosrc not like '%ON CONFLICT (seat_id, occurrence_id) DO NOTHING%')) then
    raise exception 'TEST FAILED: a function was not repointed';
  end if;
  v_log := v_log || ' step4-applied';

  -- ── RUN 2: the NEW functions, same scenario ──
  v_new := pg_temp.step4_scenario(v_picc, v_sec, v_tier, v_a, v_b, v_c, v_t1, v_t2, v_t3);
  v_log := v_log || ' new-run:done';

  -- (a) IDENTICAL
  if v_old is distinct from v_new then
    raise exception 'TEST FAILED: old and new differ. OLD=% NEW=%', v_old, v_new;
  end if;
  v_log := v_log || ' identical:ok';

  -- (b) CORRECT
  if (v_new->>'h1_first_hold')::boolean is not true  then raise exception 'TEST FAILED h1: %', v_new; end if;
  if (v_new->>'h2_other_session')::boolean is not false then raise exception 'TEST FAILED h2 (another session got a held seat): %', v_new; end if;
  if (v_new->>'h3_own_rehold')::boolean is not true  then raise exception 'TEST FAILED h3: %', v_new; end if;
  if (v_new->>'b1_ok')::boolean is not true or jsonb_array_length(v_new->'b1_seats') <> 2 then raise exception 'TEST FAILED b1: %', v_new; end if;
  if (v_new->>'b2_ok')::boolean is not true then raise exception 'TEST FAILED b2: %', v_new; end if;
  if (v_new->>'a1_assigned') is distinct from v_b::text then raise exception 'TEST FAILED a1: %', v_new; end if;
  if (v_new->>'a2_replay')   is distinct from v_b::text then raise exception 'TEST FAILED a2: %', v_new; end if;
  if (v_new->>'l1_legacy_assigned') is distinct from v_c::text then raise exception 'TEST FAILED l1: %', v_new; end if;
  if (v_new->>'x1_taken_seat') not like '%SEATS_UNAVAILABLE%' then raise exception 'TEST FAILED x1 (held seat was assignable): %', v_new; end if;
  if (v_new->>'max_holds_per_seat')::int <> 1 then raise exception 'TEST FAILED: a seat ended with two holds: %', v_new; end if;
  v_log := v_log || ' correct:ok';

  raise exception 'ALL CHECKS PASSED (rolled back):% | results=%', v_log, v_new;
end
$test$;
