-- ============================================================================
-- TEACH THE DOOR ABOUT ticket_tiers.admits_count
--
-- THE GAP
-- scan_ticket already does multi-person check-in properly: it counts people in
-- with tickets.admitted, says "3 of 8 checked in", and only flips the ticket to
-- 'used' when the LAST person arrives so a half-arrived table stays valid for
-- the rest of the party. That was built for seat-map sections and 54 sections
-- on prod use it.
--
-- But it decides how many a ticket is good for with:
--
--     COALESCE(t.admits, sec.unit_capacity, 1)
--
-- and sec.unit_capacity only exists when the ticket has a SEAT, which has a
-- SECTION. A tier simply called "Table - 8 Pax", sold by quantity with no seat
-- map, has neither. So with ticket_tiers.admits_count newly added, an organizer
-- could set "8 people per ticket", checkout would correctly collect 8 names,
-- and THE DOOR WOULD ADMIT ONE PERSON AND MARK THE TABLE USED. Seven people
-- turned away on a ticket they paid for.
--
-- This is the [[seat-map-two-rpcs-drift]] / [[seat-shape-four-whitelists]]
-- pattern: one fact, several readers, and a new writer wired to only some.
--
-- THE FIX is one term in that COALESCE. The function already joins
-- ticket_tiers, so nothing else changes.
--
--     COALESCE(t.admits, sec.unit_capacity, tt.admits_count, 1)
--
-- Order is deliberate, most specific first:
--   t.admits          an explicit override written onto THIS ticket
--   sec.unit_capacity the real physical table this seat belongs to
--   tt.admits_count   the tier's template, for tickets with no seat
--   1                 an ordinary ticket
--
-- INERT ON ARRIVAL. admits_count defaults to 1 and 0 tiers on prod have
-- anything else (verified 2026-11-30), so COALESCE lands on the same value it
-- does today for every existing ticket. The behaviour only changes for a tier
-- an organizer deliberately sets.
-- ============================================================================

create or replace function public.scan_ticket(p_code text, p_user_id uuid, p_event_id uuid default null::uuid)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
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

-- ============================================================================
-- VERIFY
-- ============================================================================
-- The body must now mention admits_count, and there must still be exactly one
-- scan_ticket (a changed signature would create an overload and break callers):
--
-- select count(*) as overloads,
--        bool_or(pg_get_functiondef(p.oid) ilike '%tt.admits_count%') as has_fix
-- from pg_proc p join pg_namespace n on n.oid = p.pronamespace
-- where n.nspname = 'public' and p.proname = 'scan_ticket';
-- -- expect: 1, true
--
-- Nothing should change for existing tickets, because no tier is set yet:
-- select count(*) from ticket_tiers where admits_count <> 1;   -- expect 0
--
-- WHY A SQL EDITOR WILL WARN
--   CREATE OR REPLACE FUNCTION on a door-critical function. It holds no data
--   and writes none when replaced. The body below is the CURRENT prod
--   definition read back with pg_get_functiondef, with ONE term added to one
--   COALESCE — diff it against prod before running if you want to confirm.
--
-- ROLLBACK
--   Re-run this file with `tt.admits_count, ` deleted from the COALESCE on the
--   line marked above. Nothing else differs from what is on prod today.
-- ============================================================================
