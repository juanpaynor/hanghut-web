-- GUEST DETAILS LATER — TEST. One atomic DO block on the HIDDEN test event
-- "Revel At The Palace"; RAISES at the end so everything rolls back.
-- Runs the DEPLOY file's exact text, then 9 checks, then the ROLLBACK's
-- restore. Success is 'ALL 9 CHECKS PASSED (rolled back)'. Nothing persists.
do $test$
declare
  v_revel uuid := '266b9025-5970-453f-867d-09bcb76e5dba';
  v_tier uuid; v_pi uuid; v_tok uuid; v_reg uuid; v_ids uuid[];
  t1 uuid; t2 uuid; t3 uuid; q_name uuid; q_phone uuid;
  v_sub text; r jsonb; s jsonb; v_n int; v_log text := ''; v_def record;
begin
  -- legacy behaviour BEFORE: 40 real tickets whose orders never used per-person checkout
  create temp table g_old on commit drop as
    select t.id, public.ticket_detail_status(t.id) st
      from tickets t
     where t.registration_id is not null and t.status::text in ('valid','used')
       and not exists (select 1 from registration_answers a where a.registration_id = t.registration_id and a.attendee_index is not null)
     order by t.created_at desc limit 40;

  -- ── install exactly what the DEPLOY file installs ──
  execute $deploybody$

create schema if not exists backup;
revoke all on schema backup from public, anon, authenticated;
create table backup.fn_defs_guest_details_20261214 as
  select p.oid::regprocedure::text as sig, pg_get_functiondef(p.oid) as def
    from pg_proc p
   where p.oid in ('public.ticket_detail_status(uuid)'::regprocedure,
                   'public.save_attendee_details(uuid,jsonb,uuid,text,text)'::regprocedure,
                   'public.get_attendee_details(uuid,text)'::regprocedure,
                   'public.mint_attendee_sublink(uuid,uuid)'::regprocedure);

-- ── 1, 2. columns ─────────────────────────────────────────────────────────
alter table public.registration_questions
  add column if not exists answer_later boolean not null default false;
alter table public.events
  add column if not exists guest_details_due_days integer;
do $c$ begin
  if not exists (select 1 from pg_constraint where conname = 'events_guest_details_due_days_check') then
    alter table public.events add constraint events_guest_details_due_days_check
      check (guest_details_due_days is null or guest_details_due_days between 0 and 60);
  end if;
end $c$;

-- ── 3. when guest details close ──────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.attendee_detail_closes_at(p_event_id uuid)
 RETURNS timestamptz
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  -- Open until the event is over (unchanged), or until the organizer's
  -- deadline of N days before it starts, whichever comes first.
  SELECT LEAST(
           COALESCE(e.end_datetime, e.start_datetime + interval '1 day'),
           CASE WHEN e.guest_details_due_days IS NULL THEN 'infinity'::timestamptz
                ELSE e.start_datetime - make_interval(days => e.guest_details_due_days) END)
    FROM events e WHERE e.id = p_event_id;
$function$;
revoke all on function public.attendee_detail_closes_at(uuid) from public, anon, authenticated;
grant execute on function public.attendee_detail_closes_at(uuid) to service_role;

-- ── 4. the answers a ticket already has from a per-person checkout ────────
CREATE OR REPLACE FUNCTION public.ticket_inherited_answers(p_ticket_id uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  -- NULL  = an older order that never used per-person checkout. Callers then
  --         behave exactly as they always have.
  -- array = the order-level answers (questions asked once per order) plus the
  --         per-person answers of THIS ticket's person. Ticket k of the order,
  --         ordered as the ticket page orders them, is person (k-1)*admits+1:
  --         the same mapping get_ticket_display_answers uses.
  WITH tk AS (
    SELECT t.id, t.registration_id AS reg, t.purchase_intent_id, t.created_at,
           GREATEST(1, COALESCE(tt.admits_count, 1)) AS admits
      FROM tickets t LEFT JOIN ticket_tiers tt ON tt.id = t.tier_id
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
  SELECT CASE
    WHEN NOT EXISTS (SELECT 1 FROM registration_answers a, pos
                      WHERE a.registration_id = pos.reg AND a.attendee_index IS NOT NULL)
      THEN NULL
    ELSE COALESCE((
      SELECT jsonb_agg(jsonb_build_object('question_id', a.question_id, 'answer', a.answer))
        FROM registration_answers a
        JOIN registration_questions q ON q.id = a.question_id
       WHERE a.registration_id = pos.reg AND a.ticket_id IS NULL
         AND nullif(trim(a.answer), '') IS NOT NULL
         AND ((NOT q.per_attendee AND a.attendee_index IS NULL)
              OR (q.per_attendee AND a.attendee_index = (pos.k - 1) * pos.admits + 1))
    ), '[]'::jsonb)
  END
  FROM pos;
$function$;
revoke all on function public.ticket_inherited_answers(uuid) from public, anon, authenticated;
grant execute on function public.ticket_inherited_answers(uuid) to service_role;

-- ── the status a friend's link may see: per-person answers only ──────────
CREATE OR REPLACE FUNCTION public.attendee_status_for_scope(p_ticket_id uuid, p_scope text, p_event_id uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  -- On a FRIEND's link (scope 'ticket') of an event with per-person questions,
  -- the buyer's order-level answers (their phone, their email...) are stripped
  -- server side: only per-person answers leave the database. The buyer's own
  -- link, and every event without per-person questions, get the full status.
  SELECT CASE
    WHEN p_scope = 'ticket'
     AND EXISTS (SELECT 1 FROM registration_questions q WHERE q.event_id = p_event_id AND q.per_attendee)
    THEN s || jsonb_build_object('answers', COALESCE((
           SELECT jsonb_agg(a) FROM jsonb_array_elements(s->'answers') a
             JOIN registration_questions q ON q.id = (a->>'question_id')::uuid
            WHERE q.per_attendee), '[]'::jsonb))
    ELSE s
  END
  FROM (SELECT public.ticket_detail_status(p_ticket_id) AS s) x;
$function$;
revoke all on function public.attendee_status_for_scope(uuid, text, uuid) from public, anon, authenticated;
grant execute on function public.attendee_status_for_scope(uuid, text, uuid) to service_role;

-- ── 5. edit the four live functions in place ─────────────────────────────
do $edit$
declare
  v_def text; v_sig text; i int;
  v_swaps jsonb := jsonb_build_array(
    -- ticket_detail_status: declare + use inherited answers
    jsonb_build_array('public.ticket_detail_status(uuid)',
      E'    v_missing     uuid[];\nBEGIN',
      E'    v_missing     uuid[];\n    v_inherited   jsonb;\nBEGIN'),
    jsonb_build_array('public.ticket_detail_status(uuid)',
      E'    IF jsonb_array_length(v_own) > 0 THEN\n        v_answers := v_own;\n        v_source  := ''own'';',
      E'    -- Per-person checkout (guest details later): the buyer''s checkout\n'
      || E'    -- answers for THIS ticket count, and a friend''s own answers win per\n'
      || E'    -- question. NULL for older orders, which keep the logic below.\n'
      || E'    v_inherited := public.ticket_inherited_answers(p_ticket_id);\n'
      || E'    IF v_inherited IS NOT NULL THEN\n'
      || E'        SELECT COALESCE(jsonb_agg(x), ''[]''::jsonb) INTO v_answers FROM (\n'
      || E'            SELECT o AS x FROM jsonb_array_elements(v_own) o\n'
      || E'            UNION ALL\n'
      || E'            SELECT i FROM jsonb_array_elements(v_inherited) i\n'
      || E'             WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_own) o2\n'
      || E'                                WHERE o2->>''question_id'' = i->>''question_id'')\n'
      || E'        ) m;\n'
      || E'        v_source := CASE WHEN jsonb_array_length(v_own) > 0 THEN ''own'' ELSE ''order'' END;\n'
      || E'    ELSIF jsonb_array_length(v_own) > 0 THEN\n        v_answers := v_own;\n        v_source  := ''own'';'),
    -- save_attendee_details: deadline + required check counts inherited answers
    jsonb_build_array('public.save_attendee_details(uuid,jsonb,uuid,text,text)',
      E'COALESCE(e.end_datetime, e.start_datetime + interval ''1 day'')',
      E'public.attendee_detail_closes_at(e.id)'),
    jsonb_build_array('public.save_attendee_details(uuid,jsonb,uuid,text,text)',
      E'''This event has already taken place''',
      E'''Details for this event are closed'''),
    jsonb_build_array('public.save_attendee_details(uuid,jsonb,uuid,text,text)',
      E'v_ticket.event_id, v_ticket.tier_id, p_answers);',
      E'v_ticket.event_id, v_ticket.tier_id,\n        COALESCE(public.ticket_inherited_answers(p_ticket_id), ''[]''::jsonb) || COALESCE(p_answers, ''[]''::jsonb));'),
    jsonb_build_array('public.save_attendee_details(uuid,jsonb,uuid,text,text)',
      E'SELECT 1 FROM jsonb_array_elements(p_answers) AS a',
      E'SELECT 1 FROM jsonb_array_elements(COALESCE(public.ticket_inherited_answers(p_ticket_id), ''[]''::jsonb) || COALESCE(p_answers, ''[]''::jsonb)) AS a'),
    -- get_attendee_details: deadline, closes_at, per-person flags, friend scope
    jsonb_build_array('public.get_attendee_details(uuid,text)',
      E'COALESCE(e.end_datetime, e.start_datetime + interval ''1 day'')',
      E'public.attendee_detail_closes_at(e.id)'),
    jsonb_build_array('public.get_attendee_details(uuid,text)',
      E'''closed'', v_closes < now(),',
      E'''closed'', v_closes < now(),\n        ''closes_at'', v_closes,'),
    jsonb_build_array('public.get_attendee_details(uuid,text)',
      E'''option_images'', q.option_images',
      E'''option_images'', q.option_images,\n                ''per_attendee'', q.per_attendee,\n                ''answer_later'', q.answer_later'),
    jsonb_build_array('public.get_attendee_details(uuid,text)',
      E'FROM registration_questions q WHERE q.event_id = v_event_id',
      E'FROM registration_questions q WHERE q.event_id = v_event_id\n'
      || E'               -- A friend''s link asks only the per-person questions.\n'
      || E'               AND (v_scope = ''buyer'' OR q.per_attendee\n'
      || E'                    OR NOT EXISTS (SELECT 1 FROM registration_questions q2\n'
      || E'                                    WHERE q2.event_id = v_event_id AND q2.per_attendee))'),
    jsonb_build_array('public.get_attendee_details(uuid,text)',
      E'''ordered_at'', t.created_at,',
      E'''ordered_at'', t.created_at,\n'
      || E'                    -- The friend sees their own ticket. Never on the buyer''s link,\n'
      || E'                    -- which has the ticket page already.\n'
      || E'                    ''qr_code'', CASE WHEN v_scope = ''ticket'' THEN COALESCE(t.qr_code, t.id::text) END,'),
    jsonb_build_array('public.get_attendee_details(uuid,text)',
      E'ELSE public.ticket_detail_status(t.id)',
      E'ELSE public.attendee_status_for_scope(t.id, v_scope, v_event_id)'),
    -- mint_attendee_sublink: links expire at the deadline
    jsonb_build_array('public.mint_attendee_sublink(uuid,uuid)',
      E'COALESCE(e.end_datetime, e.start_datetime + interval ''1 day'')',
      E'public.attendee_detail_closes_at(e.id)')
  );
  v_fn text; v_old text; v_new text; v_n int;
begin
  -- refuse unless every function is the exact version this was written against
  if md5(pg_get_functiondef('public.ticket_detail_status(uuid)'::regprocedure)) <> '32616a29827f5a1b93ac7d885b73e385'
  or md5(pg_get_functiondef('public.save_attendee_details(uuid,jsonb,uuid,text,text)'::regprocedure)) <> 'e8a9ab541b90b6f090e54cf04a5ccb67'
  or md5(pg_get_functiondef('public.get_attendee_details(uuid,text)'::regprocedure)) <> 'edbbf90a16c85e262096add0c25648c0'
  or md5(pg_get_functiondef('public.mint_attendee_sublink(uuid,uuid)'::regprocedure)) <> '41a73d5a0d2cf05957e7af89e1d6a358' then
    raise exception 'STOPPED: a guest-details function changed since this was written. Nothing applied.';
  end if;

  foreach v_fn in array array['public.ticket_detail_status(uuid)',
                              'public.save_attendee_details(uuid,jsonb,uuid,text,text)',
                              'public.get_attendee_details(uuid,text)',
                              'public.mint_attendee_sublink(uuid,uuid)'] loop
    v_def := pg_get_functiondef(v_fn::regprocedure);
    for i in 0 .. jsonb_array_length(v_swaps) - 1 loop
      if v_swaps->i->>0 <> v_fn then continue; end if;
      v_old := v_swaps->i->>1; v_new := v_swaps->i->>2;
      v_n := (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old);
      if v_n <> 1 then
        raise exception 'STOPPED: % contains % % times, expected once. Nothing applied.', v_fn, quote_literal(left(v_old, 60)), v_n;
      end if;
      v_def := replace(v_def, v_old, v_new);
    end loop;
    execute v_def;
  end loop;
end
$edit$;

$deploybody$;

  -- 1. older orders: identical status, ticket by ticket
  select count(*) into v_n from g_old o where public.ticket_detail_status(o.id) is distinct from o.st;
  if v_n <> 0 or (select count(*) from g_old) = 0 then
    raise exception 'TEST 1 FAILED: % older tickets changed status', v_n; end if;
  v_log := v_log || ' 1:ok(' || (select count(*) from g_old) || ' older tickets unchanged)';

  -- ── fixtures: a 3-ticket order, buyer answered person 1 + the order-level phone ──
  update events set start_datetime = now() + interval '10 days', end_datetime = now() + interval '10 days 5 hours',
                    guest_details_due_days = null where id = v_revel;
  select id into v_tier from ticket_tiers where event_id = v_revel order by id limit 1;
  update ticket_tiers set admits_count = 1 where id = v_tier;
  insert into purchase_intents (event_id, quantity, unit_price, subtotal, platform_fee, total_amount, expires_at, guest_email, guest_name, status)
  values (v_revel, 3, 0, 0, 0, 0, now() + interval '1 hour', 'guestlater-test@example.com', 'Buyer Test', 'completed')
  returning id, access_token into v_pi, v_tok;
  insert into event_registrations (event_id, guest_email, guest_name, tier_id, status, purchase_intent_id)
  values (v_revel, 'guestlater-test@example.com', 'Buyer Test', v_tier, 'auto_approved', v_pi) returning id into v_reg;
  select array_agg(id) into v_ids from (select id from tickets where event_id = v_revel and status = 'available' and seat_id is null order by id limit 3) x;
  t1 := v_ids[1]; t2 := v_ids[2]; t3 := v_ids[3];
  update tickets set status = 'valid', tier_id = v_tier, purchase_intent_id = v_pi, registration_id = v_reg,
                     guest_email = 'guestlater-test@example.com',
                     created_at = now() - (case id when t1 then 3 when t2 then 2 else 1 end) * interval '1 min'
   where id = any(v_ids);
  insert into registration_questions (event_id, label, question_type, is_required, per_attendee, answer_later, display_order)
    values (v_revel, 'Your name', 'short_text', true, true, true, 1) returning id into q_name;
  insert into registration_questions (event_id, label, question_type, is_required, per_attendee, display_order)
    values (v_revel, 'Buyer phone', 'short_text', true, false, 2) returning id into q_phone;
  insert into registration_answers (registration_id, question_id, answer, attendee_index) values
    (v_reg, q_phone, '0917 111 2222', null), (v_reg, q_name, 'Buyer Test', 1);

  -- 2. ticket 1 (the buyer) is complete from checkout; tickets 2 and 3 wait for their friend
  s := public.ticket_detail_status(t1);
  if not (s->>'complete')::boolean or s->>'answer_source' <> 'order' then raise exception 'TEST 2 FAILED (t1): %', s; end if;
  s := public.ticket_detail_status(t2);
  if (s->>'complete')::boolean or s->'missing' <> jsonb_build_array(q_name) then raise exception 'TEST 2 FAILED (t2): %', s; end if;
  v_log := v_log || ' 2:ok';

  -- 3. the organizer's missing count sees the same thing
  r := public.get_attendee_details(v_tok, null);
  if (select count(*) from jsonb_array_elements(r->'tickets') e where not (e->'status'->>'complete')::boolean) <> 2 then
    raise exception 'TEST 3 FAILED: %', r->'tickets'; end if;
  v_log := v_log || ' 3:ok';

  -- 4. the buyer mints ticket 2's link; the friend sees ONLY per-person questions, no buyer phone, and their QR
  v_sub := public.mint_attendee_sublink(t2, v_tok);
  r := public.get_attendee_details(null, v_sub);
  if r->>'scope' <> 'ticket'
     or jsonb_array_length(r->'questions') <> 1 or r->'questions'->0->>'id' <> q_name::text
     or r::text like '%0917 111 2222%'
     or r->'tickets'->0->>'qr_code' is null
     or jsonb_array_length(r->'tickets') <> 1 then
    raise exception 'TEST 4 FAILED: %', r; end if;
  v_log := v_log || ' 4:ok';

  -- 5. the friend saves only their name: accepted (the buyer's phone covers the rest), ticket 2 complete
  perform public.save_attendee_details(t2, jsonb_build_array(jsonb_build_object('question_id', q_name, 'answer', 'Friend Two')), null, v_sub, 'Friend Two');
  s := public.ticket_detail_status(t2);
  if not (s->>'complete')::boolean then raise exception 'TEST 5 FAILED: %', s; end if;
  v_log := v_log || ' 5:ok';

  -- 6. the buyer's link: ticket 2 is now theirs (read only), no QR on the buyer link, ticket 3 still waiting
  r := public.get_attendee_details(v_tok, null);
  if not ((select (e->'status'->>'readonly')::boolean from jsonb_array_elements(r->'tickets') e where e->>'id' = t2::text))
     or exists (select 1 from jsonb_array_elements(r->'tickets') e where e->>'qr_code' is not null)
     or (select (e->'status'->>'complete')::boolean from jsonb_array_elements(r->'tickets') e where e->>'id' = t3::text) then
    raise exception 'TEST 6 FAILED: %', r->'tickets'; end if;
  v_log := v_log || ' 6:ok';

  -- 7. the deadline: 15 days before an event 10 days away = closed; saving is refused
  update events set guest_details_due_days = 15 where id = v_revel;
  r := public.get_attendee_details(v_tok, null);
  if not (r->>'closed')::boolean or r->>'closes_at' is null then raise exception 'TEST 7 FAILED: %', r->>'closed'; end if;
  begin
    perform public.save_attendee_details(t3, jsonb_build_array(jsonb_build_object('question_id', q_name, 'answer', 'Late')), v_tok, null, null);
    raise exception 'TEST 7 FAILED: saved after the deadline';
  exception when sqlstate 'P0002' then null;
  end;
  update events set guest_details_due_days = null where id = v_revel;
  v_log := v_log || ' 7:ok';

  -- 8. the new helpers are server-only
  if has_function_privilege('anon', 'public.ticket_inherited_answers(uuid)', 'execute')
     or has_function_privilege('anon', 'public.attendee_detail_closes_at(uuid)', 'execute')
     or has_function_privilege('anon', 'public.attendee_status_for_scope(uuid,text,uuid)', 'execute')
     or not has_function_privilege('anon', 'public.get_attendee_details(uuid,text)', 'execute') then
    raise exception 'TEST 8 FAILED: grants'; end if;
  v_log := v_log || ' 8:ok';

  -- 9. the ROLLBACK's restore puts all four functions back to the byte
  for v_def in select def from backup.fn_defs_guest_details_20261214 loop execute v_def.def; end loop;
  if md5(pg_get_functiondef('public.ticket_detail_status(uuid)'::regprocedure)) <> '32616a29827f5a1b93ac7d885b73e385'
  or md5(pg_get_functiondef('public.save_attendee_details(uuid,jsonb,uuid,text,text)'::regprocedure)) <> 'e8a9ab541b90b6f090e54cf04a5ccb67'
  or md5(pg_get_functiondef('public.get_attendee_details(uuid,text)'::regprocedure)) <> 'edbbf90a16c85e262096add0c25648c0'
  or md5(pg_get_functiondef('public.mint_attendee_sublink(uuid,uuid)'::regprocedure)) <> '41a73d5a0d2cf05957e7af89e1d6a358' then
    raise exception 'TEST 9 FAILED: rollback does not restore the functions exactly'; end if;
  v_log := v_log || ' 9:ok';

  raise exception 'ALL 9 CHECKS PASSED (rolled back):%', v_log;
end
$test$;
