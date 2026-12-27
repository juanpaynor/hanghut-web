-- =====================================================================
-- feedback-email-history-DEPLOY.sql   (2026-12-28)   NOT APPLIED
--
-- Two changes, both CREATE OR REPLACE of existing functions. No tables,
-- no columns, no edge functions. Ticket emails are NOT touched.
--
-- 1. get_order_email_log: the order's "Email sent to …" history now also
--    lists the "How was <event>?" feedback emails (first email, reminder,
--    and "skipped" when we deliberately did not send). They come from
--    event_feedback, which already records when each was sent.
--    No "View" button for these: there is no Resend id (the queue consumer
--    does not record simple emails, and it is on the frozen ticket path),
--    and rebuilding the body would hand the organizer the buyer's private
--    rating link.
--    Return shape is unchanged; source is 'feedback' for the new rows.
--
-- 2. event_feedback_email_html: the email says you can leave a comment and
--    has a "Write a comment" link. That link opens the same page with no
--    star picked; nothing is saved until they press Send, so link scanners
--    still can't cast votes.
--
-- Callers checked:
--   get_order_email_log      -> getOrderEmailLog (attendee-actions.ts) only
--   event_feedback_email_html -> queue_event_feedback_emails only
-- ROLLBACK: rollback/before_feedback_email_history_2026-12-28.sql
-- =====================================================================

begin;

-- ---------------------------------------------------------------------
-- 1. Order email history includes feedback emails
-- ---------------------------------------------------------------------
create or replace function public.get_order_email_log(p_intent_id uuid)
 returns table(resend_id text, recipient text, status text, subject text, occurred_at timestamp with time zone, source text)
 language sql
 stable security definer
 set search_path to 'public'
as $function$
    WITH gate AS (
        SELECT pi.id, pi.created_at, pi.event_id,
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
    ),
    -- Everyone this order covers: the buyer, plus any named ticket holder.
    -- event_feedback keys on the ticket's guest_email first, so a gifted
    -- ticket's feedback email went to the holder, not the buyer.
    order_people AS (
        SELECT g.email FROM gate g WHERE g.email IS NOT NULL
        UNION
        SELECT lower(btrim(t.guest_email))
        FROM tickets t JOIN gate g ON t.purchase_intent_id = g.id
        WHERE nullif(btrim(t.guest_email), '') IS NOT NULL
    ),
    fb AS (
        SELECT f.*, e.title
        FROM event_feedback f
        JOIN gate g   ON g.event_id = f.event_id
        JOIN events e ON e.id = f.event_id
        WHERE f.email IN (SELECT email FROM order_people)
    ),
    feedback AS (
        -- First email (or why it was not sent)
        SELECT NULL::text, fb.email,
               CASE WHEN fb.sent_at IS NOT NULL THEN 'sent' ELSE 'skipped' END,
               CASE WHEN fb.sent_at IS NOT NULL THEN 'How was ' || fb.title || '?'
                    ELSE 'Feedback email not sent (unsubscribed or bounced before)' END,
               COALESCE(fb.sent_at, fb.created_at), 'feedback'::text
        FROM fb
        WHERE fb.sent_at IS NOT NULL OR fb.skipped_reason IS NOT NULL
        UNION ALL
        -- Reminder, 3 days later, only if they had not rated
        SELECT NULL::text, fb.email,
               CASE WHEN fb.skipped_reason IS NULL THEN 'sent' ELSE 'skipped' END,
               CASE WHEN fb.skipped_reason IS NULL THEN 'Quick one: how was ' || fb.title || '?'
                    ELSE 'Feedback reminder not sent (unsubscribed or bounced)' END,
               fb.reminder_sent_at, 'feedback'::text
        FROM fb
        WHERE fb.reminder_sent_at IS NOT NULL AND fb.sent_at IS NOT NULL
    )
    SELECT * FROM logged
    UNION ALL
    SELECT * FROM historical
    UNION ALL
    SELECT * FROM feedback
    ORDER BY occurred_at DESC;
$function$;

-- ---------------------------------------------------------------------
-- 2. Feedback email invites a comment
-- ---------------------------------------------------------------------
create or replace function public.event_feedback_email_html(p_token uuid, p_name text, p_title text, p_org text, p_reminder boolean)
 returns text
 language plpgsql
 immutable
 set search_path to 'public'
as $function$
declare
    c_app   constant text := 'https://hanghut.com';
    v_title text := replace(replace(replace(coalesce(p_title, 'the event'), '&', '&amp;'), '<', '&lt;'), '>', '&gt;');
    v_org   text := replace(replace(replace(coalesce(p_org, 'The organizer'), '&', '&amp;'), '<', '&lt;'), '>', '&gt;');
    v_first text := replace(replace(coalesce(nullif(split_part(btrim(coalesce(p_name, '')), ' ', 1), ''), 'there'), '&', '&amp;'), '<', '&lt;');
    v_stars text;
begin
    -- Five tappable stars. Each opens the page with that star picked; the
    -- rating is saved only when they press Send. Saving on the click itself
    -- would let link scanners (Outlook Safe Links and friends open every link
    -- in an email) cast five fake votes per person.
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
        || '<p style="font-size:12px;color:#888;margin:0 0 24px">1 = not great &nbsp;&middot;&nbsp; 5 = loved it</p>'
        -- Comment prompt. Same page, no star picked; nothing saves until Send.
        || '<p style="font-size:15px;margin:0 0 12px">Got more to say? You can add a comment too.</p>'
        || '<a href="' || c_app || '/feedback/' || p_token::text || '" '
        || 'style="display:inline-block;padding:10px 22px;border:1px solid #d4d4d8;border-radius:999px;'
        || 'color:#17152f;text-decoration:none;font-size:14px;font-weight:600">Write a comment</a>'
        || '<p style="font-size:13px;color:#666;text-align:left;margin-top:28px">Only ' || v_org
        || ' sees your answer. It helps them make the next one better.</p>'
        || '<p style="font-size:12px;color:#999;text-align:left;margin-top:24px">'
        || '<a href="' || c_app || '/feedback/' || p_token::text || '?optout=1" style="color:#999">'
        || 'Stop feedback emails from ' || v_org || '</a></p></div>';
end;
$function$;

commit;
