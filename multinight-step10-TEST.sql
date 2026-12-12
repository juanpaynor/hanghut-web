-- STEP 10 TEST — one atomic DO block. Installs the new get_user_tickets from the
-- DEPLOY file's exact text, compares it with the live one on real users, then
-- installs the ROLLBACK text and checks it restores the live function to the
-- byte. Finally RAISES on purpose so everything rolls back.
-- Success is the message 'ALL 7 CHECKS PASSED (rolled back)'. Nothing persists.
do $test$
declare
  v_night_user uuid;
  v_plain_user uuid;
  v_n int; v_log text := '';
begin
  -- a buyer who holds night tickets (the PICC e2e tickets)
  select user_id into v_night_user from tickets
   where occurrence_id is not null and user_id is not null limit 1;
  -- an ordinary buyer with a few hundred tickets at most (stays under the LIMIT)
  select user_id into v_plain_user from tickets
   where user_id is not null and user_id <> v_night_user
   group by user_id having count(*) between 5 and 500
   order by count(*) desc limit 1;
  if v_night_user is null or v_plain_user is null then
    raise exception 'TEST SETUP FAILED: no test users';
  end if;

  -- what the LIVE function returns today
  create temp table s10_old_night on commit drop as select * from public.get_user_tickets(v_night_user, 1000, 0);
  create temp table s10_old_plain on commit drop as select * from public.get_user_tickets(v_plain_user, 1000, 0);

  -- ── install exactly what the DEPLOY file installs ──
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

  create temp table s10_new_night on commit drop as select * from public.get_user_tickets(v_night_user, 1000, 0);
  create temp table s10_new_plain on commit drop as select * from public.get_user_tickets(v_plain_user, 1000, 0);

  -- 1. the 17 old columns come first, same names and types, then the 3 new ones
  if pg_get_function_result('public.get_user_tickets(uuid,integer,integer)'::regprocedure) <>
     'TABLE(id uuid, ticket_number text, qr_code text, status ticket_status, event_id uuid, event_title text, event_venue text, event_start timestamp with time zone, event_end timestamp with time zone, event_cover_image text, checked_in_at timestamp with time zone, purchase_date timestamp with time zone, price_paid numeric, tier text, seat_info jsonb, event_is_online boolean, order_access_token uuid, occurrence_id uuid, night_starts_at timestamp with time zone, night_ends_at timestamp with time zone)' then
    raise exception 'TEST 1 FAILED: column list is %', pg_get_function_result('public.get_user_tickets(uuid,integer,integer)'::regprocedure);
  end if;
  v_log := v_log || ' 1:ok';

  -- 2. ordinary buyer: the same rows, the same 17 values, nothing added or lost
  select count(*) into v_n from (
    (select id, ticket_number, qr_code, status, event_id, event_title, event_venue, event_start, event_end, event_cover_image, checked_in_at, purchase_date, price_paid, tier, seat_info, event_is_online, order_access_token from s10_old_plain except all select id, ticket_number, qr_code, status, event_id, event_title, event_venue, event_start, event_end, event_cover_image, checked_in_at, purchase_date, price_paid, tier, seat_info, event_is_online, order_access_token from s10_new_plain)
    union all
    (select id, ticket_number, qr_code, status, event_id, event_title, event_venue, event_start, event_end, event_cover_image, checked_in_at, purchase_date, price_paid, tier, seat_info, event_is_online, order_access_token from s10_new_plain except all select id, ticket_number, qr_code, status, event_id, event_title, event_venue, event_start, event_end, event_cover_image, checked_in_at, purchase_date, price_paid, tier, seat_info, event_is_online, order_access_token from s10_old_plain)) d;
  if v_n <> 0 or (select count(*) from s10_new_plain) = 0 then
    raise exception 'TEST 2 FAILED: % rows differ for an ordinary buyer', v_n;
  end if;
  v_log := v_log || ' 2:ok(' || (select count(*) from s10_new_plain) || ' rows)';

  -- 3. ordinary buyer: all three night columns are NULL
  if exists (select 1 from s10_new_plain
             where occurrence_id is not null or night_starts_at is not null or night_ends_at is not null) then
    raise exception 'TEST 3 FAILED: a single-night ticket got a night';
  end if;
  v_log := v_log || ' 3:ok';

  -- 4. night buyer: the same rows and the same 17 values as before
  select count(*) into v_n from (
    (select id, ticket_number, qr_code, status, event_id, event_title, event_venue, event_start, event_end, event_cover_image, checked_in_at, purchase_date, price_paid, tier, seat_info, event_is_online, order_access_token from s10_old_night except all select id, ticket_number, qr_code, status, event_id, event_title, event_venue, event_start, event_end, event_cover_image, checked_in_at, purchase_date, price_paid, tier, seat_info, event_is_online, order_access_token from s10_new_night)
    union all
    (select id, ticket_number, qr_code, status, event_id, event_title, event_venue, event_start, event_end, event_cover_image, checked_in_at, purchase_date, price_paid, tier, seat_info, event_is_online, order_access_token from s10_new_night except all select id, ticket_number, qr_code, status, event_id, event_title, event_venue, event_start, event_end, event_cover_image, checked_in_at, purchase_date, price_paid, tier, seat_info, event_is_online, order_access_token from s10_old_night)) d;
  if v_n <> 0 then
    raise exception 'TEST 4 FAILED: % rows differ for the night buyer', v_n;
  end if;
  v_log := v_log || ' 4:ok';

  -- 5. night buyer: every night ticket carries ITS night, matching event_occurrences
  select count(*) into v_n
    from s10_new_night n join tickets t on t.id = n.id
    left join event_occurrences o on o.id = t.occurrence_id
   where n.occurrence_id is distinct from t.occurrence_id
      or n.night_starts_at is distinct from o.starts_at
      or n.night_ends_at   is distinct from o.ends_at;
  if v_n <> 0 or not exists (select 1 from s10_new_night where night_starts_at is not null) then
    raise exception 'TEST 5 FAILED: % night rows wrong (or no night rows at all)', v_n;
  end if;
  v_log := v_log || ' 5:ok(' || (select count(*) from s10_new_night where occurrence_id is not null) || ' night tickets)';

  -- 6. grants exactly as today: PUBLIC, anon, authenticated, service_role
  if not (has_function_privilege('anon', 'public.get_user_tickets(uuid,integer,integer)', 'execute')
      and has_function_privilege('authenticated', 'public.get_user_tickets(uuid,integer,integer)', 'execute')
      and has_function_privilege('service_role', 'public.get_user_tickets(uuid,integer,integer)', 'execute')
      and (select proacl::text like '%"=X/%' or proacl::text like '%,=X/%' or proacl::text like '{=X/%'
             from pg_proc where oid = 'public.get_user_tickets(uuid,integer,integer)'::regprocedure)) then
    raise exception 'TEST 6 FAILED: grants changed';
  end if;
  v_log := v_log || ' 6:ok';

  -- ── 7. the ROLLBACK file's text restores today's function to the byte ──
  drop function public.get_user_tickets(uuid, integer, integer);
CREATE FUNCTION public.get_user_tickets(user_id_param uuid DEFAULT NULL::uuid, p_limit integer DEFAULT 1000, p_offset integer DEFAULT 0)
 RETURNS TABLE(id uuid, ticket_number text, qr_code text, status ticket_status, event_id uuid, event_title text, event_venue text, event_start timestamp with time zone, event_end timestamp with time zone, event_cover_image text, checked_in_at timestamp with time zone, purchase_date timestamp with time zone, price_paid numeric, tier text, seat_info jsonb, event_is_online boolean, order_access_token uuid)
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
    CASE WHEN e.is_online THEN pi.access_token ELSE NULL END AS order_access_token
  FROM tickets t
  JOIN events e ON t.event_id = e.id
  LEFT JOIN purchase_intents pi ON t.purchase_intent_id = pi.id
  WHERE t.user_id = v_uid
     OR (t.user_id IS NULL AND v_email IS NOT NULL
         AND lower(trim(t.guest_email)) = v_email)
  ORDER BY t.created_at DESC
  LIMIT p_limit OFFSET p_offset;
END;
$function$;
  revoke all on function public.get_user_tickets(uuid, integer, integer) from public, anon, authenticated, service_role;
  grant execute on function public.get_user_tickets(uuid, integer, integer) to public, anon, authenticated, service_role;
  if (select md5(pg_get_functiondef('public.get_user_tickets(uuid,integer,integer)'::regprocedure)))
     <> 'b820f9619ba191b10ca836519f737a42' then
    raise exception 'TEST 7 FAILED: rollback does not restore the live function exactly';
  end if;
  v_log := v_log || ' 7:ok';

  raise exception 'ALL 7 CHECKS PASSED (rolled back):%', v_log;
end
$test$;
