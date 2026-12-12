-- ROLLBACK for show-answers-on-ticket-DEPLOY.sql. Restores get_ticket_order to
-- md5 83642478beb26d40cbc7bec318eb8443, drops the helper and the column.
-- (Dropping the column forgets which questions were switched on.) ONE paste.
begin;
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
drop function if exists public.get_ticket_display_answers(uuid);
alter table public.registration_questions drop column if exists show_on_ticket;
commit;
