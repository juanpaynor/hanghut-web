-- ATTENDEES LIST + EXPORT: each ticket holder's per-person answers (e.g. the
-- artist they picked on BYAHENG). Client ask, 2026-12-15.
--
-- 1. ticket_answers_for(ticket, only_show_on_ticket): the body of
--    get_ticket_display_answers, with one switch. Unchanged logic for "whose
--    answer is on which ticket".
-- 2. get_ticket_display_answers(ticket) becomes a one-line wrapper with the
--    switch ON: identical output (the TEST checks it on real tickets).
-- 3. get_tickets_person_answers(ticket_ids[]): every per-person answer for a
--    page of tickets, for the organizer's Attendees list and CSV/PDF export.
-- All three server-only. Was md5 485c469dce632c5e30fe566e9d73b5d4.
-- ROLLBACK: rollback/before_attendee_person_answers_2026-12-15.sql
-- Run as ONE paste.
begin;

CREATE OR REPLACE FUNCTION public.ticket_answers_for(p_ticket_id uuid, p_only_show_on_ticket boolean)
 RETURNS json
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  -- ONE ticket's answers, only questions that apply to this ticket's tier.
  --   p_only_show_on_ticket = true : what the organizer marked "Show on ticket"
  --     (ticket page + door scanner, via get_ticket_display_answers)
  --   p_only_show_on_ticket = false: every per-person question (the organizer's
  --     Attendees list + export, via get_tickets_person_answers)
  -- One body, so the ticket, the door and the organizer always agree on whose
  -- answer belongs to which ticket.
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
   WHERE (
           -- the ticket page + door scanner: only what the organizer chose to print
           (p_only_show_on_ticket AND q.show_on_ticket AND q.question_type NOT IN ('section', 'file'))
           -- the organizer's Attendees list + export: every per-person question
        OR (NOT p_only_show_on_ticket AND q.per_attendee AND q.question_type <> 'section'))
     AND (q.tier_ids IS NULL OR jsonb_typeof(q.tier_ids) <> 'array'
          OR jsonb_array_length(q.tier_ids) = 0
          OR q.tier_ids ? pos.tier_id::text)
     AND v.vals IS NOT NULL;
$function$;

CREATE OR REPLACE FUNCTION public.get_ticket_display_answers(p_ticket_id uuid)
 RETURNS json
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  -- The answers printed on one ticket (ticket page + door scanner).
  SELECT public.ticket_answers_for(p_ticket_id, true);
$function$;

CREATE OR REPLACE FUNCTION public.get_tickets_person_answers(p_ticket_ids uuid[])
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  -- { "<ticket id>": [ {question_id, label, values}, ... ], ... } for the
  -- organizer's Attendees list and export. Server-only: the caller passes ids it
  -- already read under the organizer's own permissions.
  SELECT COALESCE(jsonb_object_agg(t.id, public.ticket_answers_for(t.id, false)::jsonb), '{}'::jsonb)
    FROM unnest(p_ticket_ids) AS t(id);
$function$;

revoke all on function public.ticket_answers_for(uuid, boolean) from public, anon, authenticated;
grant execute on function public.ticket_answers_for(uuid, boolean) to service_role;
revoke all on function public.get_ticket_display_answers(uuid) from public, anon, authenticated;
grant execute on function public.get_ticket_display_answers(uuid) to service_role;
revoke all on function public.get_tickets_person_answers(uuid[]) from public, anon, authenticated;
grant execute on function public.get_tickets_person_answers(uuid[]) to service_role;

commit;
