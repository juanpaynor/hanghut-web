-- Paper tickets: door fix (2026-12-31). Answers team_comms #431.
-- 1. find_attendees_at_door: paper rows left out of the door search.
-- 2. get_door_manifest: paper rows left out of the offline list.
-- 3. replay_door_check_ins: a paper row is rejected per row with
--    code PAPER_TICKET / "Scan the QR on the paper ticket", instead of
--    raising P0015 and failing the whole replay.
-- Only rows linked in physical_tickets are affected (today: the hidden pilot
-- event only). Grants unchanged (CREATE OR REPLACE keeps them).
-- Rollback: rollback/before_distribution_door_fix_2026-12-31.sql

CREATE OR REPLACE FUNCTION public.find_attendees_at_door(p_event_id uuid, p_query text, p_limit integer DEFAULT 25)
 RETURNS TABLE(ticket_id uuid, ticket_number text, attendee_name text, attendee_email text, tier_name text, status text, checked_in_at timestamp with time zone, seat_info jsonb, source text, order_quantity integer)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
    v_org uuid; v_q text;
BEGIN
    SELECT organizer_id INTO v_org FROM events WHERE id = p_event_id;
    IF v_org IS NULL THEN RAISE EXCEPTION 'Event not found'; END IF;
    IF NOT can_sell_at_door(v_org) THEN
        RAISE EXCEPTION 'You do not have permission to look up attendees for this event';
    END IF;

    v_q := btrim(COALESCE(p_query, ''));
    IF length(v_q) < 2 THEN RETURN; END IF;

    RETURN QUERY
    SELECT
        t.id,
        t.ticket_number,
        COALESCE(u.display_name, t.guest_name, pi.guest_name),
        COALESCE(u.email, t.guest_email, pi.guest_email),
        tt.name,
        -- tickets.status is the ticket_status ENUM; the signature promises text.
        t.status::text,
        t.checked_in_at,
        t.seat_info,
        pi.source,
        pi.quantity
    FROM tickets t
    LEFT JOIN users u          ON u.id  = t.user_id
    LEFT JOIN ticket_tiers tt  ON tt.id = t.tier_id
    LEFT JOIN purchase_intents pi ON pi.id = t.purchase_intent_id
    WHERE t.event_id = p_event_id
      AND t.status::text <> 'available'
      -- Paper tickets have no buyer to search for and get in ONLY by scanning
      -- their QR. Listing them here led to "not found" on tap (looks fake).
      AND NOT EXISTS (SELECT 1 FROM physical_tickets pt WHERE pt.ticket_id = t.id)
      AND (
            t.ticket_number ILIKE '%' || v_q || '%'
         OR t.guest_name    ILIKE '%' || v_q || '%'
         OR t.guest_email   ILIKE '%' || v_q || '%'
         OR pi.guest_name   ILIKE '%' || v_q || '%'
         OR pi.guest_email  ILIKE '%' || v_q || '%'
         OR u.display_name  ILIKE '%' || v_q || '%'
         OR u.email         ILIKE '%' || v_q || '%'
      )
    ORDER BY (t.checked_in_at IS NOT NULL), COALESCE(u.display_name, t.guest_name)
    LIMIT LEAST(GREATEST(COALESCE(p_limit, 25), 1), 100);
END;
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
      -- Paper tickets get in ONLY by scanning their QR (online). Keeping them
      -- out of the offline list means staff can't tap one into the queue.
      AND NOT EXISTS (SELECT 1 FROM physical_tickets pt WHERE pt.ticket_id = t.id)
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

    -- Paper tickets get in ONLY by scanning their QR (scan_ticket). Refuse a
    -- tapped one HERE, row by row: otherwise the UPDATE below trips the guard
    -- trigger (P0015), the whole call fails, and the phone's queue stalls.
    IF EXISTS (SELECT 1 FROM physical_tickets pt WHERE pt.ticket_id = v_ticket_id) THEN
      v_rejected := v_rejected + 1;
      v_results := v_results || jsonb_build_object(
        'ticket_id', v_ticket_id, 'who', v_t.who,
        'code', 'PAPER_TICKET', 'message', 'Scan the QR on the paper ticket');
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
