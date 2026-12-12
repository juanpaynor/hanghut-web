-- MULTI-NIGHT STEP 10 — get_user_tickets gains the ticket's NIGHT (app ask 3, #410/#411/#412)
--
-- WHAT: appends 3 columns to the END of get_user_tickets:
--         occurrence_id uuid, night_starts_at timestamptz, night_ends_at timestamptz
--       All 17 existing columns keep their name, type and position. The 3 new
--       ones are NULL on every ticket of a single-night event (84,932 of 84,936
--       tickets today).
-- WHY DROP + CREATE: it RETURNS TABLE, and Postgres cannot change a function's
--       result columns with CREATE OR REPLACE.
-- CALLERS: the app only (by column name over PostgREST, confirmed in #412). The
--       web calls it nowhere. Nothing in the database depends on it (pg_depend).
-- GRANTS: restored EXACTLY as they are today (PUBLIC, anon, authenticated,
--       service_role). No access change in either direction.
-- ROLLBACK: rollback/before_multinight_step10_2026-12-12.sql
--       (restores md5 b820f9619ba191b10ca836519f737a42)
-- Run as ONE paste. The transaction means the app never sees the function missing.

begin;

drop function public.get_user_tickets(uuid, integer, integer);

CREATE FUNCTION public.get_user_tickets(user_id_param uuid DEFAULT NULL::uuid, p_limit integer DEFAULT 1000, p_offset integer DEFAULT 0)
 RETURNS TABLE(id uuid, ticket_number text, qr_code text, status ticket_status, event_id uuid, event_title text, event_venue text, event_start timestamp with time zone, event_end timestamp with time zone, event_cover_image text, checked_in_at timestamp with time zone, purchase_date timestamp with time zone, price_paid numeric, tier text, seat_info jsonb, event_is_online boolean, order_access_token uuid,
               occurrence_id uuid, night_starts_at timestamp with time zone, night_ends_at timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_uid   uuid := COALESCE(auth.uid(), user_id_param);
  v_email text;
BEGIN
  SELECT lower(trim(au.email)) INTO v_email
  FROM auth.users au
  WHERE au.id = v_uid
    AND au.email_confirmed_at IS NOT NULL;

  RETURN QUERY
  SELECT
    t.id, t.ticket_number, t.qr_code, t.status,
    e.id AS event_id, e.title AS event_title, e.venue_name AS event_venue,
    e.start_datetime AS event_start, e.end_datetime AS event_end,
    e.cover_image_url AS event_cover_image,
    t.checked_in_at, t.created_at AS purchase_date,
    -- WHAT THEY ACTUALLY PAID, per ticket.
    --
    -- This was COALESCE(pi.unit_price, e.ticket_price), i.e. the tier's LIST
    -- price, which ignores any discount. A fully comped ticket (unit_price
    -- 1000, discount_amount 1000, total_amount 0) displayed as "Amount Paid
    -- PHP 1,000" in the app -- reported 2026-11-21 alongside the recycled-ticket
    -- incident. total_amount is the figure that actually left the buyer's
    -- pocket, so a free ticket now reads 0.
    --
    -- Divided by quantity because this column is per TICKET, not per order, and
    -- it therefore includes that ticket's share of the platform fee. NULLIF
    -- guards a 0-quantity row; a ticket with no intent at all (box office,
    -- offline, kiosk) still falls back to the event price as before.
    COALESCE(
      round(pi.total_amount / NULLIF(pi.quantity, 0), 2),
      e.ticket_price
    ) AS price_paid,
    t.tier, t.seat_info,
    COALESCE(e.is_online, false) AS event_is_online,
    CASE WHEN e.is_online THEN pi.access_token ELSE NULL END AS order_access_token,
    -- THE NIGHT (multi-night events, step 10). Appended, never inserted, so
    -- every existing column keeps its name and position. NULL on every ticket
    -- of a single-night event, which is every ticket bar a handful. The app
    -- buckets upcoming vs past on night_starts_at when present, event_start
    -- otherwise. night_ends_at may be NULL for a night with no set end.
    t.occurrence_id,
    o.starts_at AS night_starts_at,
    o.ends_at   AS night_ends_at
  FROM tickets t
  JOIN events e ON t.event_id = e.id
  LEFT JOIN purchase_intents pi ON t.purchase_intent_id = pi.id
  LEFT JOIN event_occurrences o ON o.id = t.occurrence_id
  WHERE t.user_id = v_uid
     OR (t.user_id IS NULL AND v_email IS NOT NULL
         AND lower(trim(t.guest_email)) = v_email)
  ORDER BY t.created_at DESC
  LIMIT p_limit OFFSET p_offset;
END;
$function$;

revoke all on function public.get_user_tickets(uuid, integer, integer) from public, anon, authenticated, service_role;
grant execute on function public.get_user_tickets(uuid, integer, integer) to public, anon, authenticated, service_role;

commit;

-- After it runs, this should return 20 and false:
-- select pronargs, (select count(*) from unnest(proallargtypes)) - pronargs as result_cols,
--        md5(pg_get_functiondef(oid)) = 'b820f9619ba191b10ca836519f737a42' as still_old
-- from pg_proc where proname = 'get_user_tickets';
