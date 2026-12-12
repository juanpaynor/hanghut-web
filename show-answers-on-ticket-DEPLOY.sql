-- SHOW ANSWERS ON THE TICKET — organizer-chosen answers (e.g. "Drink: Coke")
-- printed on the ticket page and the door scanner.
--
-- 1. registration_questions.show_on_ticket boolean NOT NULL DEFAULT false.
--    OFF for every existing question, so no ticket changes until an organizer
--    switches a question on. (Default off on purpose: phone numbers, emergency
--    contacts etc. must never land on a forwardable ticket link by accident.)
-- 2. get_ticket_display_answers(ticket_id): one ticket's answers. service_role
--    only (the scanner calls it with the admin client); get_ticket_order calls
--    it as its owner.
-- 3. get_ticket_order: each ticket gains an 'answers' key (additive). Nothing
--    else changes. Was md5 83642478beb26d40cbc7bec318eb8443.
--
-- Ticket EMAILS are untouched (frozen). The door functions are untouched.
-- ROLLBACK: rollback/before_show_on_ticket_2026-12-12.sql
-- Run as ONE paste.

begin;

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

commit;
