-- STEP 11 TEST — one atomic DO block on the HIDDEN test event "Revel At The Palace".
-- Installs the three new door functions from the DEPLOY text, gives Revel four
-- throwaway nights and 11 throwaway tickets, runs 9 checks, installs the ROLLBACK
-- text and checks it restores today's functions to the byte, then RAISES on purpose
-- so everything rolls back. Success is 'ALL 9 CHECKS PASSED (rolled back)'.
-- Safe to run before 19 Dec: nothing persists, and no real ticket is touched.
do $test$
declare
  v_revel uuid := '266b9025-5970-453f-867d-09bcb76e5dba';  -- hidden test event
  v_owner uuid := '5cbe2c47-8a7f-4818-af81-f3ab6c0e342a';  -- its organizer's user
  v_now timestamptz := now();
  n_now uuid; n_tom uuid; n_can uuid; n_past uuid;
  v_ids uuid[];
  tA uuid; tB uuid; tC uuid; tD uuid; tE uuid; tF uuid; tG uuid; tH uuid; tI uuid; tJ uuid; tK uuid;
  r jsonb; el jsonb; v_t record; v_log text := '';
begin
  -- 0. only run against the versions this was written for
  if md5(pg_get_functiondef('public.require_right_night_at_door'::regproc)) <> '2eeed27ab9e965fa88113db5ec936f9a'
  or md5(pg_get_functiondef('public.get_door_manifest'::regproc))           <> '3baa70f5955177264e3d5cc437b2a457'
  or md5(pg_get_functiondef('public.replay_door_check_ins'::regproc))       <> '83aa78e40acc2c32a33a9238e874dc46' then
    raise exception 'TEST SETUP FAILED: the live door functions changed since this was written';
  end if;

  -- act as Revel's organizer (auth.uid() reads this)
  perform set_config('request.jwt.claims',
    json_build_object('sub', v_owner, 'role', 'authenticated')::text, true);

  -- ── install exactly what the DEPLOY file installs ──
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

  -- ── fixtures ──
  insert into event_occurrences (event_id, starts_at, ends_at)
    values (v_revel, v_now - interval '1 hour', v_now + interval '5 hours') returning id into n_now;
  insert into event_occurrences (event_id, starts_at, ends_at)
    values (v_revel, v_now + interval '30 hours', v_now + interval '40 hours') returning id into n_tom;
  -- (event_id, starts_at) is unique, so the cancelled night starts a minute earlier
  insert into event_occurrences (event_id, starts_at, ends_at, status)
    values (v_revel, v_now - interval '61 minutes', v_now + interval '5 hours', 'cancelled') returning id into n_can;
  insert into event_occurrences (event_id, starts_at, ends_at)
    values (v_revel, v_now - interval '20 hours', v_now - interval '1 hour') returning id into n_past;

  select array_agg(id) into v_ids from (
    select id from tickets where event_id = v_revel and status = 'available' and seat_id is null
    order by id limit 11) x;
  if coalesce(array_length(v_ids, 1), 0) < 11 then
    raise exception 'TEST SETUP FAILED: not enough spare Revel tickets';
  end if;
  tA := v_ids[1]; tB := v_ids[2]; tC := v_ids[3]; tD := v_ids[4]; tE := v_ids[5]; tF := v_ids[6];
  tG := v_ids[7]; tH := v_ids[8]; tI := v_ids[9]; tJ := v_ids[10]; tK := v_ids[11];

  update tickets set status = 'valid', guest_name = 'Step11 test', admitted = 0,
                     checked_in_at = null, checked_in_by = null,
    occurrence_id = case id when tA then n_now when tB then n_now when tC then n_tom
                            when tD then n_can when tE then null when tF then n_past
                            when tG then n_past when tH then n_past when tI then n_now
                            when tJ then n_past when tK then n_past end,
    admits        = case id when tB then 3 when tF then 2 when tJ then 2 else null end
  where id = any(v_ids);

  -- 1. manifest: new night keys + timezone, old keys still there
  r := public.get_door_manifest(v_revel);
  select e into el from jsonb_array_elements(r->'tickets') e where e->>'ticket_id' = tA::text;
  if not (r->>'success')::boolean or r->>'timezone' is null
     or (el->>'night_starts_at')::timestamptz <> v_now - interval '1 hour'
     or (el->>'night_ends_at')::timestamptz   <> v_now + interval '5 hours'
     or el->>'night_status' is null
     or not (el ?& array['ticket_id','ticket_number','name','email','tier_name','status','checked_in_at','seat_info'])
     or not (r ?& array['event_id','event_title','venue_name','start_datetime','end_datetime','cover_image_url','server_time','total']) then
    raise exception 'TEST 1 FAILED: manifest row %, timezone %', el, r->>'timezone';
  end if;
  select e into el from jsonb_array_elements(r->'tickets') e where e->>'ticket_id' = tE::text;
  if el->'occurrence_id' <> 'null'::jsonb or el->'night_starts_at' <> 'null'::jsonb then
    raise exception 'TEST 1 FAILED: a single-night ticket got a night: %', el;
  end if;
  v_log := v_log || ' 1:ok';

  -- 2. ONE batch mixing everything. With today's functions this batch ABORTS
  --    (H raises P0013, and so does F's second person). Now it must finish.
  r := public.replay_door_check_ins(v_revel, jsonb_build_array(
    jsonb_build_object('ticket_id', tC, 'at', v_now - interval '10 min'),  -- tomorrow's night
    jsonb_build_object('ticket_id', tD, 'at', v_now - interval '10 min'),  -- cancelled night
    jsonb_build_object('ticket_id', tA, 'at', v_now - interval '10 min'),  -- right night
    jsonb_build_object('ticket_id', tB, 'at', v_now - interval '9 min'),   -- table of 3: person 1
    jsonb_build_object('ticket_id', tB, 'at', v_now - interval '8 min'),   --            person 2
    jsonb_build_object('ticket_id', tB, 'at', v_now - interval '7 min'),   --            person 3
    jsonb_build_object('ticket_id', tB, 'at', v_now - interval '6 min'),   --            a 4th: conflict
    jsonb_build_object('ticket_id', tE, 'at', v_now - interval '5 min'),   -- single-night event ticket
    jsonb_build_object('ticket_id', tF, 'at', v_now - interval '3 hours'), -- last night's table: person 1
    jsonb_build_object('ticket_id', tF, 'at', v_now - interval '2 hours'), --                    person 2
    jsonb_build_object('ticket_id', tG, 'at', v_now - interval '4 hours'), -- last night, recorded in time
    jsonb_build_object('ticket_id', tH, 'at', v_now)                       -- last night, admitted NOW
  ));
  if (r->>'applied')::int <> 8 or (r->>'conflicts')::int <> 1
     or (r->>'rejected')::int <> 0 or (r->>'wrong_night')::int <> 3 then
    raise exception 'TEST 2 FAILED: counts applied % conflicts % rejected % wrong_night % — %',
      r->>'applied', r->>'conflicts', r->>'rejected', r->>'wrong_night', r->'results';
  end if;
  v_log := v_log || ' 2:ok';

  -- 3. the right codes on the wrong-night rows, and nothing recorded for them
  if (select e->>'code' from jsonb_array_elements(r->'results') e where e->>'ticket_id' = tC::text) <> 'WRONG_NIGHT'
  or (select e->>'code' from jsonb_array_elements(r->'results') e where e->>'ticket_id' = tD::text) <> 'NIGHT_CANCELLED'
  or (select e->>'code' from jsonb_array_elements(r->'results') e where e->>'ticket_id' = tH::text) <> 'WRONG_NIGHT'
  or exists (select 1 from tickets where id in (tC, tD, tH)
             and (checked_in_at is not null or status <> 'valid' or coalesce(admitted, 0) <> 0)) then
    raise exception 'TEST 3 FAILED: %', r->'results';
  end if;
  v_log := v_log || ' 3:ok';

  -- 4. the admitted rows: right counts, right status, first arrival's time
  select status::text s, admitted a, checked_in_at c into v_t from tickets where id = tA;
  if v_t.s <> 'used' or v_t.a <> 1 or v_t.c <> v_now - interval '10 min' then
    raise exception 'TEST 4 FAILED (A single): %', v_t; end if;
  select status::text s, admitted a, checked_in_at c into v_t from tickets where id = tB;
  if v_t.s <> 'used' or v_t.a <> 3 or v_t.c <> v_now - interval '9 min' then
    raise exception 'TEST 4 FAILED (B table of 3): %', v_t; end if;
  select status::text s, admitted a, checked_in_at c into v_t from tickets where id = tF;
  if v_t.s <> 'used' or v_t.a <> 2 or v_t.c <> v_now - interval '3 hours' then
    raise exception 'TEST 4 FAILED (F last night''s table): %', v_t; end if;
  select status::text s, admitted a into v_t from tickets where id = tE;
  if v_t.s <> 'used' or v_t.a <> 1 then
    raise exception 'TEST 4 FAILED (E no night): %', v_t; end if;
  v_log := v_log || ' 4:ok';

  -- 5. the recorded time never leaks out of replay
  if coalesce(current_setting('hanghut.door_recorded_at', true), '') <> '' then
    raise exception 'TEST 5 FAILED: hanghut.door_recorded_at left set to %',
      current_setting('hanghut.door_recorded_at', true);
  end if;
  v_log := v_log || ' 5:ok';

  -- 6. replaying the same batch again records nothing twice
  r := public.replay_door_check_ins(v_revel, jsonb_build_array(
    jsonb_build_object('ticket_id', tA, 'at', v_now - interval '10 min'),
    jsonb_build_object('ticket_id', tF, 'at', v_now - interval '3 hours')));
  if (r->>'applied')::int <> 0 or (r->>'conflicts')::int <> 2 then
    raise exception 'TEST 6 FAILED: %', r; end if;
  v_log := v_log || ' 6:ok';

  -- 7. ONLINE door unchanged: right night admits, last night's ticket is refused P0013
  r := public.scan_ticket(tI::text, v_owner, v_revel);
  if not (r->>'success')::boolean then raise exception 'TEST 7 FAILED (right night): %', r; end if;
  begin
    r := public.scan_ticket(tH::text, v_owner, v_revel);
    raise exception 'TEST 7 FAILED: last night''s ticket was admitted online: %', r;
  exception when sqlstate 'P0013' then null;
  end;
  v_log := v_log || ' 7:ok';

  -- 8. the trigger still guards every OTHER writer:
  --    (a) a later person with no recorded time is judged by now() -> refused
  update tickets set admitted = 1, checked_in_at = v_now - interval '3 hours' where id = tJ;  -- in window
  begin
    update tickets set admitted = 2 where id = tJ;
    raise exception 'TEST 8 FAILED: later person judged by something other than now()';
  exception when sqlstate 'P0013' then null;
  end;
  --    (b) the old 2-minute exemption is gone: a back-dated write outside the night is refused
  begin
    update tickets set status = 'used', checked_in_at = v_now - interval '10 min' where id = tK;
    raise exception 'TEST 8 FAILED: back-dated check-in outside the night was accepted';
  exception when sqlstate 'P0013' then null;
  end;
  v_log := v_log || ' 8:ok';

  -- ── 9. the ROLLBACK file's text restores today's functions to the byte ──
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
  if OLD.checked_in_at is null and NEW.checked_in_at is not null then
    v_when := NEW.checked_in_at;           -- first person; may be an offline replay
  else
    v_when := now();                       -- a later person on the same ticket
  end if;

  -- An offline check-in being RECORDED after the fact: the person is already
  -- inside. Refusing would fail replay_door_check_ins' whole batch.
  if v_when < now() - interval '2 minutes' then
    return NEW;
  end if;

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
         cover_image_url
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

  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'ticket_id',     x.id,
           'ticket_number', x.ticket_number,
           'name',          x.who,
           'email',         x.email,
           'tier_name',     x.tier_name,
           'status',        x.status,
           'checked_in_at', x.checked_in_at,
           'seat_info',     x.seat_info
         ) ORDER BY x.who NULLS LAST), '[]'::jsonb)
  INTO v_rows
  FROM (
    SELECT
      t.id, t.ticket_number, t.status::text AS status, t.checked_in_at,
      t.seat_info,
      COALESCE(t.guest_name, pi.guest_name, u.display_name) AS who,
      COALESCE(t.guest_email, pi.guest_email, u.email)      AS email,
      tt.name AS tier_name
    FROM tickets t
    LEFT JOIN purchase_intents pi ON pi.id = t.purchase_intent_id
    LEFT JOIN users u             ON u.id  = t.user_id
    LEFT JOIN ticket_tiers tt     ON tt.id = t.tier_id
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
  v_updated int;
  v_by text;
  v_results jsonb := '[]'::jsonb;
  v_applied int := 0;
  v_conflicts int := 0;
  v_rejected int := 0;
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
           t.checked_in_by,
           COALESCE(t.guest_name, u.display_name, 'Guest') AS who
    INTO v_t
    FROM tickets t
    LEFT JOIN users u ON u.id = t.user_id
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

    UPDATE tickets
    SET status = 'used', checked_in_at = v_at, checked_in_by = v_actor,
        updated_at = now()
    WHERE id = v_ticket_id AND checked_in_at IS NULL;

    GET DIAGNOSTICS v_updated = ROW_COUNT;

    IF v_updated = 1 THEN
      v_applied := v_applied + 1;
      v_results := v_results || jsonb_build_object(
        'ticket_id', v_ticket_id, 'who', v_t.who,
        'code', 'OK', 'checked_in_at', v_at);
    ELSE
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
        'message', 'Already checked in');
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'success', true, 'code', 'OK',
    'applied', v_applied, 'conflicts', v_conflicts, 'rejected', v_rejected,
    'results', v_results);
END;
$function$;
  if md5(pg_get_functiondef('public.require_right_night_at_door'::regproc)) <> '2eeed27ab9e965fa88113db5ec936f9a'
  or md5(pg_get_functiondef('public.get_door_manifest'::regproc))           <> '3baa70f5955177264e3d5cc437b2a457'
  or md5(pg_get_functiondef('public.replay_door_check_ins'::regproc))       <> '83aa78e40acc2c32a33a9238e874dc46' then
    raise exception 'TEST 9 FAILED: rollback does not restore the live functions exactly';
  end if;
  v_log := v_log || ' 9:ok';

  raise exception 'ALL 9 CHECKS PASSED (rolled back):%', v_log;
end
$test$;
