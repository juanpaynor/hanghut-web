-- STEP 8 TEST — one atomic DO block. Captures the ticket page's answer for the
-- 25 most recent orders (TRESPASSING's included), installs the new
-- get_ticket_order from the DEPLOY file's exact text, and proves every one of
-- them comes back IDENTICAL apart from the new "night": null. Then proves a
-- night order shows its night. RAISES at the end so everything rolls back.
-- Success = 'ALL 6 CHECKS PASSED (rolled back)'.
do $test$
declare
  v_picc uuid := '9650bdf7-3dce-4faf-a407-e6ade364a264';
  v_tres uuid := '932bd447-a2ed-4137-9ed4-d2729ec20f76';
  v_old jsonb := '{}'::jsonb;
  v_tok uuid; v_r jsonb; v_n int := 0;
  v_intent uuid; v_intent_tok uuid; v_night uuid;
  v_log text := '';
begin
  perform set_config('lock_timeout', '3s', true);

  -- 0. the live function is the one this was written against
  if md5(pg_get_functiondef('public.get_ticket_order(uuid)'::regprocedure)) <> '01505af373f1081af162677fbd4570fa' then
    raise exception 'TEST 0 FAILED: get_ticket_order changed since it was read';
  end if;
  v_log := v_log || ' 0:ok';

  -- BEFORE: today's answers for the 25 newest orders that have a ticket page,
  -- plus 5 of TRESPASSING's
  for v_tok in
    select x.t from (
      (select access_token as t from purchase_intents where access_token is not null order by created_at desc limit 25)
      union
      (select access_token from purchase_intents where access_token is not null and event_id = v_tres order by created_at desc limit 5)
    ) x
  loop
    v_old := v_old || jsonb_build_object(v_tok::text, public.get_ticket_order(v_tok)::jsonb);
  end loop;
  if (select count(*) from jsonb_object_keys(v_old)) < 20 then raise exception 'TEST SETUP FAILED: too few orders'; end if;

  -- ── install EXACTLY as the deploy file does ──
CREATE OR REPLACE FUNCTION public.get_ticket_order(p_token uuid)
 RETURNS json
 LANGUAGE sql
 STABLE SECURITY DEFINER
AS $function$
  SELECT CASE WHEN pi.id IS NULL THEN NULL ELSE json_build_object(
    'order_id', pi.id,
    'buyer_name', COALESCE(pi.guest_name, u.display_name),
    'event', json_build_object(
      'id', e.id,
      'title', e.title,
      'venue_name', e.venue_name,
      'start_datetime', e.start_datetime,
      'end_datetime', e.end_datetime,
      'cover_image_url', e.cover_image_url,
      'is_online', e.is_online,
      'online_url', CASE
        WHEN e.is_online AND pi.status = 'completed' THEN oa.join_url
        ELSE NULL
      END
    ),
    -- Multi-night seated events: the night this order is for. NULL otherwise.
    'night', CASE WHEN o.id IS NULL THEN NULL ELSE json_build_object(
      'id', o.id,
      'starts_at', o.starts_at,
      'ends_at', o.ends_at,
      'status', o.status
    ) END,
    'organizer', json_build_object(
      'name', p.business_name,
      'logo_url', p.profile_photo_url,
      'branding', p.branding
    ),
    'tickets', (
      SELECT COALESCE(json_agg(json_build_object(
        'id', t.id,
        'ticket_number', t.ticket_number,
        'qr_code', t.qr_code,
        'status', t.status,
        'tier', COALESCE(tt.name, t.tier),
        'tier_sort', tt.sort_order,
        'seat_info', t.seat_info
      ) ORDER BY t.created_at, t.id), '[]'::json)
      FROM tickets t
      LEFT JOIN ticket_tiers tt ON tt.id = t.tier_id
      WHERE t.purchase_intent_id = pi.id
        AND t.status::text IN ('valid','used','confirmed','approved')
    ),
    'badges', (
      SELECT COALESCE(json_agg(json_build_object(
        'id', b.id,
        'name', b.name,
        'description', b.description,
        'tier', b.tier,
        'art_url', CASE WHEN b.art_suppressed THEN NULL ELSE b.art_url END,
        'holder_count', b.holder_count,
        'earned_at', ucb.earned_at
      ) ORDER BY ucb.earned_at DESC), '[]'::json)
      FROM user_creator_badges ucb
      JOIN creator_badges b ON b.id = ucb.badge_id
      WHERE ucb.buyer_email = lower(COALESCE(u.email, pi.guest_email))
        AND b.organizer_id = e.organizer_id
        AND b.is_active
    )
  ) END
  FROM purchase_intents pi
  JOIN events e ON e.id = pi.event_id
  LEFT JOIN event_online_access oa ON oa.event_id = e.id
  LEFT JOIN partners p ON p.id = e.organizer_id
  LEFT JOIN users u ON u.id = pi.user_id
  LEFT JOIN event_occurrences o ON o.id = pi.occurrence_id
  WHERE pi.access_token = p_token;
$function$;

  -- 1. every existing order: identical apart from the new key, and that key is null
  for v_tok in select k::uuid from jsonb_object_keys(v_old) k loop
    v_r := public.get_ticket_order(v_tok)::jsonb;
    if (v_r - 'night') is distinct from (v_old -> v_tok::text) then
      raise exception 'TEST 1 FAILED: order % changed: % vs %', v_tok, v_r, v_old -> v_tok::text;
    end if;
    if not (v_r ? 'night') or v_r -> 'night' <> 'null'::jsonb then
      raise exception 'TEST 1 FAILED: order % has a night: %', v_tok, v_r -> 'night';
    end if;
    v_n := v_n + 1;
  end loop;
  v_log := v_log || ' 1:ok(' || v_n || ' orders)';

  -- 2. an unknown token still returns nothing
  if public.get_ticket_order(gen_random_uuid()) is not null then raise exception 'TEST 2 FAILED'; end if;
  v_log := v_log || ' 2:ok';

  -- 3. a NIGHT order shows its night
  select id, access_token into v_intent, v_intent_tok
    from purchase_intents where event_id = v_picc and access_token is not null order by created_at desc limit 1;
  if v_intent is null then raise exception 'TEST SETUP FAILED: no PICC order'; end if;
  insert into event_occurrences (event_id, starts_at, ends_at)
    values (v_picc, '2027-01-23 11:00+00', '2027-01-23 16:00+00') returning id into v_night;
  update purchase_intents set occurrence_id = v_night where id = v_intent;
  v_r := public.get_ticket_order(v_intent_tok)::jsonb;
  if v_r -> 'night' ->> 'id' is distinct from v_night::text
     or (v_r -> 'night' ->> 'starts_at')::timestamptz <> '2027-01-23 11:00+00'::timestamptz then
    raise exception 'TEST 3 FAILED: %', v_r -> 'night';
  end if;
  -- ...and nothing else about that order moved
  if (v_r - 'night') is distinct from (public.get_ticket_order(v_intent_tok)::jsonb - 'night') then
    raise exception 'TEST 3 FAILED: unstable output';
  end if;
  v_log := v_log || ' 3:ok';

  -- 4. still SECURITY DEFINER + STABLE, and the public can still call it (the ticket page runs as anon)
  if not (select prosecdef from pg_proc where oid = 'public.get_ticket_order(uuid)'::regprocedure)
     or (select provolatile from pg_proc where oid = 'public.get_ticket_order(uuid)'::regprocedure) <> 's'
     or not has_function_privilege('anon', 'public.get_ticket_order(uuid)', 'execute') then
    raise exception 'TEST 4 FAILED: security or grants changed';
  end if;
  v_log := v_log || ' 4:ok';

  -- 5. only ONE get_ticket_order exists (no accidental second version)
  if (select count(*) from pg_proc where proname = 'get_ticket_order' and pronamespace = 'public'::regnamespace) <> 1 then
    raise exception 'TEST 5 FAILED: more than one get_ticket_order';
  end if;
  v_log := v_log || ' 5:ok';

  raise exception 'ALL 6 CHECKS PASSED (rolled back):%', v_log;
end
$test$;
