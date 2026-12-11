-- ============================================================================
-- MULTI-NIGHT SEATS — STEP 4: HOLDS GO PER NIGHT (the dangerous step)
--
-- THE PROBLEM
-- seat_holds has the constraint seat_holds_seat_id_key UNIQUE (seat_id): one
-- hold per seat, EVER. Chrome's Saturday buyer and Sunday buyer could never
-- hold couch VIP 05 at the same moment.
--
-- THE TRAP THIS STEP EXISTS TO AVOID
-- Four functions do  INSERT INTO seat_holds ... ON CONFLICT (seat_id) DO NOTHING.
-- Postgres resolves "(seat_id)" by MATCHING COLUMNS to a unique index, not by
-- name. Drop seat_holds_seat_id_key alone and all four raise 42P10 ("no unique
-- or exclusion constraint matching the ON CONFLICT specification") on EVERY
-- call -- nobody on the platform, TRESPASSING included, could pick a seat.
--
-- SO THIS DOES BOTH HALVES IN ONE TRANSACTION
--   1. Each of the four functions: the ONE line
--        ON CONFLICT (seat_id) DO NOTHING
--      becomes
--        ON CONFLICT (seat_id, occurrence_id) DO NOTHING
--      which matches seat_holds_one_hold_per_seat_night (live since Phase 2c,
--      UNIQUE (seat_id, occurrence_id) NULLS NOT DISTINCT, non-partial).
--   2. Then drop seat_holds_seat_id_key.
-- If anything fails, the whole transaction rolls back. The functions are never
-- left pointing at a rule that is gone.
--
-- WHY THIS CHANGES NOTHING FOR TRESPASSING
-- None of these INSERTs set occurrence_id, so every hold is (seat, NULL), and
-- NULLS NOT DISTINCT makes (seat, NULL) conflict with (seat, NULL) -- exactly
-- the old one-hold-per-seat behaviour. Proven by multinight-step4-TEST.sql,
-- which runs the same scenario through the OLD and the NEW functions and
-- requires identical results.
--
-- HOW THE FUNCTION BODIES WERE PRODUCED
-- Copied VERBATIM from rollback/before_multinight_2026-12-11.sql (captured from
-- prod 2026-12-11 via pg_get_functiondef) by a script that changed exactly one
-- clause per function and asserted that reversing it restores the original
-- byte for byte. Signatures are unchanged, so CREATE OR REPLACE replaces in
-- place: grants, owners, SECURITY DEFINER and search_path are kept, and no
-- second overload is created.
--
-- WHAT ELSE DEPENDS ON seat_holds_seat_id_key -- checked 2026-12-11, nothing:
--   * exactly these 4 functions have ON CONFLICT on seat_holds; none uses
--     ON CONSTRAINT or names the key
--   * no foreign key references it; no view, rule or policy on seat_holds
--   * only postgres + service_role can write seat_holds (the app and anon
--     cannot), and the only direct write in web/edge code is a DELETE by
--     session_id; no supabase-js upsert targets seat_holds
--   * the legacy 4-arg assign_seats_to_intent has NO caller (checkout sends 6
--     named params, create_box_office_order sends 6 positional, the app has no
--     grant). It is EDITED here, not dropped: dropping adds risk and gains
--     nothing for this feature.
--
-- LOCKING: CREATE OR REPLACE and DROP CONSTRAINT take brief locks. lock_timeout
-- gives up after 3s instead of queueing behind a long transaction and stalling
-- seat picks. If it times out, nothing happened -- run it again.
-- ============================================================================

begin;
set local lock_timeout = '3s';

-- PRE-CHECK: the per-night rule must exist, be usable, and be inferable
-- (unique, valid, NOT partial) before anything is pointed at it.
do $pre$
begin
  if not exists (
    select 1 from pg_index i join pg_class c on c.oid = i.indexrelid
    where c.relname = 'seat_holds_one_hold_per_seat_night'
      and i.indrelid = 'public.seat_holds'::regclass
      and i.indisunique and i.indisvalid and i.indisready and i.indislive
      and i.indpred is null
      and pg_get_indexdef(i.indexrelid) like '%(seat_id, occurrence_id) NULLS NOT DISTINCT%'
  ) then
    raise exception 'ABORTED: seat_holds_one_hold_per_seat_night missing, invalid or partial -- nothing changed';
  end if;

  -- The four functions must be EXACTLY what was captured this morning. If anyone
  -- changed one since, CREATE OR REPLACE below would silently overwrite their
  -- newer version with this older copy. Refuse instead.
  if md5(pg_get_functiondef('public.hold_seat(uuid,text,uuid)'::regprocedure))
       <> '0f060c7f77edaf63193b3aa6d3340249'
  or md5(pg_get_functiondef('public.hold_best_available(uuid,uuid,uuid,integer,text,uuid,boolean,uuid[])'::regprocedure))
       <> '9c83d23eb369dbe418b0bb41db674ca5'
  or md5(pg_get_functiondef('public.assign_seats_to_intent(uuid,uuid,integer,uuid[])'::regprocedure))
       <> 'd01edad79706c2924cd8b71c6e7a7c3f'
  or md5(pg_get_functiondef('public.assign_seats_to_intent(uuid,uuid,integer,uuid[],text,uuid)'::regprocedure))
       <> 'd02748f20bfd7f1ff1db0fe23fee9d8c' then
    raise exception 'ABORTED: a seat function changed since the 2026-12-11 backup -- nothing changed. Re-capture before deploying.';
  end if;
end
$pre$;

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

-- POST-CHECK, still inside the transaction: if any function still carries the
-- old clause, or is missing the new one, or got duplicated, undo everything.
do $post$
declare v_bad int; v_fns int;
begin
  select count(*) into v_fns from pg_proc p
  where p.pronamespace = 'public'::regnamespace
    and p.proname in ('hold_seat','hold_best_available','assign_seats_to_intent');
  if v_fns <> 4 then
    raise exception 'ABORTED: expected 4 functions, found % -- rolled back', v_fns;
  end if;

  select count(*) into v_bad from pg_proc p
  where p.pronamespace = 'public'::regnamespace
    and p.proname in ('hold_seat','hold_best_available','assign_seats_to_intent')
    and (p.prosrc like '%ON CONFLICT (seat_id) DO%'
         or p.prosrc not like '%ON CONFLICT (seat_id, occurrence_id) DO NOTHING%');
  if v_bad <> 0 then
    raise exception 'ABORTED: % function(s) not repointed -- rolled back', v_bad;
  end if;

  if exists (select 1 from pg_constraint where conname = 'seat_holds_seat_id_key') then
    raise exception 'ABORTED: old constraint still present -- rolled back';
  end if;
end
$post$;

commit;

-- ============================================================================
-- ROLLBACK (if anything misbehaves after commit) -- in ONE transaction, in
-- THIS order, or the functions will 42P10 in between:
--   begin;
--   alter table public.seat_holds add constraint seat_holds_seat_id_key unique (seat_id);
--   -- then paste these four blocks from rollback/before_multinight_2026-12-11.sql:
--   --   hold_seat, hold_best_available, both assign_seats_to_intent
--   commit;
-- (Re-adding the constraint will correctly refuse once any seat legitimately
-- has holds on two different nights.)
-- ============================================================================
