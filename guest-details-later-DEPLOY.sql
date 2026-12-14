-- GUESTS FILL IN THEIR OWN DETAILS LATER — database part.
--
-- INERT ON ARRIVAL: answer_later defaults to false and guest_details_due_days
-- to NULL, so no event behaves differently until an organizer switches it on.
--
-- 1. registration_questions.answer_later  — a per-person question the buyer
--    answers only for THEMSELVES at checkout; each friend fills theirs in later
--    through their own link.
-- 2. events.guest_details_due_days        — links close N days before the event
--    (NULL = open until the event ends, exactly as today).
-- 3. attendee_detail_closes_at(event)     — the one definition of "closed".
-- 4. ticket_inherited_answers(ticket)     — for orders that used per-person
--    checkout: the order-level answers + the answers for THIS ticket's person.
--    NULL for every older order, so their behaviour is unchanged.
-- 5. ticket_detail_status / save_attendee_details / get_attendee_details /
--    mint_attendee_sublink: edited IN PLACE from their live text (exact phrase
--    swaps, each asserted to appear exactly once). Every old definition is first
--    copied into backup.fn_defs_guest_details_20261214 for the rollback.
--      - "complete?" counts the buyer's checkout answers for that ticket
--      - a friend's save is checked against those too, so a friend is never
--        asked the buyer's order-level questions
--      - a friend's link shows ONLY per-person questions and answers, plus
--        their own ticket QR
--      - everything closes at the organizer's deadline
-- ROLLBACK: guest-details-later-ROLLBACK.sql
-- Run as ONE paste.
begin;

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

commit;
