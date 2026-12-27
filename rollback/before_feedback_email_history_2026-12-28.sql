-- Rollback for feedback-email-history-DEPLOY.sql
-- Restores both functions exactly as they were on prod on 2026-12-28
-- (captured with pg_get_functiondef before the change).

begin;

CREATE OR REPLACE FUNCTION public.get_order_email_log(p_intent_id uuid)
 RETURNS TABLE(resend_id text, recipient text, status text, subject text, occurred_at timestamp with time zone, source text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
    WITH gate AS (
        SELECT pi.id, pi.created_at,
               lower(COALESCE(pi.guest_email, u.email)) AS email
        FROM purchase_intents pi
        LEFT JOIN users u  ON u.id = pi.user_id
        JOIN events e      ON e.id = pi.event_id
        WHERE pi.id = p_intent_id
          AND can_sell_at_door(e.organizer_id)
    ),
    logged AS (
        SELECT s.resend_id, s.recipient, s.status, s.subject,
               s.created_at AS occurred_at, 'ledger'::text AS source
        FROM email_sends s JOIN gate g ON g.id = s.purchase_intent_id
    ),
    historical AS (
        SELECT ev.resend_id, ev.recipient, ev.type AS status,
               ev.metadata->>'subject' AS subject,
               ev.occurred_at, 'webhook'::text AS source
        FROM email_events ev JOIN gate g ON lower(ev.recipient) = g.email
        WHERE ev.campaign_id IS NULL
          AND ev.occurred_at >= g.created_at
          AND NOT EXISTS (SELECT 1 FROM logged l WHERE l.resend_id = ev.resend_id)
    )
    SELECT * FROM logged
    UNION ALL
    SELECT * FROM historical
    ORDER BY occurred_at DESC;
$function$;

CREATE OR REPLACE FUNCTION public.event_feedback_email_html(p_token uuid, p_name text, p_title text, p_org text, p_reminder boolean)
 RETURNS text
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO 'public'
AS $function$
declare
    c_app   constant text := 'https://hanghut.com';
    v_title text := replace(replace(replace(coalesce(p_title, 'the event'), '&', '&amp;'), '<', '&lt;'), '>', '&gt;');
    v_org   text := replace(replace(replace(coalesce(p_org, 'The organizer'), '&', '&amp;'), '<', '&lt;'), '>', '&gt;');
    v_first text := replace(replace(coalesce(nullif(split_part(btrim(coalesce(p_name, '')), ' ', 1), ''), 'there'), '&', '&amp;'), '<', '&lt;');
    v_stars text;
begin
    select string_agg(
             '<a href="' || c_app || '/feedback/' || p_token::text || '?r=' || n
             || '" style="display:inline-block;text-decoration:none;font-size:40px;line-height:48px;'
             || 'color:#f59e0b;padding:0 4px" title="' || n || ' star' || case when n > 1 then 's' else '' end
             || '">&#9733;</a>', '' order by n)
      into v_stars
      from generate_series(1, 5) n;

    return
        '<div style="font-family:-apple-system,BlinkMacSystemFont,''Segoe UI'',Roboto,sans-serif;'
        || 'max-width:520px;margin:0 auto;color:#17152f;line-height:1.55;text-align:center">'
        || '<p style="font-size:16px;text-align:left">Hi ' || v_first || ',</p>'
        || '<p style="font-size:16px;text-align:left">'
        || case when p_reminder then 'Quick one, it only takes a second. ' else 'Thanks for coming! ' end
        || v_org || ' would love to know how <strong>' || v_title || '</strong> was for you.</p>'
        || '<p style="font-size:15px;margin:28px 0 4px;font-weight:600">Tap a star to rate it</p>'
        || '<div style="margin:0 0 6px">' || v_stars || '</div>'
        || '<p style="font-size:12px;color:#888;margin:0 0 28px">1 = not great &nbsp;&middot;&nbsp; 5 = loved it</p>'
        || '<p style="font-size:13px;color:#666;text-align:left">Your answer goes to ' || v_org
        || ' to help them make the next one better.</p>'
        || '<p style="font-size:12px;color:#999;text-align:left;margin-top:24px">'
        || '<a href="' || c_app || '/feedback/' || p_token::text || '?optout=1" style="color:#999">'
        || 'Stop feedback emails from ' || v_org || '</a></p></div>';
end;
$function$;

commit;
