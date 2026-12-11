-- ============================================================================
-- ROLLBACK SOURCE: multi-night seat booking (Phase 2e/2f/2g)
-- Captured VERBATIM from PRODUCTION 2026-12-11 via pg_get_functiondef,
-- BEFORE any change. Supersedes rollback/before_phase2e.sql (incomplete).
--
-- Each function restores in place with CREATE OR REPLACE -- PROVIDED its
-- signature was not changed. If a signature changed, DROP the new signature
-- first or PostgREST is left with two candidates.
-- pg_get_functiondef emits no trailing semicolon; one is added below.
--
-- 17 functions. md5 = md5(pg_get_functiondef) at capture time:
--   d01edad79706c2924cd8b71c6e7a7c3f  assign_seats_to_intent(p_intent_id uuid, p_tier_id uuid, p_quantity integer, p_seat_ids uuid[])  grants: postgres,service_role
--   d02748f20bfd7f1ff1db0fe23fee9d8c  assign_seats_to_intent(p_intent_id uuid, p_tier_id uuid, p_quantity integer, p_seat_ids uuid[], p_session_id text, p_section_id uuid)  grants: postgres,service_role
--   b517b6034142004396f8280ba812a61a  book_seats_for_intent(p_intent_id uuid)  grants: PUBLIC,anon,authenticated,postgres,service_role
--   cf99bfd7850caa5ca3b60efec6464345  cleanup_expired_seat_holds()  grants: PUBLIC,anon,authenticated,postgres,service_role
--   c2f33af6dfac618f6060fa450f0f9283  create_box_office_order(p_event_id uuid, p_quantity integer, p_tier_id uuid, p_buyer_name text, p_buyer_email text, p_buyer_phone text, p_payment_method text, p_note text, p_admit_now boolean, p_cash_tendered numeric, p_section_id uuid)  grants: anon,authenticated,postgres,service_role
--   83a12e30e741c7e7837375bac4dd80f3  get_event_seat_geometry(p_event_id uuid)  grants: PUBLIC,anon,authenticated,postgres,service_role
--   2fd71ac0e1df4a248c4978dbd6c4a924  get_event_seat_map(p_event_id uuid)  grants: PUBLIC,anon,authenticated,postgres,service_role
--   1292502154da36a9de8749e5bc9f16aa  get_event_seat_status(p_event_id uuid)  grants: PUBLIC,anon,authenticated,postgres,service_role
--   36969085aaf02c8db461081d510e3078  get_event_section_seats(p_section_id uuid)  grants: PUBLIC,anon,authenticated,postgres,service_role
--   4506fd9a6233d1dda56711dfafab7ec8  get_seat_hold_expiry(p_session_id text)  grants: anon,authenticated,postgres,service_role
--   9c83d23eb369dbe418b0bb41db674ca5  hold_best_available(p_event_id uuid, p_section_id uuid, p_tier_id uuid, p_quantity integer, p_session_id text, p_user_id uuid, p_allow_split boolean, p_exclude uuid[])  grants: PUBLIC,anon,authenticated,postgres,service_role
--   0f060c7f77edaf63193b3aa6d3340249  hold_seat(p_seat_id uuid, p_session_id text, p_user_id uuid)  grants: PUBLIC,anon,authenticated,postgres,service_role
--   d32f5dff2c0f578af9e817bcb7f37340  pick_best_available(p_section_id uuid, p_tier_id uuid, p_quantity integer, p_own_session text, p_exclude uuid[], p_avoid_orphan boolean, p_allow_split boolean, p_lock boolean)  grants: postgres,service_role
--   9151288d1ad67ed936a7d122384e9b28  release_seat_hold(p_seat_id uuid, p_session_id text)  grants: PUBLIC,anon,authenticated,postgres,service_role
--   d3aad774087884d90b37329fa45bfa92  release_seats_for_intent(p_intent_id uuid)  grants: PUBLIC,anon,authenticated,postgres,service_role
--   ba13388f4957b1c6ac876cb20fed90e2  scan_ticket(p_code text, p_user_id uuid, p_event_id uuid)  grants: authenticated,postgres,service_role
--   c16e8accc6bc7bdce9f83f0d7afb7b57  section_blocks(p_section_id uuid)  grants: PUBLIC,anon,authenticated,postgres,service_role
-- ============================================================================

-- ── assign_seats_to_intent(p_intent_id uuid, p_tier_id uuid, p_quantity integer, p_seat_ids uuid[]) ── md5 d01edad79706c2924cd8b71c6e7a7c3f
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
  ON CONFLICT (seat_id) DO NOTHING;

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

-- ── assign_seats_to_intent(p_intent_id uuid, p_tier_id uuid, p_quantity integer, p_seat_ids uuid[], p_session_id text, p_section_id uuid) ── md5 d02748f20bfd7f1ff1db0fe23fee9d8c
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
  ON CONFLICT (seat_id) DO NOTHING;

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

-- ── book_seats_for_intent(p_intent_id uuid) ── md5 b517b6034142004396f8280ba812a61a
CREATE OR REPLACE FUNCTION public.book_seats_for_intent(p_intent_id uuid)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
AS $function$
DECLARE
  v_count integer;
BEGIN
  UPDATE seats
  SET status = 'booked'
  WHERE id IN (
    SELECT seat_id FROM tickets
    WHERE purchase_intent_id = p_intent_id AND seat_id IS NOT NULL
  );
  GET DIAGNOSTICS v_count = ROW_COUNT;

  DELETE FROM seat_holds WHERE session_id = p_intent_id::text;
  RETURN v_count;
END;
$function$;

-- ── cleanup_expired_seat_holds() ── md5 cf99bfd7850caa5ca3b60efec6464345
CREATE OR REPLACE FUNCTION public.cleanup_expired_seat_holds()
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
AS $function$
BEGIN
  DELETE FROM seat_holds
  WHERE expires_at < now() - interval '30 seconds';
END;
$function$;

-- ── create_box_office_order(p_event_id uuid, p_quantity integer, p_tier_id uuid, p_buyer_name text, p_buyer_email text, p_buyer_phone text, p_payment_method text, p_note text, p_admit_now boolean, p_cash_tendered numeric, p_section_id uuid) ── md5 c2f33af6dfac618f6060fa450f0f9283
CREATE OR REPLACE FUNCTION public.create_box_office_order(p_event_id uuid, p_quantity integer, p_tier_id uuid DEFAULT NULL::uuid, p_buyer_name text DEFAULT NULL::text, p_buyer_email text DEFAULT NULL::text, p_buyer_phone text DEFAULT NULL::text, p_payment_method text DEFAULT 'CASH'::text, p_note text DEFAULT NULL::text, p_admit_now boolean DEFAULT true, p_cash_tendered numeric DEFAULT NULL::numeric, p_section_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
    v_org uuid; v_price numeric; v_intent uuid; v_tickets json; v_got integer;
    v_method text; v_seated boolean; v_status text;
    v_email text; v_name text; v_token uuid; v_event record;
    v_queued boolean := false; v_admitted integer := 0;
    v_total numeric; v_tendered numeric; v_change numeric;
    v_tier uuid; v_seats json; v_sec record;
BEGIN
    IF p_quantity IS NULL OR p_quantity < 1 OR p_quantity > 20 THEN
        RAISE EXCEPTION 'Quantity must be between 1 and 20';
    END IF;

    v_name  := NULLIF(btrim(COALESCE(p_buyer_name, '')), '');
    v_email := lower(NULLIF(btrim(COALESCE(p_buyer_email, '')), ''));
    IF v_name IS NULL THEN RAISE EXCEPTION 'A buyer name is required'; END IF;

    v_method := upper(btrim(COALESCE(p_payment_method, 'CASH')));
    IF v_method NOT IN ('CASH','TERMINAL','BANK','COMP') THEN
        RAISE EXCEPTION 'Unknown payment method: %', v_method;
    END IF;

    SELECT organizer_id, status INTO v_org, v_status FROM events WHERE id = p_event_id;
    IF v_org IS NULL THEN RAISE EXCEPTION 'Event not found'; END IF;
    IF NOT can_sell_at_door(v_org) THEN
        RAISE EXCEPTION 'You do not have permission to sell tickets for this event';
    END IF;
    IF v_status = 'cancelled' THEN RAISE EXCEPTION 'This event is cancelled'; END IF;

    SELECT EXISTS (SELECT 1 FROM event_seat_maps m WHERE m.event_id = p_event_id)
       AND EXISTS (SELECT 1 FROM seats s WHERE s.event_id = p_event_id) INTO v_seated;
    v_tier := p_tier_id;
    IF v_seated THEN
        IF p_section_id IS NULL THEN
            RAISE EXCEPTION 'Pick a section for this seated event';
        END IF;
        SELECT id, tier_id, label INTO v_sec FROM event_sections
        WHERE id = p_section_id AND event_id = p_event_id AND is_active;
        IF v_sec.id IS NULL THEN RAISE EXCEPTION 'That section does not belong to this event'; END IF;
        v_tier := COALESCE(v_tier, v_sec.tier_id);
        IF v_tier IS NULL THEN
            SELECT t INTO v_tier FROM (
                SELECT COALESCE(s.tier_id, NULLIF(x.row_tier_overrides->>s.row_label, '')::uuid, x.tier_id) AS t, count(*) n
                FROM seats s JOIN event_sections x ON x.id = s.section_id
                WHERE s.section_id = p_section_id
                GROUP BY 1 ORDER BY n DESC LIMIT 1
            ) q WHERE t IS NOT NULL;
        END IF;
        IF v_tier IS NULL THEN
            RAISE EXCEPTION 'Section % has no price category — set one in the seat map editor', v_sec.label;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM seats WHERE section_id = p_section_id) THEN
            v_seated := false;
        END IF;
    END IF;

    IF v_method = 'COMP' THEN
        v_price := 0;
    ELSIF v_tier IS NOT NULL THEN
        SELECT price INTO v_price FROM ticket_tiers WHERE id = v_tier AND event_id = p_event_id;
        IF v_price IS NULL THEN
            RAISE EXCEPTION 'That ticket type does not belong to this event';
        END IF;
    ELSE
        SELECT ticket_price INTO v_price FROM events WHERE id = p_event_id;
    END IF;
    v_price := COALESCE(v_price, 0);
    v_total := v_price * p_quantity;

    IF v_method = 'CASH' AND p_cash_tendered IS NOT NULL AND p_cash_tendered > 0 THEN
        v_tendered := round(p_cash_tendered, 2);
        IF v_tendered < v_total THEN
            RAISE EXCEPTION 'Cash received (%) is less than the total (%)', v_tendered, v_total;
        END IF;
        v_change := v_tendered - v_total;
    END IF;

    INSERT INTO purchase_intents (
        user_id, event_id, tier_id, quantity, unit_price, subtotal,
        platform_fee, total_amount, status, paid_at, expires_at,
        payment_method, source, xendit_external_id,
        guest_email, guest_name, guest_phone, metadata
    ) VALUES (
        NULL, p_event_id, v_tier, p_quantity, v_price, v_total,
        0, v_total, 'completed', now(), now(),
        v_method, 'box_office', 'box_' || gen_random_uuid()::text,
        v_email, v_name, NULLIF(btrim(COALESCE(p_buyer_phone, '')), ''),
        jsonb_build_object('box_office', true, 'sold_by', auth.uid(),
                           'note', NULLIF(btrim(COALESCE(p_note, '')), ''),
                           'cash_tendered', v_tendered,
                           'change_given', v_change,
                           'section_id', p_section_id)
    ) RETURNING id, access_token INTO v_intent, v_token;

    WITH picked AS (
        SELECT id FROM tickets
        WHERE event_id = p_event_id AND status = 'available'
          AND (v_tier IS NULL OR tier_id IS NULL OR tier_id = v_tier)
        LIMIT p_quantity FOR UPDATE SKIP LOCKED
    ), upd AS (
        UPDATE tickets SET status = 'reserved', purchase_intent_id = v_intent,
            held_until = now() + interval '5 minutes', updated_at = now()
        WHERE id IN (SELECT id FROM picked) RETURNING id
    )
    SELECT count(*) INTO v_got FROM upd;

    IF v_got < p_quantity THEN
        RAISE EXCEPTION 'Not enough tickets left (asked for %, only % available)',
            p_quantity, v_got;
    END IF;

    IF v_seated THEN
        BEGIN
            v_seats := assign_seats_to_intent(v_intent, v_tier, p_quantity, NULL, NULL, p_section_id);
        EXCEPTION WHEN OTHERS THEN
            IF SQLERRM LIKE '%SEATS_UNAVAILABLE%' THEN
                RAISE EXCEPTION 'Not enough seats left in % for %', v_sec.label, p_quantity;
            END IF;
            RAISE;
        END;
        IF v_seats IS NULL THEN
            RAISE EXCEPTION 'No seats in % are sold at that price', v_sec.label;
        END IF;
    END IF;

    SELECT issue_tickets(v_intent, NULL) INTO v_tickets;

    IF v_seated THEN
        PERFORM book_seats_for_intent(v_intent);
    END IF;

    IF p_admit_now THEN
        WITH adm AS (
            UPDATE tickets
            SET status = 'used', checked_in_at = now(), checked_in_by = auth.uid(),
                updated_at = now()
            WHERE purchase_intent_id = v_intent AND checked_in_at IS NULL
            RETURNING id
        )
        SELECT count(*) INTO v_admitted FROM adm;
    END IF;

    IF v_email IS NOT NULL AND v_tickets IS NOT NULL THEN
        BEGIN
            SELECT title, venue_name, start_datetime, end_datetime, cover_image_url
            INTO v_event FROM events WHERE id = p_event_id;

            PERFORM pgmq.send('payment_side_effects', jsonb_build_object(
                'type', 'send_ticket_email',
                'data', jsonb_build_object(
                    'email', v_email, 'name', v_name,
                    'event_title', COALESCE(v_event.title, 'Event'),
                    'event_venue', COALESCE(v_event.venue_name, 'Venue'),
                    'event_date', v_event.start_datetime,
                    'event_end_date', v_event.end_datetime,
                    'event_cover_image', v_event.cover_image_url,
                    'ticket_quantity', p_quantity,
                    'total_amount', v_total,
                    'transaction_ref', 'box_office/' || left(v_intent::text, 8),
                    'payment_method', offline_payment_label(v_method),
                    'tickets', v_tickets
                )));
            v_queued := true;
        EXCEPTION WHEN OTHERS THEN
            RAISE WARNING 'Box office: could not enqueue ticket email for %: %', v_intent, SQLERRM;
        END;
    END IF;

    RETURN jsonb_build_object(
        'intent_id', v_intent, 'quantity', p_quantity, 'unit_price', v_price,
        'total', v_total, 'payment_method', v_method,
        'ticket_url', '/t/' || v_token::text,
        'email_sent_to', CASE WHEN v_queued THEN v_email ELSE NULL END,
        'admitted', v_admitted,
        'cash_tendered', v_tendered,
        'change_given', v_change,
        'tickets', v_tickets,
        'seats', v_seats
    );
END;
$function$;

-- ── get_event_seat_geometry(p_event_id uuid) ── md5 83a12e30e741c7e7837375bac4dd80f3
CREATE OR REPLACE FUNCTION public.get_event_seat_geometry(p_event_id uuid)
 RETURNS json
 LANGUAGE sql
 STABLE SECURITY DEFINER
AS $function$
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM event_seat_maps m WHERE m.event_id = p_event_id
  ) THEN NULL ELSE json_build_object(
    'event_id', p_event_id,
    'version', (
      SELECT extract(epoch FROM GREATEST(
        m.updated_at,
        COALESCE(
          (SELECT max(t.updated_at) FROM ticket_tiers t
            WHERE t.event_id = p_event_id AND t.is_active = true),
          m.updated_at
        )
      ))::bigint
      FROM event_seat_maps m WHERE m.event_id = p_event_id
    ),
    'canvas_width', (SELECT canvas_width FROM event_seat_maps WHERE event_id = p_event_id),
    'canvas_height', (SELECT canvas_height FROM event_seat_maps WHERE event_id = p_event_id),
    'seat_radius', (SELECT NULLIF(canvas_data->>'seatRadius','')::numeric FROM event_seat_maps WHERE event_id = p_event_id),
    'seat_shape', (SELECT canvas_data->>'seatShape' FROM event_seat_maps WHERE event_id = p_event_id),
    -- Backdrop behind the whole map. Lives in canvas_data beside seatRadius
    -- and seatShape, so this needed NO table change at all. NULL on every
    -- existing map = the white the picker already draws.
    'canvas_background', (SELECT canvas_data->>'canvasBackground' FROM event_seat_maps WHERE event_id = p_event_id),
    'background_shapes', (
      SELECT COALESCE(canvas_data->'backgroundShapes', '[]'::jsonb)
      FROM event_seat_maps WHERE event_id = p_event_id
    ),
    'tiers', (
      SELECT COALESCE(json_agg(json_build_object(
        'id', t.id,
        'name', t.name,
        'price', t.price,
        'sort_order', t.sort_order,
        -- NEW 2026-11-25. What the buyer is paying the premium FOR.
        'description', NULLIF(trim(t.description), ''),
        'perks', COALESCE(t.perks, '[]'::jsonb)
      ) ORDER BY t.sort_order), '[]'::json)
      FROM ticket_tiers t
      WHERE t.event_id = p_event_id AND t.is_active = true
    ),
    'sections', (
      SELECT COALESCE(json_agg(json_build_object(
        'id', sec.id,
        'label', sec.label,
        'color', sec.color,
        'section_type', sec.section_type,
        'polygon_points', sec.polygon_points,
        'tier_id', sec.tier_id,
        'row_tier_overrides', sec.row_tier_overrides,
        'rows', CASE WHEN sec.show_row_labels THEN COALESCE(sec.rows, '[]'::jsonb) ELSE '[]'::jsonb END,
        'show_row_labels', sec.show_row_labels,
        'sales_mode', CASE
          WHEN sec.tier_id IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM seats s WHERE s.section_id = sec.id
          ) THEN 'ga'
          ELSE 'seated'
        END,
        'seat_count', (SELECT count(*) FROM seats s WHERE s.section_id = sec.id),
        -- NEW in Phase 2. Both NULL on every existing section, which the picker
        -- reads as "behave exactly as before".
        'unit_capacity', sec.unit_capacity,
        'seat_shape', sec.seat_shape,
        -- Decorative chairs. NULL on every existing section = default size.
        'chair_scale', sec.chair_scale,
        -- Label nudge. NULL on every existing section = centred.
        'label_offset', sec.label_offset,
        -- Label size. NULL on every existing section = the 15px default.
        'label_font_size', sec.label_font_size
      ) ORDER BY sec.sort_order), '[]'::json)
      FROM event_sections sec
      WHERE sec.event_id = p_event_id AND sec.is_active = true
    )
  ) END;
$function$;

-- ── get_event_seat_map(p_event_id uuid) ── md5 2fd71ac0e1df4a248c4978dbd6c4a924
CREATE OR REPLACE FUNCTION public.get_event_seat_map(p_event_id uuid)
 RETURNS json
 LANGUAGE sql
 STABLE SECURITY DEFINER
AS $function$
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM event_seat_maps m WHERE m.event_id = p_event_id
  ) THEN NULL ELSE json_build_object(
    'event_id', p_event_id,
    'canvas_width', (SELECT canvas_width FROM event_seat_maps WHERE event_id = p_event_id),
    'canvas_height', (SELECT canvas_height FROM event_seat_maps WHERE event_id = p_event_id),
    'seat_radius', (SELECT NULLIF(canvas_data->>'seatRadius','')::numeric FROM event_seat_maps WHERE event_id = p_event_id),
    'seat_shape', (SELECT canvas_data->>'seatShape' FROM event_seat_maps WHERE event_id = p_event_id),
    -- The organizer's backdrop colour. NULL on every existing map = the white
    -- the picker already draws.
    'canvas_background', (SELECT canvas_data->>'canvasBackground' FROM event_seat_maps WHERE event_id = p_event_id),
    'background_shapes', (
      SELECT COALESCE(canvas_data->'backgroundShapes', '[]'::jsonb)
      FROM event_seat_maps WHERE event_id = p_event_id
    ),
    'tiers', (
      SELECT COALESCE(json_agg(json_build_object(
        'id', t.id,
        'name', t.name,
        'price', t.price,
        'sort_order', t.sort_order,
        -- NEW 2026-11-25, identical to get_event_seat_geometry. What the buyer
        -- is paying the premium FOR -- neither renderer had it, so a seat
        -- picker showed a price with nothing to justify it.
        -- description: NULL when blank. perks: always an array, never null.
        'description', NULLIF(trim(t.description), ''),
        'perks', COALESCE(t.perks, '[]'::jsonb)
      ) ORDER BY t.sort_order), '[]'::json)
      FROM ticket_tiers t
      WHERE t.event_id = p_event_id AND t.is_active = true
    ),
    'sections', (
      SELECT COALESCE(json_agg(json_build_object(
        'id', sec.id,
        'label', sec.label,
        'color', sec.color,
        'section_type', sec.section_type,
        'polygon_points', sec.polygon_points,
        'tier_id', sec.tier_id,
        'row_tier_overrides', sec.row_tier_overrides,
        'sales_mode', CASE
          WHEN sec.tier_id IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM seats s WHERE s.section_id = sec.id
          ) THEN 'ga'
          ELSE 'seated'
        END,
        'available_count', CASE
          WHEN sec.tier_id IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM seats s WHERE s.section_id = sec.id
          ) THEN (
            SELECT GREATEST(COALESCE(t.quantity_total, 0) - COALESCE(t.quantity_sold, 0), 0)
            FROM ticket_tiers t WHERE t.id = sec.tier_id
          )
          ELSE (
            SELECT count(*) FROM seats s
            WHERE s.section_id = sec.id
              AND s.status = 'available'
              AND NOT EXISTS (
                SELECT 1 FROM seat_holds h
                WHERE h.seat_id = s.id AND h.expires_at > now()
              )
          )
        END,
        -- ── The five, identical in name, order and NULL meaning to
        --    get_event_seat_geometry so the app and web cannot drift. ──
        -- A WHOLE TABLE: unit_capacity > 0 AND exactly one inventory seat.
        -- NULL on every ordinary section = "behave exactly as before".
        'unit_capacity', sec.unit_capacity,
        'seat_shape', sec.seat_shape,
        -- Decorative chairs. NULL = default size, 0 = chairs off entirely.
        'chair_scale', sec.chair_scale,
        -- Label nudge. NULL = centred on the polygon centroid.
        'label_offset', sec.label_offset,
        -- Label size. NULL = the 15px default both renderers hardcode today.
        'label_font_size', sec.label_font_size,
        'seats', (
          SELECT COALESCE(json_agg(json_build_object(
            'id', s.id,
            'row', s.row_label,
            'seat', s.seat_number,
            'label', s.label,
            'x', s.x,
            'y', s.y,
            'tier_id', COALESCE(s.tier_id, NULLIF(sec.row_tier_overrides->>s.row_label, '')::uuid, sec.tier_id),
            'facing', s.facing,
            'status', CASE
              WHEN s.status IN ('booked', 'disabled') THEN s.status
              WHEN EXISTS (
                SELECT 1 FROM seat_holds h
                WHERE h.seat_id = s.id AND h.expires_at > now()
              ) THEN 'held'
              ELSE 'available'
            END
          ) ORDER BY s.row_label, s.seat_number), '[]'::json)
          FROM seats s WHERE s.section_id = sec.id
        )
      ) ORDER BY sec.sort_order), '[]'::json)
      FROM event_sections sec
      WHERE sec.event_id = p_event_id AND sec.is_active = true
    )
  ) END;
$function$;

-- ── get_event_seat_status(p_event_id uuid) ── md5 1292502154da36a9de8749e5bc9f16aa
CREATE OR REPLACE FUNCTION public.get_event_seat_status(p_event_id uuid)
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
  ) THEN NULL ELSE json_build_object(
    'event_id', p_event_id,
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
        'status', CASE WHEN s.status IN ('booked','disabled') THEN s.status ELSE 'held' END
      )), '[]'::json)
      FROM seats s
      JOIN event_sections sec ON sec.id = s.section_id
      WHERE sec.event_id = p_event_id AND sec.is_active = true
        AND (
          s.status IN ('booked','disabled')
          OR EXISTS (SELECT 1 FROM seat_holds h WHERE h.seat_id = s.id AND h.expires_at > now())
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
        FROM section_blocks(sec.id) x WHERE x.tier_id IS NOT NULL
      ) b ON true
      WHERE sec.event_id = p_event_id AND sec.is_active = true
    )
  ) END;
$function$;

-- ── get_event_section_seats(p_section_id uuid) ── md5 36969085aaf02c8db461081d510e3078
CREATE OR REPLACE FUNCTION public.get_event_section_seats(p_section_id uuid)
 RETURNS json
 LANGUAGE sql
 STABLE SECURITY DEFINER
AS $function$
  SELECT COALESCE(json_agg(json_build_object(
    'id', s.id,
    'row', s.row_label,
    'seat', s.seat_number,
    'label', s.label,
    'x', s.x,
    'y', s.y,
    'tier_id', COALESCE(s.tier_id, NULLIF(sec.row_tier_overrides->>s.row_label, '')::uuid, sec.tier_id),
    'facing', s.facing
  ) ORDER BY s.row_label, s.seat_number), '[]'::json)
  FROM seats s
  JOIN event_sections sec ON sec.id = s.section_id
  WHERE s.section_id = p_section_id;
$function$;

-- ── get_seat_hold_expiry(p_session_id text) ── md5 4506fd9a6233d1dda56711dfafab7ec8
CREATE OR REPLACE FUNCTION public.get_seat_hold_expiry(p_session_id text)
 RETURNS json
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT json_build_object(
    'expires_at', (
      SELECT min(expires_at) FROM seat_holds
      WHERE session_id = p_session_id AND expires_at > now()
    ),
    'server_now', now(),
    'seats_held', (
      SELECT count(*) FROM seat_holds
      WHERE session_id = p_session_id AND expires_at > now()
    )
  );
$function$;

-- ── hold_best_available(p_event_id uuid, p_section_id uuid, p_tier_id uuid, p_quantity integer, p_session_id text, p_user_id uuid, p_allow_split boolean, p_exclude uuid[]) ── md5 9c83d23eb369dbe418b0bb41db674ca5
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
  ON CONFLICT (seat_id) DO NOTHING;

  IF (SELECT count(*) FROM seat_holds WHERE session_id = p_session_id AND seat_id = ANY(v_ids)) <> p_quantity THEN
    DELETE FROM seat_holds WHERE session_id = p_session_id AND seat_id = ANY(v_ids);
    RETURN jsonb_build_object('ok', false, 'code', 'NOT_ENOUGH');
  END IF;

  RETURN v_res || jsonb_build_object('expires_at', v_expires, 'section_id', p_section_id, 'tier_id', p_tier_id);
END;
$function$;

-- ── hold_seat(p_seat_id uuid, p_session_id text, p_user_id uuid) ── md5 0f060c7f77edaf63193b3aa6d3340249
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
  ON CONFLICT (seat_id) DO NOTHING;

  SELECT EXISTS (
    SELECT 1 FROM seat_holds
    WHERE seat_id = p_seat_id AND session_id = p_session_id
  ) INTO v_held;

  RETURN v_held;
END;
$function$;

-- ── pick_best_available(p_section_id uuid, p_tier_id uuid, p_quantity integer, p_own_session text, p_exclude uuid[], p_avoid_orphan boolean, p_allow_split boolean, p_lock boolean) ── md5 d32f5dff2c0f578af9e817bcb7f37340
CREATE OR REPLACE FUNCTION public.pick_best_available(p_section_id uuid, p_tier_id uuid, p_quantity integer, p_own_session text DEFAULT NULL::text, p_exclude uuid[] DEFAULT NULL::uuid[], p_avoid_orphan boolean DEFAULT true, p_allow_split boolean DEFAULT true, p_lock boolean DEFAULT false)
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
               AND (p_own_session IS NULL OR h.session_id <> p_own_session)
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
             'proposal', pick_best_available(p_section_id, p_tier_id, p_quantity, p_own_session, p_exclude, p_avoid_orphan, true, false));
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

-- ── release_seat_hold(p_seat_id uuid, p_session_id text) ── md5 9151288d1ad67ed936a7d122384e9b28
CREATE OR REPLACE FUNCTION public.release_seat_hold(p_seat_id uuid, p_session_id text)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
AS $function$
BEGIN
  DELETE FROM seat_holds
  WHERE seat_id = p_seat_id AND session_id = p_session_id;
  RETURN FOUND;
END;
$function$;

-- ── release_seats_for_intent(p_intent_id uuid) ── md5 d3aad774087884d90b37329fa45bfa92
CREATE OR REPLACE FUNCTION public.release_seats_for_intent(p_intent_id uuid)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
AS $function$
DECLARE
  v_count integer;
BEGIN
  DELETE FROM seat_holds WHERE session_id = p_intent_id::text;
  GET DIAGNOSTICS v_count = ROW_COUNT;

  -- Unstamp seats from tickets that never became valid
  UPDATE tickets
  SET seat_id = NULL, seat_info = NULL
  WHERE purchase_intent_id = p_intent_id
    AND seat_id IS NOT NULL
    AND status != 'valid';

  RETURN v_count;
END;
$function$;

-- ── scan_ticket(p_code text, p_user_id uuid, p_event_id uuid) ── md5 ba13388f4957b1c6ac876cb20fed90e2
CREATE OR REPLACE FUNCTION public.scan_ticket(p_code text, p_user_id uuid, p_event_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_ticket record; v_organizer_id uuid; v_is_authorized boolean; v_who jsonb;
  v_admits integer; v_admitted integer; v_remaining integer; v_full boolean;
  -- A real session always wins; p_user_id is honoured only for service-role
  -- callers, which is the scanner backend and web's box office.
  v_actor uuid := COALESCE(auth.uid(), p_user_id);
BEGIN
  SELECT
    t.id, t.status, t.checked_in_at, t.guest_name, t.event_id, t.seat_info,
    e.organizer_id, e.title as event_title, tt.name as tier_name,
    u.display_name as user_name, pi.guest_name as pi_guest_name,
    -- How many this ticket is good for, and how many are already in.
    -- tt.admits_count added 2026-11-30: a "Table - 8 Pax" tier sold WITHOUT a
    -- seat map has no section, so the old chain fell through to 1 and the door
    -- turned away seven paying guests.
    COALESCE(t.admits, sec.unit_capacity, tt.admits_count, 1) as admits,
    COALESCE(t.admitted, 0) as admitted
  INTO v_ticket
  FROM tickets t
  JOIN events e ON t.event_id = e.id
  LEFT JOIN ticket_tiers tt ON t.tier_id = tt.id
  LEFT JOIN users u ON t.user_id = u.id
  LEFT JOIN purchase_intents pi ON t.purchase_intent_id = pi.id
  LEFT JOIN seats s ON s.id = t.seat_id
  LEFT JOIN event_sections sec ON sec.id = s.section_id
  WHERE (t.id::text = p_code OR t.qr_code = p_code OR t.ticket_number = UPPER(p_code))
  LIMIT 1;

  IF v_ticket IS NULL THEN
    RETURN jsonb_build_object('success', false, 'code', 'TICKET_NOT_FOUND',
      'message', 'Ticket not found');
  END IF;

  IF p_event_id IS NOT NULL AND v_ticket.event_id != p_event_id THEN
    RETURN jsonb_build_object('success', false, 'code', 'WRONG_EVENT',
      'message', 'Wrong Event',
      'details', 'Ticket is for ' || v_ticket.event_title,
      'ticket', jsonb_build_object('event_title', v_ticket.event_title));
  END IF;

  v_organizer_id := v_ticket.organizer_id;
  SELECT EXISTS (
    SELECT 1 FROM partners p WHERE p.id = v_organizer_id AND p.user_id = v_actor
    UNION ALL
    SELECT 1 FROM partner_team_members ptm
    WHERE ptm.partner_id = v_organizer_id AND ptm.user_id = v_actor
      AND ptm.is_active = true
      AND ptm.role IN ('owner', 'manager', 'scanner', 'cashier')
  ) INTO v_is_authorized;

  IF NOT v_is_authorized THEN
    RETURN jsonb_build_object('success', false, 'code', 'UNAUTHORIZED',
      'message', 'Unauthorized',
      'details', 'You do not have permission to scan for this event');
  END IF;

  v_admits := GREATEST(1, v_ticket.admits);

  v_who := jsonb_build_object(
    'guestName', COALESCE(v_ticket.guest_name, v_ticket.pi_guest_name, v_ticket.user_name, 'Guest'),
    'tier_name', v_ticket.tier_name,
    'seat', v_ticket.seat_info,
    'admits', v_admits,
    'admitted', v_ticket.admitted);

  IF v_ticket.status::text = 'used' THEN
    RETURN jsonb_build_object('success', false, 'code', 'ALREADY_CHECKED_IN',
      'message', 'ALREADY SCANNED',
      'details', CASE WHEN v_admits > 1
          THEN 'All ' || v_admits || ' already checked in at '
               || to_char(v_ticket.checked_in_at AT TIME ZONE 'UTC', 'HH12:MI AM')
          ELSE 'Checked in at '
               || to_char(v_ticket.checked_in_at AT TIME ZONE 'UTC', 'HH12:MI AM') END,
      'checked_in_at', v_ticket.checked_in_at,
      'ticket', v_who);

  ELSIF v_ticket.status::text IN ('cancelled', 'refunded') THEN
    RETURN jsonb_build_object('success', false, 'code', 'TICKET_VOID',
      'message', 'Ticket Void',
      'details', 'Status: ' || v_ticket.status,
      'ticket', v_who);

  ELSIF v_ticket.status::text NOT IN ('valid', 'approved') THEN
    RETURN jsonb_build_object('success', false, 'code', 'NOT_SOLD',
      'message', 'Not a valid ticket',
      'details', CASE v_ticket.status::text
          WHEN 'available'        THEN 'This ticket has not been sold'
          WHEN 'reserved'         THEN 'Held but not paid for'
          WHEN 'pending_approval' THEN 'Registration has not been approved'
          ELSE 'Status: ' || v_ticket.status END,
      'ticket', v_who);
  END IF;

  -- Admit one person. Locked so two doors cannot both read the same count.
  SELECT COALESCE(admitted, 0) INTO v_admitted
  FROM tickets WHERE id = v_ticket.id FOR UPDATE;

  IF v_admitted >= v_admits THEN
    RETURN jsonb_build_object('success', false, 'code', 'ALREADY_CHECKED_IN',
      'message', 'ALREADY SCANNED',
      'details', 'All ' || v_admits || ' already checked in',
      'ticket', v_who);
  END IF;

  v_admitted := v_admitted + 1;
  v_full     := v_admitted >= v_admits;
  v_remaining := v_admits - v_admitted;

  -- status flips to 'used' only when the LAST person is in, so a half-arrived
  -- table stays valid for the rest of the party. For an ordinary ticket
  -- (admits = 1) the first scan is the last, and this is exactly today's
  -- single UPDATE.
  UPDATE tickets
  SET admitted      = v_admitted,
      status        = CASE WHEN v_full THEN 'used' ELSE status END,
      checked_in_at = COALESCE(checked_in_at, now()),
      checked_in_by = COALESCE(checked_in_by, v_actor)
  WHERE id = v_ticket.id;

  RETURN jsonb_build_object('success', true, 'code', 'OK',
    'message', CASE WHEN v_admits > 1
        THEN v_admitted || ' of ' || v_admits || ' checked in'
        ELSE 'Valid Ticket' END,
    'ticket', jsonb_build_object(
      'id', v_ticket.id,
      'guestName', COALESCE(v_ticket.guest_name, v_ticket.pi_guest_name, v_ticket.user_name, 'Guest'),
      'tier_name', v_ticket.tier_name,
      'event_title', v_ticket.event_title,
      'seat', v_ticket.seat_info,
      'admits', v_admits,
      'admitted', v_admitted,
      'remaining', v_remaining,
      'checked_in_at', now()));
END;
$function$;

-- ── section_blocks(p_section_id uuid) ── md5 c16e8accc6bc7bdce9f83f0d7afb7b57
CREATE OR REPLACE FUNCTION public.section_blocks(p_section_id uuid)
 RETURNS TABLE(tier_id uuid, available_count bigint, largest_block bigint)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  WITH base AS (
    SELECT s.id, s.row_label, s.seat_number, s.x, s.y,
           COALESCE(s.tier_id, NULLIF(sec.row_tier_overrides->>s.row_label, '')::uuid, sec.tier_id) AS tier_id,
           (s.status = 'available' AND NOT EXISTS (
              SELECT 1 FROM seat_holds h WHERE h.seat_id = s.id AND h.expires_at > now())) AS cand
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
