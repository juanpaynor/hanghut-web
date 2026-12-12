-- SHOW ANSWERS ON THE TICKET — TEST. One atomic DO block on the HIDDEN test event
-- "Revel At The Palace"; RAISES at the end so everything rolls back.
-- Success is 'ALL 7 CHECKS PASSED (rolled back)'. Nothing persists.
do $test$
declare
  v_revel uuid := '266b9025-5970-453f-867d-09bcb76e5dba';
  v_tier uuid; v_pi uuid; v_tok uuid; v_reg uuid; t1 uuid; t2 uuid;
  q_drink uuid; q_table uuid; q_phone uuid; q_other uuid;
  r jsonb; a jsonb; v_n int; v_log text := '';
begin
  if md5(pg_get_functiondef('public.get_ticket_order'::regproc)) <> '83642478beb26d40cbc7bec318eb8443' then
    raise exception 'TEST SETUP FAILED: get_ticket_order changed since this was written';
  end if;

  -- what the LIVE ticket page returns for 50 recent real orders
  create temp table s_old on commit drop as
    select pi.access_token tok, public.get_ticket_order(pi.access_token)::jsonb j
      from purchase_intents pi
     where pi.status = 'completed'
       and exists (select 1 from tickets t where t.purchase_intent_id = pi.id)
     order by pi.created_at desc limit 50;

  -- ── install exactly what the DEPLOY file installs ──
alter table public.registration_questions
  add column if not exists show_on_ticket boolean not null default false;

CREATE OR REPLACE FUNCTION public.get_ticket_display_answers(p_ticket_id uuid)
 RETURNS json
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  -- The answers printed on ONE ticket: only questions the organizer marked
  -- show_on_ticket, only questions that apply to this ticket's tier.
  -- Used by get_ticket_order (the ticket page) and by the door scanner, so
  -- both always say the same thing.
  --
  -- Which answer belongs to this ticket:
  --   1. one saved against this exact ticket (the attendee-details link), else
  --   2. a per-attendee question: the people this ticket holds. Checkout asks
  --      quantity x admits_count people, numbered 1..N; ticket k of the order
  --      (ordered as the ticket page orders them) holds people
  --      (k-1)*admits+1 .. k*admits. One person on an ordinary ticket, the
  --      whole party on a table.
  --   3. an order-level question: the order's one answer, on every ticket.
  WITH tk AS (
    SELECT t.id, t.event_id, t.tier_id, t.purchase_intent_id, t.created_at,
           GREATEST(1, COALESCE(tt.admits_count, 1)) AS admits,
           COALESCE(
             t.registration_id,
             (SELECT r.id FROM purchase_intents pi
                JOIN event_registrations r ON r.id::text = pi.metadata->>'registration_id'
               WHERE pi.id = t.purchase_intent_id),
             (SELECT r.id FROM event_registrations r
               WHERE r.purchase_intent_id = t.purchase_intent_id
               ORDER BY r.created_at DESC LIMIT 1)
           ) AS reg_id
      FROM tickets t
      LEFT JOIN ticket_tiers tt ON tt.id = t.tier_id
     WHERE t.id = p_ticket_id
  ),
  pos AS (
    SELECT tk.*,
           CASE WHEN tk.purchase_intent_id IS NULL THEN 1 ELSE
             1 + (SELECT count(*) FROM tickets s
                   WHERE s.purchase_intent_id = tk.purchase_intent_id
                     AND s.status::text IN ('valid','used','confirmed','approved')
                     AND (s.created_at, s.id) < (tk.created_at, tk.id))
           END AS k
      FROM tk
  )
  SELECT COALESCE(json_agg(json_build_object(
           'question_id', q.id,
           'label',       q.label,
           'values',      v.vals
         ) ORDER BY q.display_order, q.id), '[]'::json)
    FROM pos
    JOIN registration_questions q ON q.event_id = pos.event_id
    CROSS JOIN LATERAL (
      SELECT COALESCE(
        (SELECT json_agg(a.answer ORDER BY a.attendee_index NULLS FIRST)
           FROM registration_answers a
          WHERE a.question_id = q.id AND a.ticket_id = pos.id
            AND nullif(trim(a.answer), '') IS NOT NULL),
        CASE WHEN q.per_attendee THEN
          (SELECT json_agg(a.answer ORDER BY a.attendee_index)
             FROM registration_answers a
            WHERE a.registration_id = pos.reg_id AND a.question_id = q.id
              AND a.ticket_id IS NULL
              AND a.attendee_index BETWEEN (pos.k - 1) * pos.admits + 1 AND pos.k * pos.admits
              AND nullif(trim(a.answer), '') IS NOT NULL)
        ELSE
          (SELECT json_agg(a.answer)
             FROM registration_answers a
            WHERE a.registration_id = pos.reg_id AND a.question_id = q.id
              AND a.ticket_id IS NULL AND a.attendee_index IS NULL
              AND nullif(trim(a.answer), '') IS NOT NULL)
        END
      ) AS vals
    ) v
   WHERE q.show_on_ticket
     AND q.question_type NOT IN ('section', 'file')
     AND (q.tier_ids IS NULL OR jsonb_typeof(q.tier_ids) <> 'array'
          OR jsonb_array_length(q.tier_ids) = 0
          OR q.tier_ids ? pos.tier_id::text)
     AND v.vals IS NOT NULL;
$function$;

revoke all on function public.get_ticket_display_answers(uuid) from public, anon, authenticated;
grant execute on function public.get_ticket_display_answers(uuid) to service_role;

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
        'seat_info', t.seat_info,
        -- Answers the organizer marked "Show on ticket", for THIS ticket's
        -- person (or people, on a table). Empty array when there are none.
        'answers', public.get_ticket_display_answers(t.id)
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

  -- 1. the 50 real orders: identical apart from the new key, and every answers list empty
  select count(*) into v_n
    from s_old o
   where (select jsonb_set(o.j, '{tickets}', coalesce((
            select jsonb_agg(e - 'answers' order by ord)
              from jsonb_array_elements(public.get_ticket_order(o.tok)::jsonb->'tickets') with ordinality x(e, ord)), '[]'::jsonb)))
         is distinct from o.j
      or exists (select 1 from jsonb_array_elements(public.get_ticket_order(o.tok)::jsonb->'tickets') e
                  where e->'answers' <> '[]'::jsonb);
  if v_n <> 0 or (select count(*) from s_old) = 0 then
    raise exception 'TEST 1 FAILED: % real orders changed', v_n;
  end if;
  v_log := v_log || ' 1:ok(' || (select count(*) from s_old) || ' orders unchanged)';

  -- ── fixtures: a 2-ticket order on a tier that admits 2, so 4 people ──
  select id into v_tier from ticket_tiers where event_id = v_revel order by id limit 1;
  update ticket_tiers set admits_count = 2 where id = v_tier;
  insert into purchase_intents (event_id, quantity, unit_price, subtotal, platform_fee, total_amount, expires_at, guest_email, guest_name)
  values (v_revel, 2, 0, 0, 0, 0, now() + interval '1 hour', 'showonticket-test@example.com', 'Show Test')
  returning id, access_token into v_pi, v_tok;
  select id into t1 from tickets where event_id = v_revel and status = 'available' and seat_id is null order by id limit 1;
  select id into t2 from tickets where event_id = v_revel and status = 'available' and seat_id is null and id <> t1 order by id limit 1;
  insert into event_registrations (event_id, guest_email, guest_name, tier_id, status, purchase_intent_id)
  values (v_revel, 'showonticket-test@example.com', 'Show Test', v_tier, 'auto_approved', v_pi) returning id into v_reg;
  -- t1 links by tickets.registration_id; t2 does NOT, so it must be found via the order
  update tickets set status = 'valid', tier_id = v_tier, purchase_intent_id = v_pi,
                     registration_id = case when id = t1 then v_reg else null end,
                     created_at = case when id = t1 then now() - interval '2 min' else now() - interval '1 min' end
   where id in (t1, t2);

  insert into registration_questions (event_id, label, question_type, per_attendee, show_on_ticket, display_order)
    values (v_revel, 'Drink', 'single_choice', true, true, 1) returning id into q_drink;
  insert into registration_questions (event_id, label, question_type, per_attendee, show_on_ticket, display_order)
    values (v_revel, 'Table name', 'short_text', false, true, 2) returning id into q_table;
  insert into registration_questions (event_id, label, question_type, per_attendee, show_on_ticket, display_order)
    values (v_revel, 'Phone', 'short_text', true, false, 3) returning id into q_phone;
  insert into registration_questions (event_id, label, question_type, per_attendee, show_on_ticket, display_order, tier_ids)
    values (v_revel, 'Other tier only', 'short_text', false, true, 4, jsonb_build_array(gen_random_uuid()::text)) returning id into q_other;

  insert into registration_answers (registration_id, question_id, answer, attendee_index) values
    (v_reg, q_drink, 'Coke', 1), (v_reg, q_drink, 'Sprite', 2), (v_reg, q_drink, 'Beer', 3), (v_reg, q_drink, 'Water', 4),
    (v_reg, q_table, 'VIP', null),
    (v_reg, q_phone, '0917 000 0000', 1),
    (v_reg, q_other, 'should not show', null);

  -- 2. ticket 1 holds people 1-2, ticket 2 holds people 3-4; order-level on both
  a := public.get_ticket_display_answers(t1)::jsonb;
  if a <> jsonb_build_array(
       jsonb_build_object('question_id', q_drink, 'label', 'Drink', 'values', jsonb_build_array('Coke','Sprite')),
       jsonb_build_object('question_id', q_table, 'label', 'Table name', 'values', jsonb_build_array('VIP'))) then
    raise exception 'TEST 2 FAILED (ticket 1): %', a; end if;
  a := public.get_ticket_display_answers(t2)::jsonb;
  if a <> jsonb_build_array(
       jsonb_build_object('question_id', q_drink, 'label', 'Drink', 'values', jsonb_build_array('Beer','Water')),
       jsonb_build_object('question_id', q_table, 'label', 'Table name', 'values', jsonb_build_array('VIP'))) then
    raise exception 'TEST 2 FAILED (ticket 2, found via the order): %', a; end if;
  v_log := v_log || ' 2:ok';

  -- 3. 'Phone' (switched off) and the other tier's question never appear
  if public.get_ticket_display_answers(t1)::text like '%0917%'
     or public.get_ticket_display_answers(t1)::text like '%should not show%' then
    raise exception 'TEST 3 FAILED: a hidden answer leaked onto the ticket'; end if;
  v_log := v_log || ' 3:ok';

  -- 4. an answer saved against the exact ticket (attendee link) wins for that ticket
  insert into registration_answers (registration_id, question_id, ticket_id, answer) values (v_reg, q_drink, t2, 'Juice');
  a := public.get_ticket_display_answers(t2)::jsonb;
  if a->0->'values' <> jsonb_build_array('Juice') then raise exception 'TEST 4 FAILED: %', a; end if;
  v_log := v_log || ' 4:ok';

  -- 5. the ticket page carries the same answers, per ticket, in ticket order
  r := public.get_ticket_order(v_tok)::jsonb;
  if r->'tickets'->0->'answers'->0->'values' <> jsonb_build_array('Coke','Sprite')
     or r->'tickets'->1->'answers'->0->'values' <> jsonb_build_array('Juice') then
    raise exception 'TEST 5 FAILED: %', r->'tickets'; end if;
  v_log := v_log || ' 5:ok';

  -- 6. grants: the helper is server-only; the ticket page is still public
  if has_function_privilege('anon', 'public.get_ticket_display_answers(uuid)', 'execute')
     or has_function_privilege('authenticated', 'public.get_ticket_display_answers(uuid)', 'execute')
     or not has_function_privilege('service_role', 'public.get_ticket_display_answers(uuid)', 'execute')
     or not has_function_privilege('anon', 'public.get_ticket_order(uuid)', 'execute') then
    raise exception 'TEST 6 FAILED: grants'; end if;
  v_log := v_log || ' 6:ok';

  -- ── 7. the ROLLBACK file's text restores today's ticket page to the byte ──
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
  if md5(pg_get_functiondef('public.get_ticket_order'::regproc)) <> '83642478beb26d40cbc7bec318eb8443' then
    raise exception 'TEST 7 FAILED: rollback does not restore get_ticket_order exactly'; end if;
  v_log := v_log || ' 7:ok';

  raise exception 'ALL 7 CHECKS PASSED (rolled back):%', v_log;
end
$test$;
