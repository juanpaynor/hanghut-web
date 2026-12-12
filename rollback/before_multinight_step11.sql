-- ROLLBACK for multinight step 11: restores the three door functions EXACTLY as
-- they were before (md5 2eeed27a… / 3baa70f5… / 83aa78e4…). Grants are untouched.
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

commit;
