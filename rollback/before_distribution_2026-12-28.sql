-- =====================================================================
-- ROLLBACK for distribution-pilot-DEPLOY.sql (paper tickets, Phase 1)
-- Captured from prod 2026-12-28, BEFORE the deploy.
--
-- What this restores:
--   * claim_tier_capacity  -> exact pre-deploy definition
--   * scan_ticket          -> exact pre-deploy definition
--   * removes the paper-admission guard trigger
--   * removes every dist_* function and the 8 distribution tables
--   * removes ticket_tiers.quantity_allocated and its 2 constraints
--
-- ⚠ READ BEFORE RUNNING
--   Step 0 refuses to run if any paper ticket was SOLD (state 'active').
--   A sold paper ticket is a real valid ticket someone paid cash for; the
--   brief forbids releasing sold stock by switching the feature off. If any
--   exist, keep the tables and just pause instead:
--       update distribution_events set status = 'paused';
--   Asleep (inactive) paper tickets ARE released back to the online pool.
-- =====================================================================
begin;

-- 0. Refuse if paper tickets have been sold.
do $$
begin
  if to_regclass('public.physical_tickets') is not null
     and exists (select 1 from public.physical_tickets where state = 'active') then
    raise exception 'Sold paper tickets exist. Do not roll back; pause instead.';
  end if;
end $$;

-- 1. Release asleep paper tickets back to the online pool.
do $$
declare r record;
begin
  if to_regclass('public.physical_tickets') is null then return; end if;
  for r in select ticket_id, tier_id from public.physical_tickets
           where state = 'inactive' and ticket_id is not null loop
    update public.ticket_tiers set quantity_allocated = quantity_allocated - 1 where id = r.tier_id;
    update public.tickets set status = 'available', held_until = null, updated_at = now()
     where id = r.ticket_id and status = 'reserved' and purchase_intent_id is null;
  end loop;
end $$;

-- 2. Guard trigger.
drop trigger if exists c0_guard_paper_admission on public.tickets;
drop function if exists public.guard_paper_admission();

-- 3. Restore claim_tier_capacity exactly.
CREATE OR REPLACE FUNCTION public.claim_tier_capacity(p_intent_id uuid, p_tier_id uuid, p_quantity integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_total     integer;
    v_sold      integer;
    v_event     uuid;
    v_seating   text;
    v_inflight  integer;
    v_free      integer;
BEGIN
    -- FOR UPDATE is the whole fix: one caller at a time per tier, so two
    -- buyers cannot both read the same last ticket. Each PostgREST rpc() is its
    -- own committed transaction, so by the time a second caller takes this lock
    -- the first one's rows are committed and visible below.
    SELECT t.quantity_total, t.quantity_sold, t.event_id
      INTO v_total, v_sold, v_event
      FROM ticket_tiers t
     WHERE t.id = p_tier_id
       FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', false, 'code', 'TIER_NOT_FOUND');
    END IF;

    SELECT e.seating_type::text INTO v_seating FROM events e WHERE e.id = v_event;

    -- SEATED: unchanged, deliberately. The SEAT is the real inventory there and
    -- assign_seats_to_intent already claims it atomically; frozen until
    -- TRESPASSING runs 2026-12-19.
    IF v_seating IS DISTINCT FROM 'general_admission' THEN
        RETURN jsonb_build_object('ok', true, 'scope', 'seated_unchanged');
    END IF;

    IF v_total IS NULL OR v_total <= 0 THEN
        RETURN jsonb_build_object('ok', true, 'scope', 'uncapped');
    END IF;

    -- IN FLIGHT = holds a place, but quantity_sold cannot see it yet.
    SELECT COALESCE(sum(pi.quantity), 0) INTO v_inflight
      FROM purchase_intents pi
     WHERE pi.tier_id = p_tier_id
       AND pi.id IS DISTINCT FROM p_intent_id
       AND (
            -- still paying; an expired hold is gone, so it does not count
            (pi.status::text = 'pending'
             AND (pi.expires_at IS NULL OR pi.expires_at > now()))
            -- paid (or free-completed) but tickets not stamped yet. No expiry
            -- test: the money decides, not the clock.
         OR pi.status::text = 'completed'
       )
       -- ⚠ THIS PREDICATE MUST MIRROR update_tier_quantity_sold EXACTLY,
       -- tier_id included. Dropping the tier_id match is what made run 2 count
       -- zero: reserve_tickets' 'reserved' rows carry tier_id NULL, so they
       -- satisfy a status-only test while contributing nothing to
       -- quantity_sold.
       AND NOT EXISTS (
            SELECT 1 FROM tickets t
             WHERE t.purchase_intent_id = pi.id
               AND t.tier_id = p_tier_id
               AND t.status::text NOT IN ('available', 'cancelled', 'refunded')
       );

    v_free := v_total - v_sold - v_inflight;

    IF p_quantity > v_free THEN
        RETURN jsonb_build_object(
            'ok', false, 'code', 'SOLD_OUT',
            'sold', v_sold, 'in_flight', v_inflight,
            'total', v_total, 'available', GREATEST(v_free, 0)
        );
    END IF;

    -- Stamp LAST, under the lock: this is what makes the order visible to
    -- every caller that takes the lock after us.
    UPDATE purchase_intents SET tier_id = p_tier_id WHERE id = p_intent_id;

    RETURN jsonb_build_object('ok', true, 'sold', v_sold, 'in_flight', v_inflight,
                              'total', v_total, 'available', v_free - p_quantity);
END;
$function$;

-- 4. Restore scan_ticket exactly.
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

-- 5. Drop the distribution functions.
drop function if exists public.dist_create_batch(uuid, uuid, integer, uuid);
drop function if exists public.dist_preview_sale(uuid, text);
drop function if exists public.dist_activate(uuid, text, bigint, text, uuid);
drop function if exists public.dist_void(uuid, uuid[], text, uuid);
drop function if exists public.dist_summary(uuid);
drop function if exists public.dist_batch_detail(uuid, text);
drop function if exists public.dist_history(uuid);
drop function if exists public.dist_export_batch(uuid, text);
drop function if exists public.dist_role(uuid);
drop function if exists public.dist_begin(uuid, text, uuid, jsonb);
drop function if exists public.dist_finish(uuid, text, uuid, jsonb);
drop function if exists public.tier_inflight_units(uuid);

-- 6. Drop the tables (children first).
drop table if exists public.physical_exports;
drop table if exists public.physical_sales;
drop table if exists public.physical_ticket_credentials;
drop table if exists public.physical_tickets;
drop table if exists public.physical_batches;
drop table if exists public.distribution_requests;
drop table if exists public.distribution_audit;
drop table if exists public.distribution_events;

-- 7. Tier column + constraints.
alter table public.ticket_tiers drop constraint if exists ticket_tiers_sold_plus_allocated;
alter table public.ticket_tiers drop constraint if exists ticket_tiers_allocated_nonneg;
alter table public.ticket_tiers drop column if exists quantity_allocated;

commit;
