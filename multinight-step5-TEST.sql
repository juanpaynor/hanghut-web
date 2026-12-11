-- STEP 5 TEST — one atomic DO block on the HIDDEN event "PICC - Seat Map
-- Example". Creates the six night functions (exact deploy text), gives PICC two
-- nights, and walks a real two-night sale end to end. Also proves TRESPASSING's
-- seat map output is byte-identical before and after. RAISES at the end so
-- everything rolls back. Success = 'ALL 16 CHECKS PASSED (rolled back)'.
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

  -- TRESPASSING's seat map, BEFORE anything is created
  v_tres_before := public.get_event_seat_status(v_tres)::text;

  -- ── create the six functions EXACTLY as the deploy file does ──
CREATE FUNCTION public.section_blocks_night(p_section_id uuid, p_occurrence_id uuid)
 RETURNS TABLE(tier_id uuid, available_count bigint, largest_block bigint)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  WITH base AS (
    SELECT s.id, s.row_label, s.seat_number, s.x, s.y,
           COALESCE(s.tier_id, NULLIF(sec.row_tier_overrides->>s.row_label, '')::uuid, sec.tier_id) AS tier_id,
           -- NIGHT: free on THIS night = not disabled, not held for this night,
           -- and no live ticket for this night. seats.status is never flipped by a
           -- night sale (step 2), so the ticket is the only record of it.
           (s.status = 'available' AND NOT EXISTS (
              SELECT 1 FROM seat_holds h WHERE h.seat_id = s.id AND h.expires_at > now()
                AND h.occurrence_id = p_occurrence_id)
            AND NOT EXISTS (
              SELECT 1 FROM tickets x WHERE x.seat_id = s.id AND x.occurrence_id = p_occurrence_id
                AND x.status IN ('valid','used','approved','pending_approval','reserved'))) AS cand
    FROM seats s JOIN event_sections sec ON sec.id = s.section_id
    WHERE s.section_id = p_section_id
  ),
  dist AS (
    SELECT *, sqrt((x - lag(x) OVER w)^2 + (y - lag(y) OVER w)^2) AS d,
           lag(seat_number) OVER w AS prev_n, lag(row_label) OVER w AS prev_r,
           lag(tier_id) OVER w AS prev_t
    FROM base WINDOW w AS (ORDER BY natsort_key(row_label), seat_number)
  ),
  thr AS (SELECT COALESCE(percentile_cont(0.5) WITHIN GROUP (ORDER BY d), 0) * 1.8 AS t FROM dist WHERE d IS NOT NULL),
  grp AS (
    SELECT dist.*, sum(CASE WHEN prev_r IS DISTINCT FROM row_label OR seat_number <> prev_n + 1
                             OR d > (SELECT t FROM thr) OR prev_t IS DISTINCT FROM tier_id OR NOT cand
                            THEN 1 ELSE 0 END) OVER (ORDER BY natsort_key(row_label), seat_number) AS g
    FROM dist
  ),
  runs AS (SELECT tier_id, count(*) AS len FROM grp WHERE cand GROUP BY tier_id, g)
  SELECT b.tier_id, count(*) FILTER (WHERE b.cand), COALESCE((SELECT max(len) FROM runs r WHERE r.tier_id = b.tier_id), 0)
  FROM base b GROUP BY b.tier_id;
$function$;

CREATE FUNCTION public.pick_best_available_night(p_occurrence_id uuid, p_section_id uuid, p_tier_id uuid, p_quantity integer, p_own_session text DEFAULT NULL::text, p_exclude uuid[] DEFAULT NULL::uuid[], p_avoid_orphan boolean DEFAULT true, p_allow_split boolean DEFAULT true, p_lock boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_row_order   text;
  v_thr         double precision;
  rec           record;
  v_best        jsonb := NULL;
  v_best_orphan jsonb := NULL;
  v_chosen      uuid[];
  v_half        int;
  v_rest        int;
  v_a           uuid[];
  v_b           uuid[];
BEGIN
  IF p_quantity IS NULL OR p_quantity < 1 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'BAD_QUANTITY');
  END IF;

  SELECT row_order INTO v_row_order FROM event_sections WHERE id = p_section_id;
  IF v_row_order IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SECTION_NOT_FOUND');
  END IF;

  CREATE TEMP TABLE IF NOT EXISTS _bas (
    seat_id uuid, row_label text, seat_number int, x float8, y float8, label text,
    cand boolean, ord int, prow int, pos int, rown int, rowc float8
  ) ON COMMIT DROP;
  TRUNCATE _bas;

  INSERT INTO _bas (seat_id, row_label, seat_number, x, y, label, cand, ord)
  SELECT s.id, s.row_label, s.seat_number, s.x, s.y, s.label,
         ( s.status = 'available'
           AND COALESCE(s.tier_id, NULLIF(sec.row_tier_overrides->>s.row_label, '')::uuid, sec.tier_id) = p_tier_id
           AND (p_exclude IS NULL OR NOT (s.id = ANY(p_exclude)))
           AND NOT EXISTS (
             SELECT 1 FROM seat_holds h
             WHERE h.seat_id = s.id AND h.expires_at > now()
               AND h.occurrence_id = p_occurrence_id          -- NIGHT
               AND (p_own_session IS NULL OR h.session_id <> p_own_session)
           )
           -- NIGHT: sold for this night? (no seats.status flip on a night sale)
           AND NOT EXISTS (
             SELECT 1 FROM tickets x
             WHERE x.seat_id = s.id AND x.occurrence_id = p_occurrence_id
               AND x.status IN ('valid','used','approved','pending_approval','reserved')
           )
         ) AS cand,
         row_number() OVER (ORDER BY natsort_key(s.row_label), s.seat_number)
  FROM seats s
  JOIN event_sections sec ON sec.id = s.section_id
  WHERE s.section_id = p_section_id;

  IF (SELECT count(*) FROM _bas WHERE cand) < p_quantity THEN
    RETURN jsonb_build_object('ok', false, 'code', 'NOT_ENOUGH');
  END IF;

  IF p_lock THEN
    SELECT array_agg(id) INTO v_chosen FROM (
      SELECT s.id FROM seats s WHERE s.id IN (SELECT seat_id FROM _bas WHERE cand)
      FOR UPDATE OF s SKIP LOCKED
    ) locked;
    UPDATE _bas SET cand = false WHERE cand AND NOT (seat_id = ANY(COALESCE(v_chosen, '{}'::uuid[])));
    v_chosen := NULL;
    IF (SELECT count(*) FROM _bas WHERE cand) < p_quantity THEN
      RETURN jsonb_build_object('ok', false, 'code', 'NOT_ENOUGH');
    END IF;
  END IF;

  SELECT COALESCE(percentile_cont(0.5) WITHIN GROUP (ORDER BY d), 0) * 1.8 INTO v_thr
  FROM (
    SELECT sqrt((x - lag(x) OVER w)^2 + (y - lag(y) OVER w)^2) AS d
    FROM _bas WINDOW w AS (PARTITION BY row_label ORDER BY seat_number)
  ) q WHERE d IS NOT NULL;
  IF v_thr <= 0 THEN v_thr := 1e9; END IF;

  UPDATE _bas b SET prow = q.prow
  FROM (
    SELECT seat_id, sum(brk) OVER (ORDER BY ord) AS prow
    FROM (
      SELECT seat_id, ord,
             CASE WHEN lag(row_label) OVER w IS DISTINCT FROM row_label
                    OR seat_number <> lag(seat_number) OVER w + 1
                    OR sqrt((x - lag(x) OVER w)^2 + (y - lag(y) OVER w)^2) > v_thr
                  THEN 1 ELSE 0 END AS brk
      FROM _bas WINDOW w AS (ORDER BY ord)
    ) z
  ) q WHERE q.seat_id = b.seat_id;

  UPDATE _bas b SET pos = q.pos, rown = q.rown, rowc = (q.rown - 1) / 2.0
  FROM (
    SELECT seat_id,
           row_number() OVER (PARTITION BY prow ORDER BY seat_number) - 1 AS pos,
           count(*)     OVER (PARTITION BY prow) AS rown
    FROM _bas
  ) q WHERE q.seat_id = b.seat_id;

  CREATE TEMP TABLE IF NOT EXISTS _rows (prow int, rk int, ncand int) ON COMMIT DROP;
  TRUNCATE _rows;
  INSERT INTO _rows
  SELECT prow,
         row_number() OVER (
           ORDER BY CASE WHEN v_row_order = 'asc' THEN natsort_key(min(row_label)) END ASC,
                    CASE WHEN v_row_order = 'desc' THEN natsort_key(min(row_label)) END DESC,
                    CASE WHEN v_row_order = 'asc' THEN avg(y) END ASC,
                    CASE WHEN v_row_order = 'desc' THEN avg(y) END DESC,
                    min(ord)),
         count(*) FILTER (WHERE cand)
  FROM _bas GROUP BY prow;

  CREATE TEMP TABLE IF NOT EXISTS _runs (prow int, rk int, p0 int, p1 int, len int, rowc float8) ON COMMIT DROP;
  TRUNCATE _runs;
  INSERT INTO _runs
  SELECT b.prow, rw.rk, min(b.pos), max(b.pos), count(*), min(b.rowc)
  FROM (
    SELECT *, pos - row_number() OVER (PARTITION BY prow ORDER BY pos) AS grp
    FROM _bas WHERE cand
  ) b JOIN _rows rw ON rw.prow = b.prow
  GROUP BY b.prow, rw.rk, b.grp;

  FOR rec IN
    SELECT ru.prow, ru.rk, w.start,
           ((w.start - ru.p0) = 1 OR (ru.p1 - (w.start + p_quantity - 1)) = 1) AS orphan,
           abs((w.start + (p_quantity - 1) / 2.0) - ru.rowc) AS dist
    FROM _runs ru
    CROSS JOIN LATERAL generate_series(ru.p0, ru.p1 - p_quantity + 1) AS w(start)
    WHERE ru.len >= p_quantity
    ORDER BY ru.rk, orphan, dist, w.start
  LOOP
    IF v_best IS NULL AND (NOT rec.orphan OR NOT p_avoid_orphan) THEN
      v_best := jsonb_build_object('prow', rec.prow, 'start', rec.start);
      EXIT;
    END IF;
    IF v_best_orphan IS NULL THEN
      v_best_orphan := jsonb_build_object('prow', rec.prow, 'start', rec.start);
    END IF;
  END LOOP;
  IF v_best IS NULL THEN v_best := v_best_orphan; END IF;

  IF v_best IS NOT NULL THEN
    SELECT array_agg(seat_id ORDER BY pos) INTO v_chosen
    FROM _bas WHERE prow = (v_best->>'prow')::int
      AND pos BETWEEN (v_best->>'start')::int AND (v_best->>'start')::int + p_quantity - 1;
    RETURN bas_result(v_chosen, 'row', ARRAY[p_quantity]);
  END IF;

  IF NOT p_allow_split THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SPLIT_REQUIRED',
             'proposal', pick_best_available_night(p_occurrence_id, p_section_id, p_tier_id, p_quantity, p_own_session, p_exclude, p_avoid_orphan, true, false));
  END IF;

  FOR rec IN
    SELECT a.prow, a.rk, a.p0 AS a0, a.p1 AS a1, a.len AS la, b.p0 AS b0, b.p1 AS b1, b.len AS lb
    FROM _runs a JOIN _runs b ON b.prow = a.prow AND b.p0 > a.p0
    WHERE a.len + b.len >= p_quantity
    ORDER BY a.rk, abs(a.len - b.len), a.p0
  LOOP
    v_half := GREATEST(CEIL(p_quantity / 2.0)::int, p_quantity - rec.lb);
    v_half := LEAST(v_half, rec.la);
    v_rest := p_quantity - v_half;
    IF v_rest >= 1 AND v_rest <= rec.lb THEN
      SELECT array_agg(seat_id ORDER BY pos) INTO v_a FROM _bas
       WHERE prow = rec.prow AND pos BETWEEN rec.a0 AND rec.a0 + v_half - 1;
      SELECT array_agg(seat_id ORDER BY pos) INTO v_b FROM _bas
       WHERE prow = rec.prow AND pos BETWEEN rec.b0 AND rec.b0 + v_rest - 1;
      RETURN bas_result(v_a || v_b, 'split_row', ARRAY[v_half, v_rest]);
    END IF;
  END LOOP;

  v_half := CEIL(p_quantity / 2.0)::int; v_rest := p_quantity - v_half;
  IF v_rest >= 1 THEN
    FOR rec IN
      SELECT f.prow AS fp, k.prow AS bp, f.rk,
             GREATEST(f.p0, k.p0) AS p0, LEAST(f.p1, k.p1) AS p1
      FROM _runs f
      JOIN _rows fr ON fr.prow = f.prow
      JOIN _rows kr ON kr.rk = fr.rk + 1
      JOIN _runs k ON k.prow = kr.prow
      WHERE LEAST(f.p1, k.p1) - GREATEST(f.p0, k.p0) + 1 >= v_half
      ORDER BY f.rk, abs(GREATEST(f.p0, k.p0) + (v_half - 1) / 2.0 - f.rowc)
    LOOP
      SELECT array_agg(seat_id ORDER BY pos) INTO v_a FROM _bas
       WHERE prow = rec.fp AND pos BETWEEN rec.p0 AND rec.p0 + v_half - 1;
      SELECT array_agg(seat_id ORDER BY pos) INTO v_b FROM _bas
       WHERE prow = rec.bp AND pos BETWEEN rec.p0 AND rec.p0 + v_rest - 1;
      RETURN bas_result(v_a || v_b, 'stacked', ARRAY[v_half, v_rest]);
    END LOOP;
  END IF;

  SELECT array_agg(seat_id) INTO v_chosen FROM (
    SELECT b.seat_id
    FROM _bas b JOIN _rows rw ON rw.prow = b.prow
    WHERE b.cand
    ORDER BY rw.rk, abs(b.pos - b.rowc), b.pos
    LIMIT p_quantity
  ) q;
  IF v_chosen IS NULL OR array_length(v_chosen, 1) < p_quantity THEN
    RETURN jsonb_build_object('ok', false, 'code', 'NOT_ENOUGH');
  END IF;
  RETURN bas_result(v_chosen, 'scattered', ARRAY[]::int[]);
END;
$function$;

CREATE FUNCTION public.hold_seat_night(p_seat_id uuid, p_occurrence_id uuid, p_session_id text, p_user_id uuid DEFAULT NULL::uuid)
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

  -- NIGHT: must be one of THIS event's nights, and still scheduled.
  IF NOT EXISTS (SELECT 1 FROM event_occurrences o
                 WHERE o.id = p_occurrence_id AND o.event_id = v_event_id
                   AND o.status = 'scheduled') THEN
    RETURN false;
  END IF;

  -- NIGHT: already sold for this night? A night sale never flips seats.status
  -- (step 2), so the ticket is the only record of it.
  IF EXISTS (SELECT 1 FROM tickets x
             WHERE x.seat_id = p_seat_id AND x.occurrence_id = p_occurrence_id
               AND x.status IN ('valid','used','approved','pending_approval','reserved')) THEN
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
    AND h.occurrence_id = p_occurrence_id      -- NIGHT: an order is for one night
    AND h.seat_id <> p_seat_id;

  IF v_current >= v_max_per_order THEN
    RETURN false;
  END IF;

  INSERT INTO seat_holds (seat_id, session_id, user_id, occurrence_id)
  VALUES (p_seat_id, p_session_id, p_user_id, p_occurrence_id)
  ON CONFLICT (seat_id, occurrence_id) DO NOTHING;

  SELECT EXISTS (
    SELECT 1 FROM seat_holds
    WHERE seat_id = p_seat_id AND session_id = p_session_id
      AND occurrence_id = p_occurrence_id
  ) INTO v_held;

  RETURN v_held;
END;
$function$;

CREATE FUNCTION public.hold_best_available_night(p_occurrence_id uuid, p_event_id uuid, p_section_id uuid, p_tier_id uuid, p_quantity integer, p_session_id text, p_user_id uuid DEFAULT NULL::uuid, p_allow_split boolean DEFAULT false, p_exclude uuid[] DEFAULT NULL::uuid[])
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

  -- NIGHT: must be one of THIS event's nights, and still scheduled.
  IF NOT EXISTS (SELECT 1 FROM event_occurrences o
                 WHERE o.id = p_occurrence_id AND o.event_id = p_event_id
                   AND o.status = 'scheduled') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'NIGHT_NOT_ON_SALE');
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
    AND s.event_id = p_event_id AND h.origin <> 'auto'
    AND h.occurrence_id = p_occurrence_id;     -- NIGHT
  IF p_quantity < 1 OR p_quantity > v_cap - v_held_other THEN
    RETURN jsonb_build_object('ok', false, 'code', 'MAX_PER_ORDER', 'max', GREATEST(v_cap - v_held_other, 0));
  END IF;

  DELETE FROM seat_holds h USING seats s
  WHERE s.id = h.seat_id AND h.session_id = p_session_id AND h.origin = 'auto' AND s.event_id = p_event_id
    AND h.occurrence_id = p_occurrence_id;     -- NIGHT

  v_res := pick_best_available_night(p_occurrence_id, p_section_id, p_tier_id, p_quantity, p_session_id, p_exclude,
                               v_event.avoid_orphan_seats, p_allow_split, true);
  IF NOT (v_res->>'ok')::boolean THEN
    RETURN v_res;
  END IF;

  SELECT array_agg((e->>'seat_id')::uuid) INTO v_ids FROM jsonb_array_elements(v_res->'seats') e;
  v_expires := v_now + interval '12 minutes';

  INSERT INTO seat_holds (seat_id, session_id, user_id, expires_at, origin, occurrence_id)
  SELECT unnest(v_ids), p_session_id, p_user_id, v_expires, 'auto', p_occurrence_id
  ON CONFLICT (seat_id, occurrence_id) DO NOTHING;

  IF (SELECT count(*) FROM seat_holds WHERE session_id = p_session_id AND seat_id = ANY(v_ids)
        AND occurrence_id = p_occurrence_id) <> p_quantity THEN
    DELETE FROM seat_holds WHERE session_id = p_session_id AND seat_id = ANY(v_ids)
      AND occurrence_id = p_occurrence_id;
    RETURN jsonb_build_object('ok', false, 'code', 'NOT_ENOUGH');
  END IF;

  RETURN v_res || jsonb_build_object('expires_at', v_expires, 'section_id', p_section_id, 'tier_id', p_tier_id, 'occurrence_id', p_occurrence_id);
END;
$function$;

CREATE FUNCTION public.assign_seats_to_intent_night(p_intent_id uuid, p_tier_id uuid, p_quantity integer, p_seat_ids uuid[], p_session_id text, p_section_id uuid DEFAULT NULL::uuid)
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
  v_occ uuid;   -- NIGHT: read from the ORDER, never trusted from the caller
BEGIN
  SELECT event_id, occurrence_id INTO v_event_id, v_occ FROM purchase_intents WHERE id = p_intent_id;
  IF v_event_id IS NULL THEN
    RAISE EXCEPTION 'INTENT_NOT_FOUND';
  END IF;

  -- NIGHT: this function exists ONLY for orders that carry a night. A
  -- single-night order must use assign_seats_to_intent, untouched.
  IF v_occ IS NULL THEN
    RAISE EXCEPTION 'NIGHT_REQUIRED';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM event_occurrences o
                 WHERE o.id = v_occ AND o.event_id = v_event_id AND o.status = 'scheduled') THEN
    RAISE EXCEPTION 'NIGHT_NOT_ON_SALE';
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
        AND h.occurrence_id = v_occ                -- NIGHT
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
            AND x.occurrence_id = v_occ                -- NIGHT
            AND x.status IN ('valid','used','approved','pending_approval','reserved')
        )
        AND NOT EXISTS (
          SELECT 1 FROM seat_holds h
          WHERE h.seat_id = s.id AND h.expires_at > now() - interval '30 seconds'
            AND h.occurrence_id = v_occ                -- NIGHT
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
      v_pick := pick_best_available_night(v_occ, v_sec.id, p_tier_id, v_need, p_session_id, NULL, COALESCE(v_avoid, true), true, true);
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
                      AND x.occurrence_id = v_occ      -- NIGHT
                      AND x.status IN ('valid','used','approved','pending_approval','reserved'))
    ) THEN
      RAISE EXCEPTION 'SEATS_UNAVAILABLE';
    END IF;
  END IF;

  IF p_session_id IS NOT NULL AND p_session_id <> '' THEN
    DELETE FROM seat_holds
    WHERE seat_id = ANY(v_chosen) AND session_id = p_session_id
      AND occurrence_id = v_occ;                   -- NIGHT
  END IF;

  INSERT INTO seat_holds (seat_id, session_id, user_id, expires_at, origin, occurrence_id)
  SELECT unnest(v_chosen), p_intent_id::text,
         (SELECT user_id FROM purchase_intents WHERE id = p_intent_id),
         now() + interval '18 minutes',
         CASE WHEN p_seat_ids IS NOT NULL AND array_length(p_seat_ids, 1) > 0 THEN 'pick' ELSE 'auto' END,
         v_occ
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
  SET seat_id = os.seat_id, seat_info = os.info,
      occurrence_id = v_occ                      -- NIGHT: the door reads this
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

CREATE FUNCTION public.get_event_seat_status_night(p_event_id uuid, p_occurrence_id uuid)
 RETURNS json
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  WITH on_sale AS (
    SELECT t.id FROM ticket_tiers t
    WHERE t.event_id = p_event_id AND t.is_active IS DISTINCT FROM false
      AND (t.sales_start IS NULL OR t.sales_start <= now())
      AND (t.sales_end   IS NULL OR t.sales_end   >= now())
  )
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM event_seat_maps m WHERE m.event_id = p_event_id
  ) OR NOT EXISTS (
    -- NIGHT: the night must belong to this event
    SELECT 1 FROM event_occurrences o WHERE o.id = p_occurrence_id AND o.event_id = p_event_id
  ) THEN NULL ELSE json_build_object(
    'event_id', p_event_id,
    'occurrence_id', p_occurrence_id,
    -- STRUCTURE ONLY. A sale moves ticket_tiers.updated_at but NOT
    -- structure_updated_at, so it no longer invalidates the map. Availability
    -- reaches the clients through `taken` and `sections` below, which is what
    -- they already merge. No is_active filter here on purpose: deactivating a
    -- tier is a structural change and must still move the number.
    'version', (
      SELECT (extract(epoch FROM GREATEST(
        m.updated_at,
        COALESCE(
          (SELECT max(t.structure_updated_at) FROM ticket_tiers t
            WHERE t.event_id = p_event_id),
          m.updated_at
        )
      )) * 1000000)::bigint
      FROM event_seat_maps m WHERE m.event_id = p_event_id
    ),
    'selection_mode', (SELECT seat_selection_mode FROM events WHERE id = p_event_id),
    'max_per_order', (SELECT COALESCE(max_seats_per_order, 10) FROM events WHERE id = p_event_id),
    'taken', (
      SELECT COALESCE(json_agg(json_build_object(
        'id', s.id,
        'status', CASE WHEN s.status IN ('booked','disabled') THEN s.status
                       -- NIGHT: sold for this night shows as booked
                       WHEN EXISTS (SELECT 1 FROM tickets x WHERE x.seat_id = s.id
                                      AND x.occurrence_id = p_occurrence_id
                                      AND x.status IN ('valid','used','approved')) THEN 'booked'
                       ELSE 'held' END
      )), '[]'::json)
      FROM seats s
      JOIN event_sections sec ON sec.id = s.section_id
      WHERE sec.event_id = p_event_id AND sec.is_active = true
        AND (
          s.status IN ('booked','disabled')
          OR EXISTS (SELECT 1 FROM seat_holds h WHERE h.seat_id = s.id AND h.expires_at > now()
                       AND h.occurrence_id = p_occurrence_id)                       -- NIGHT
          OR EXISTS (SELECT 1 FROM tickets x WHERE x.seat_id = s.id
                       AND x.occurrence_id = p_occurrence_id
                       AND x.status IN ('valid','used','approved','pending_approval','reserved'))                               -- NIGHT
        )
    ),
    'sections', (
      SELECT COALESCE(json_agg(json_build_object(
        'id', sec.id,
        'available_count', CASE
          WHEN sec.tier_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM seats s WHERE s.section_id = sec.id) THEN (
            CASE WHEN sec.tier_id IN (SELECT id FROM on_sale) THEN (
              SELECT GREATEST(COALESCE(t.quantity_total, 0) - COALESCE(t.quantity_sold, 0), 0)
              FROM ticket_tiers t WHERE t.id = sec.tier_id
            ) ELSE 0 END
          )
          ELSE COALESCE(b.avail, 0)
        END,
        'largest_block', COALESCE(b.largest, 0),
        'by_tier', COALESCE(b.by_tier, '[]'::json),
        'on_sale', CASE
          WHEN sec.tier_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM seats s WHERE s.section_id = sec.id)
            THEN sec.tier_id IN (SELECT id FROM on_sale)
          ELSE COALESCE(b.any_on_sale, false)
        END
      )), '[]'::json)
      FROM event_sections sec
      LEFT JOIN LATERAL (
        SELECT sum(x.available_count) FILTER (WHERE x.tier_id IN (SELECT id FROM on_sale)) AS avail,
               max(x.largest_block)   FILTER (WHERE x.tier_id IN (SELECT id FROM on_sale)) AS largest,
               bool_or(x.tier_id IN (SELECT id FROM on_sale)) AS any_on_sale,
               json_agg(json_build_object('tier_id', x.tier_id, 'available_count', x.available_count, 'largest_block', x.largest_block))
                 FILTER (WHERE x.tier_id IN (SELECT id FROM on_sale)) AS by_tier
        FROM section_blocks_night(sec.id, p_occurrence_id) x WHERE x.tier_id IS NOT NULL
      ) b ON true
      WHERE sec.event_id = p_event_id AND sec.is_active = true
    )
  ) END;
$function$;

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
  v_tres_after := public.get_event_seat_status(v_tres)::text;
  if v_tres_before is distinct from v_tres_after then
    raise exception 'TEST 16b FAILED: TRESPASSING seat map differs (re-run once; a real buyer may have picked a seat in that instant)';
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


  raise exception 'ALL 16 CHECKS PASSED (rolled back):%', v_log;
end
$test$;
