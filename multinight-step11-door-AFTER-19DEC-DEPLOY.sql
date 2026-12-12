-- MULTI-NIGHT STEP 11 — the DOOR, night-aware offline. **DO NOT RUN BEFORE 20 DEC 2026.**
-- Every door function is frozen until TRESPASSING (19 Dec) has run.
--
-- Promised to the app team in #411 (1a, 1b, 1c) and asked for in #412.
--
-- 1a get_door_manifest   + per ticket: occurrence_id, night_starts_at,
--                          night_ends_at, night_status (NULL on single-night tickets)
--                        + top level: timezone (events.timezone)
--                          Additive keys only; nothing renamed or removed.
-- 1b replay_door_check_ins judges each row's night at its RECORDED door time.
--                          A wrong-night row gets code WRONG_NIGHT / NIGHT_CANCELLED,
--                          is NOT recorded, is counted in a NEW 'wrong_night' total
--                          (never in 'rejected'), and the batch carries on.
-- 1c replay_door_check_ins is admits-aware: one entry = one person. Each entry
--                          adds 1 to tickets.admitted; status turns 'used' when the
--                          whole party is in (same as scan_ticket).
--    require_right_night_at_door (trigger fn): the 2-minute "offline replay"
--                          exemption is REMOVED; a later person on a table ticket is
--                          judged at the time replay hands it, else now().
--
-- Every other writer of checked_in_at stamps now() (scan_ticket, admit_ticket_at_door,
-- create_box_office_order, kiosk_check_in, validate_ticket, the web scanner and
-- /api/v1 check-in), so removing the exemption only affects replay, which now checks
-- the night itself first. Grants: unchanged (CREATE OR REPLACE keeps them).
--
-- Written against these live versions (the TEST refuses to run on anything else):
--   require_right_night_at_door 2eeed27ab9e965fa88113db5ec936f9a
--   get_door_manifest           3baa70f5955177264e3d5cc437b2a457
--   replay_door_check_ins       83aa78e40acc2c32a33a9238e874dc46
-- ROLLBACK: rollback/before_multinight_step11.sql
-- Run as ONE paste.

begin;

CREATE OR REPLACE FUNCTION public.require_right_night_at_door()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
  --   First person: the checked_in_at being written. For every live caller
  --   that is now(); for replay_door_check_ins it is the recorded door time.
  --   Later person on a table ticket: the recorded door time when
  --   replay_door_check_ins has set it for THIS update (transaction-local,
  --   cleared straight after), otherwise now().
  -- Never later than now(): a recorded time cannot be in the future.
  --
  -- The old blanket exemption ("anything recorded over 2 minutes ago passes")
  -- is GONE. It existed only because a RAISE here aborted replay's whole
  -- batch; replay now judges each row itself first and never reaches this
  -- with a wrong-night row. (Step 11, after TRESPASSING; app #410-#412.)
  if OLD.checked_in_at is null and NEW.checked_in_at is not null then
    v_when := NEW.checked_in_at;
  else
    v_when := coalesce(
      nullif(current_setting('hanghut.door_recorded_at', true), '')::timestamptz,
      now());
  end if;
  v_when := least(v_when, now());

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
$function$;

CREATE OR REPLACE FUNCTION public.get_door_manifest(p_event_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_org uuid;
  v_ev record;
  v_rows jsonb;
BEGIN
  SELECT organizer_id, title, venue_name, start_datetime, end_datetime,
         cover_image_url, COALESCE(timezone, 'Asia/Manila') AS timezone
  INTO v_ev
  FROM events WHERE id = p_event_id;

  IF v_ev IS NULL THEN
    RETURN jsonb_build_object('success', false, 'code', 'EVENT_NOT_FOUND',
      'message', 'Event not found');
  END IF;

  v_org := v_ev.organizer_id;

  IF NOT can_sell_at_door(v_org) THEN
    RETURN jsonb_build_object('success', false, 'code', 'UNAUTHORIZED',
      'message', 'You do not have permission to scan for this event');
  END IF;

  -- The four night keys (step 11) are NULL on every ticket of a single-night
  -- event. Door clients judge the night window from these instead of deriving
  -- it, and format the sentence in the top-level 'timezone'.
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'ticket_id',       x.id,
           'ticket_number',   x.ticket_number,
           'name',            x.who,
           'email',           x.email,
           'tier_name',       x.tier_name,
           'status',          x.status,
           'checked_in_at',   x.checked_in_at,
           'seat_info',       x.seat_info,
           'occurrence_id',   x.occurrence_id,
           'night_starts_at', x.night_starts_at,
           'night_ends_at',   x.night_ends_at,
           'night_status',    x.night_status
         ) ORDER BY x.who NULLS LAST), '[]'::jsonb)
  INTO v_rows
  FROM (
    SELECT
      t.id, t.ticket_number, t.status::text AS status, t.checked_in_at,
      t.seat_info,
      COALESCE(t.guest_name, pi.guest_name, u.display_name) AS who,
      COALESCE(t.guest_email, pi.guest_email, u.email)      AS email,
      tt.name AS tier_name,
      t.occurrence_id,
      o.starts_at AS night_starts_at,
      o.ends_at   AS night_ends_at,
      o.status    AS night_status
    FROM tickets t
    LEFT JOIN purchase_intents pi ON pi.id = t.purchase_intent_id
    LEFT JOIN users u             ON u.id  = t.user_id
    LEFT JOIN ticket_tiers tt     ON tt.id = t.tier_id
    LEFT JOIN event_occurrences o ON o.id  = t.occurrence_id
    WHERE t.event_id = p_event_id
      AND t.status <> 'available'
  ) x;

  RETURN jsonb_build_object(
    'success',          true,
    'code',             'OK',
    'event_id',         p_event_id,
    'event_title',      v_ev.title,
    'venue_name',       v_ev.venue_name,
    'start_datetime',   v_ev.start_datetime,
    'end_datetime',     v_ev.end_datetime,
    'cover_image_url',  v_ev.cover_image_url,
    'timezone',         v_ev.timezone,
    'server_time',      now(),
    'total',            jsonb_array_length(v_rows),
    'tickets',          v_rows
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.replay_door_check_ins(p_event_id uuid, p_check_ins jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_org uuid;
  v_actor uuid := auth.uid();
  v_entry jsonb;
  v_ticket_id uuid;
  v_at timestamptz;
  v_t record;
  v_n record;
  v_by text;
  v_status text;
  v_admitted int;
  v_full boolean;
  v_results jsonb := '[]'::jsonb;
  v_applied int := 0;
  v_conflicts int := 0;
  v_rejected int := 0;
  v_wrong_night int := 0;
BEGIN
  IF v_actor IS NULL THEN
    RETURN jsonb_build_object('success', false, 'code', 'UNAUTHORIZED',
      'message', 'Not signed in');
  END IF;

  SELECT organizer_id INTO v_org FROM events WHERE id = p_event_id;
  IF v_org IS NULL THEN
    RETURN jsonb_build_object('success', false, 'code', 'EVENT_NOT_FOUND',
      'message', 'Event not found');
  END IF;

  IF NOT can_sell_at_door(v_org) THEN
    RETURN jsonb_build_object('success', false, 'code', 'UNAUTHORIZED',
      'message', 'You do not have permission to scan for this event');
  END IF;

  IF p_check_ins IS NULL OR jsonb_typeof(p_check_ins) <> 'array' THEN
    RETURN jsonb_build_object('success', false, 'code', 'BAD_REQUEST',
      'message', 'p_check_ins must be a JSON array');
  END IF;

  -- ONE ENTRY = ONE PERSON (step 11). A table ticket admitted offline in ones
  -- and twos is replayed as one entry per arrival, each with its own 'at'.
  -- Each entry adds one to tickets.admitted, exactly as one scan_ticket call
  -- does; status flips to 'used' when the last of the party is in. For an
  -- ordinary ticket (admits = 1) this is the same single admission as before.
  FOR v_entry IN SELECT * FROM jsonb_array_elements(p_check_ins)
  LOOP
    v_ticket_id := NULL;
    BEGIN
      v_ticket_id := (v_entry->>'ticket_id')::uuid;
    EXCEPTION WHEN others THEN
      v_ticket_id := NULL;
    END;

    IF v_ticket_id IS NULL THEN
      v_rejected := v_rejected + 1;
      v_results := v_results || jsonb_build_object(
        'ticket_id', v_entry->>'ticket_id',
        'code', 'BAD_REQUEST', 'message', 'Unreadable ticket id');
      CONTINUE;
    END IF;

    v_at := LEAST(
      COALESCE(nullif(v_entry->>'at','')::timestamptz, now()),
      now()
    );

    SELECT t.id, t.event_id, t.status::text AS status, t.checked_in_at,
           t.checked_in_by, t.occurrence_id,
           COALESCE(t.guest_name, u.display_name, 'Guest') AS who,
           -- the same chain scan_ticket uses
           GREATEST(1, COALESCE(t.admits, sec.unit_capacity, tt.admits_count, 1)) AS admits
    INTO v_t
    FROM tickets t
    LEFT JOIN users u           ON u.id = t.user_id
    LEFT JOIN ticket_tiers tt   ON tt.id = t.tier_id
    LEFT JOIN seats s           ON s.id = t.seat_id
    LEFT JOIN event_sections sec ON sec.id = s.section_id
    WHERE t.id = v_ticket_id;

    IF v_t.id IS NULL THEN
      v_rejected := v_rejected + 1;
      v_results := v_results || jsonb_build_object(
        'ticket_id', v_ticket_id,
        'code', 'TICKET_NOT_FOUND', 'message', 'Ticket not found');
      CONTINUE;
    END IF;

    IF v_t.event_id <> p_event_id THEN
      v_rejected := v_rejected + 1;
      v_results := v_results || jsonb_build_object(
        'ticket_id', v_ticket_id,
        'code', 'WRONG_EVENT', 'message', 'Ticket is for another event');
      CONTINUE;
    END IF;

    IF v_t.status NOT IN ('valid', 'approved', 'used') THEN
      v_rejected := v_rejected + 1;
      v_results := v_results || jsonb_build_object(
        'ticket_id', v_ticket_id, 'who', v_t.who,
        'code', CASE WHEN v_t.status IN ('cancelled','refunded')
                     THEN 'TICKET_VOID' ELSE 'NOT_SOLD' END,
        'message', 'Status: ' || v_t.status);
      CONTINUE;
    END IF;

    -- THE NIGHT, judged at the RECORDED door time, the same rule as the
    -- door trigger. Counted in its own bucket, never in 'rejected': the
    -- person was admitted by the door and is inside; what failed is that the
    -- door let them in outside their night. Not recorded as a check-in.
    IF v_t.occurrence_id IS NOT NULL THEN
      SELECT o.starts_at, o.ends_at, o.status,
             COALESCE(e.timezone, 'Asia/Manila') AS tz
      INTO v_n
      FROM event_occurrences o JOIN events e ON e.id = o.event_id
      WHERE o.id = v_t.occurrence_id;

      IF v_n.starts_at IS NOT NULL AND (
           v_n.status = 'cancelled'
        OR v_at < v_n.starts_at - interval '8 hours'
        OR v_at > COALESCE(v_n.ends_at, v_n.starts_at + interval '12 hours')) THEN
        v_wrong_night := v_wrong_night + 1;
        v_results := v_results || jsonb_build_object(
          'ticket_id', v_ticket_id, 'who', v_t.who,
          'code', CASE WHEN v_n.status = 'cancelled'
                       THEN 'NIGHT_CANCELLED' ELSE 'WRONG_NIGHT' END,
          'recorded_at', v_at,
          'night_starts_at', v_n.starts_at,
          'night_ends_at', v_n.ends_at,
          'message', CASE WHEN v_n.status = 'cancelled'
                          THEN 'This ticket is for a night that was cancelled.'
                          ELSE 'This ticket is for '
                               || to_char(v_n.starts_at AT TIME ZONE v_n.tz, 'Dy DD Mon, HH12:MI AM')
                               || '.' END);
        CONTINUE;
      END IF;
    END IF;

    -- Admit one person. Locked so two doors cannot both read the same count.
    SELECT status::text, COALESCE(admitted, 0)
    INTO v_status, v_admitted
    FROM tickets WHERE id = v_ticket_id FOR UPDATE;

    -- Already full. "checked_in_at IS NOT NULL" on a single ticket keeps
    -- tickets checked in before 'admitted' was counted (admitted = 0) a
    -- conflict, exactly as before.
    IF v_status = 'used'
       OR v_admitted >= v_t.admits
       OR (v_t.admits = 1 AND v_t.checked_in_at IS NOT NULL) THEN
      SELECT t.checked_in_at, COALESCE(up.display_name, 'someone on the team')
      INTO v_at, v_by
      FROM tickets t LEFT JOIN users up ON up.id = t.checked_in_by
      WHERE t.id = v_ticket_id;

      v_conflicts := v_conflicts + 1;
      v_results := v_results || jsonb_build_object(
        'ticket_id', v_ticket_id, 'who', v_t.who,
        'code', 'ALREADY_CHECKED_IN',
        'checked_in_at', v_at,
        'checked_in_by_name', v_by,
        'admits', v_t.admits,
        'message', CASE WHEN v_t.admits > 1
                        THEN 'All ' || v_t.admits || ' already checked in'
                        ELSE 'Already checked in' END);
      CONTINUE;
    END IF;

    v_admitted := v_admitted + 1;
    v_full := v_admitted >= v_t.admits;

    -- Tell the door trigger this person's RECORDED time (it otherwise judges
    -- a later person on a table ticket by now()). Transaction-local, and
    -- cleared straight after so it can never leak to another row or caller.
    PERFORM set_config('hanghut.door_recorded_at', v_at::text, true);
    BEGIN
      UPDATE tickets
      SET admitted      = v_admitted,
          status        = CASE WHEN v_full THEN 'used' ELSE status END,
          checked_in_at = COALESCE(checked_in_at, v_at),
          checked_in_by = COALESCE(checked_in_by, v_actor),
          updated_at    = now()
      WHERE id = v_ticket_id;
    EXCEPTION WHEN sqlstate 'P0013' THEN
      -- Backstop only: the check above applies the same rule first. If it
      -- ever disagrees, one row is reported and the batch carries on.
      PERFORM set_config('hanghut.door_recorded_at', '', true);
      v_wrong_night := v_wrong_night + 1;
      v_results := v_results || jsonb_build_object(
        'ticket_id', v_ticket_id, 'who', v_t.who,
        'code', 'WRONG_NIGHT', 'recorded_at', v_at,
        'message', replace(SQLERRM, 'WRONG_NIGHT: this', 'This'));
      CONTINUE;
    END;
    PERFORM set_config('hanghut.door_recorded_at', '', true);

    v_applied := v_applied + 1;
    v_results := v_results || jsonb_build_object(
      'ticket_id', v_ticket_id, 'who', v_t.who,
      'code', 'OK', 'checked_in_at', v_at,
      'admits', v_t.admits, 'admitted', v_admitted);
  END LOOP;

  RETURN jsonb_build_object(
    'success', true, 'code', 'OK',
    'applied', v_applied, 'conflicts', v_conflicts, 'rejected', v_rejected,
    'wrong_night', v_wrong_night,
    'results', v_results);
END;
$function$;

commit;
