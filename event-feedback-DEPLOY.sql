-- EVENT FEEDBACK (phase 1: private ratings + automatic email)            2026-12-16
--
-- WHAT THIS ADDS (nothing existing is altered):
--   event_feedback            one row per attendee per show: their private link
--                             (token), whether we emailed them, and their rating
--   feedback_optouts          "stop asking me" per organizer + email
--   get_event_feedback_form   anon   -- the /feedback/<token> page reads this
--   submit_event_feedback     anon   -- saves rating + comment (needs the token)
--   feedback_opt_out          anon   -- "stop feedback emails from <organizer>"
--   get_event_feedback_summary  service_role only (dashboard, after auth check)
--   queue_event_feedback_emails service_role/cron only
--   event_feedback_email_html    builds the email (not callable by the public)
--   cron job 'event-feedback-emails' every 15 min
--
-- ON/OFF: events.layout_config.feedback.enabled (absent = ON). No column is added
--   to events: that table is on the checkout path and an ALTER takes a lock on it.
--
-- SAFETY:
--   * LAUNCH CUTOFF: only shows that END after 2026-12-17 00:00 Manila get mail,
--     so deploying this does not suddenly email people about past events.
--   * THROTTLE: at most 150 emails per 15-minute run (~10/min). The queue it uses
--     (payment_side_effects) also carries ticket emails at up to ~120/min; this
--     keeps feedback to a small slice so it can never delay a ticket.
--   * Ticket emails and send-registration-email are NOT modified; this only
--     enqueues the existing 'send_simple_email' message type.
--   * Skips: bounced addresses (global suppressions), anyone who unsubscribed from
--     that organizer, anyone who opted out of feedback, cancelled/draft events,
--     external events, cancelled occurrences.
--   * One email per person per show, plus at most ONE reminder 3 days later.
-- ROLLBACK: rollback/event-feedback-ROLLBACK.sql
-- Run as ONE paste.

begin;

-- ── Tables ──────────────────────────────────────────────────────────────────
create table public.event_feedback (
    id               uuid primary key default gen_random_uuid(),
    token            uuid not null unique default gen_random_uuid(),
    event_id         uuid not null references public.events(id) on delete cascade,
    -- The night they attended, for multi-night events. NULL for single shows.
    -- Deliberately no FK: deleting an occurrence must never fail on feedback.
    occurrence_id    uuid,
    partner_id       uuid not null,
    email            text not null,
    name             text,
    attended         boolean not null default false,
    rating           smallint check (rating between 1 and 5),
    comment          text check (char_length(comment) <= 2000),
    sent_at          timestamptz,
    reminder_sent_at timestamptz,
    skipped_reason   text,
    responded_at     timestamptz,
    created_at       timestamptz not null default now(),
    updated_at       timestamptz not null default now()
);
create unique index event_feedback_one_per_person_per_show
    on public.event_feedback (event_id, occurrence_id, email) nulls not distinct;
create index event_feedback_unsent
    on public.event_feedback (created_at) where sent_at is null and skipped_reason is null;
create index event_feedback_reminder
    on public.event_feedback (sent_at) where reminder_sent_at is null and rating is null and sent_at is not null;
create index event_feedback_event_responded
    on public.event_feedback (event_id, responded_at desc) where rating is not null;

create table public.feedback_optouts (
    partner_id uuid not null,
    email      text not null,
    created_at timestamptz not null default now(),
    primary key (partner_id, email)
);

-- Locked tables. Every read and write goes through the functions below.
alter table public.event_feedback   enable row level security;
alter table public.feedback_optouts enable row level security;
revoke all on public.event_feedback   from anon, authenticated;
revoke all on public.feedback_optouts from anon, authenticated;

-- ── The page: read one person's form by token ───────────────────────────────
create or replace function public.get_event_feedback_form(p_token uuid)
returns jsonb
language sql
stable
security definer
set search_path to 'public'
as $$
    select jsonb_build_object(
        'event_id',       e.id,
        'event_title',    e.title,
        'cover_image_url', e.cover_image_url,
        'starts_at',      coalesce(o.starts_at, e.start_datetime),
        'venue_name',     e.venue_name,
        'organizer_name', p.business_name,
        'organizer_photo', p.profile_photo_url,
        'name',           f.name,
        'rating',         f.rating,
        'comment',        f.comment,
        'responded_at',   f.responded_at,
        'opted_out',      exists (select 1 from feedback_optouts x
                                   where x.partner_id = f.partner_id and x.email = f.email),
        -- The link stays usable for 60 days after we emailed it.
        'closed',         f.sent_at is not null and f.sent_at < now() - interval '60 days'
    )
    from event_feedback f
    join events e on e.id = f.event_id
    left join event_occurrences o on o.id = f.occurrence_id
    left join partners p on p.id = f.partner_id
    where f.token = p_token;
$$;

-- ── Save a rating (+ optional comment) ──────────────────────────────────────
create or replace function public.submit_event_feedback(p_token uuid, p_rating integer, p_comment text default null)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $$
declare
    v_id uuid;
    v_comment text := nullif(btrim(coalesce(p_comment, '')), '');
begin
    if p_rating is null or p_rating < 1 or p_rating > 5 then
        raise exception 'Rating must be 1 to 5' using errcode = '22023';
    end if;
    if v_comment is not null and char_length(v_comment) > 2000 then
        v_comment := left(v_comment, 2000);
    end if;

    update event_feedback
       set rating       = p_rating,
           comment      = v_comment,
           responded_at = coalesce(responded_at, now()),
           updated_at   = now()
     where token = p_token
       and (sent_at is null or sent_at > now() - interval '60 days')
    returning id into v_id;

    if v_id is null then
        raise exception 'This feedback link is not valid any more' using errcode = 'P0002';
    end if;
    return jsonb_build_object('ok', true);
end;
$$;

-- ── "Stop asking me" ───────────────────────────────────────────────────────
create or replace function public.feedback_opt_out(p_token uuid)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $$
declare
    v_partner uuid; v_email text;
begin
    select partner_id, email into v_partner, v_email from event_feedback where token = p_token;
    if v_partner is null then
        raise exception 'This feedback link is not valid any more' using errcode = 'P0002';
    end if;
    insert into feedback_optouts (partner_id, email) values (v_partner, v_email)
    on conflict do nothing;
    return jsonb_build_object('ok', true);
end;
$$;

-- ── Dashboard numbers (called by the web app AFTER its own auth check) ──────
create or replace function public.get_event_feedback_summary(p_event_id uuid)
returns jsonb
language sql
stable
security definer
set search_path to 'public'
as $$
    select jsonb_build_object(
        'asked',     count(*) filter (where sent_at is not null),
        'waiting',   count(*) filter (where sent_at is null and skipped_reason is null),
        'responses', count(*) filter (where rating is not null),
        'average',   round(avg(rating)::numeric, 2),
        'comments',  count(*) filter (where comment is not null),
        'stars',     jsonb_build_object(
                         '1', count(*) filter (where rating = 1),
                         '2', count(*) filter (where rating = 2),
                         '3', count(*) filter (where rating = 3),
                         '4', count(*) filter (where rating = 4),
                         '5', count(*) filter (where rating = 5))
    )
    from event_feedback
    where event_id = p_event_id;
$$;

-- ── The email body (one place, used for first email and reminder) ─────────
create or replace function public.event_feedback_email_html(
    p_token uuid, p_name text, p_title text, p_org text, p_reminder boolean)
returns text
language plpgsql
immutable
set search_path to 'public'
as $$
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
        || '<p style="font-size:12px;color:#888;margin:0 0 28px">1 = not great &nbsp;&middot;&nbsp; 5 = loved it</p>'
        || '<p style="font-size:13px;color:#666;text-align:left">Your answer goes to ' || v_org
        || ' to help them make the next one better.</p>'
        || '<p style="font-size:12px;color:#999;text-align:left;margin-top:24px">'
        || '<a href="' || c_app || '/feedback/' || p_token::text || '?optout=1" style="color:#999">'
        || 'Stop feedback emails from ' || v_org || '</a></p></div>';
end;
$$;

-- ── The automatic email ────────────────────────────────────────────────────
create or replace function public.queue_event_feedback_emails(
    p_limit integer default 150,
    -- Launch cutoff: only shows ENDING after this are ever emailed. A parameter
    -- only so the test can point it at the past; cron always uses the default.
    p_since timestamptz default '2026-12-16 16:00:00+00')
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $$
declare
    v_created  integer := 0;
    v_sent     integer := 0;
    v_reminded integer := 0;
    v_skipped  integer := 0;
    v_budget   integer := greatest(0, least(coalesce(p_limit, 150), 500));
    r          record;
begin
    -- (1) CREATE a row for everyone at a show that ended 12+ hours ago.
    --     Multi-night events: one show per occurrence, matched on the ticket's
    --     occurrence_id. If the door scanned anyone, only scanned people are
    --     asked; an organizer who never scanned gets everyone who held a ticket.
    with shows as (
        select e.id as event_id, o.id as occurrence_id, e.organizer_id as partner_id,
               coalesce(o.ends_at, o.starts_at + interval '4 hours') as ends_at
          from events e
          join event_occurrences o on o.event_id = e.id
         where o.status is distinct from 'cancelled'
        union all
        select e.id, null, e.organizer_id,
               coalesce(e.end_datetime, e.start_datetime + interval '4 hours')
          from events e
         where not exists (select 1 from event_occurrences o where o.event_id = e.id)
    ),
    due as (
        select s.*
          from shows s
          join events e on e.id = s.event_id
         where s.ends_at >= p_since
           and s.ends_at + interval '12 hours' <= now()
           and s.ends_at > now() - interval '7 days'
           and e.status::text in ('active', 'sold_out', 'completed', 'hidden', 'paused')
           and coalesce(e.is_external, false) = false
           and coalesce((e.layout_config->'feedback'->>'enabled')::boolean, true)
    ),
    people as materialized (
        select d.event_id, d.occurrence_id, d.partner_id,
               lower(btrim(coalesce(nullif(t.guest_email, ''), u.email, pi.guest_email))) as email,
               coalesce(nullif(btrim(t.guest_name), ''), nullif(btrim(pi.guest_name), ''), u.display_name) as name,
               (t.status::text = 'used' or t.checked_in_at is not null or coalesce(t.admitted, 0) > 0) as attended
          from due d
          join tickets t on t.event_id = d.event_id
                        and (d.occurrence_id is null or t.occurrence_id = d.occurrence_id)
                        and t.status::text in ('valid', 'used', 'approved')
          left join purchase_intents pi on pi.id = t.purchase_intent_id
          left join users u on u.id = t.user_id
    ),
    scoped as (
        select p.*
          from people p
         where p.email like '%_@_%.__%'
           and p.email not like '%@hanghut.internal'
           and (p.attended
                or not exists (select 1 from people q
                                where q.event_id = p.event_id
                                  and q.occurrence_id is not distinct from p.occurrence_id
                                  and q.attended))
    ),
    one_each as (
        select distinct on (event_id, occurrence_id, email)
               event_id, occurrence_id, partner_id, email, name, attended
          from scoped
         order by event_id, occurrence_id, email, attended desc, name nulls last
    ),
    ins as (
        insert into event_feedback (event_id, occurrence_id, partner_id, email, name, attended)
        select event_id, occurrence_id, partner_id, email, name, attended from one_each
        on conflict do nothing
        returning 1
    )
    select count(*) into v_created from ins;

    -- (2) FIRST EMAILS, oldest first, within the budget.
    for r in
        select f.id, f.token, f.email, f.name, f.partner_id, e.title, p.business_name
          from event_feedback f
          join events e on e.id = f.event_id
          left join partners p on p.id = f.partner_id
         where f.sent_at is null and f.skipped_reason is null
         order by f.created_at
         limit v_budget
           for update of f skip locked
    loop
        -- Never mail a bounced address, someone who unsubscribed from this
        -- organizer, or someone who asked us to stop asking.
        if exists (select 1 from email_suppressions s
                    where lower(s.email) = r.email
                      and (s.partner_id is null or s.partner_id = r.partner_id))
           or exists (select 1 from feedback_optouts x
                       where x.partner_id = r.partner_id and x.email = r.email) then
            update event_feedback set skipped_reason = 'suppressed' where id = r.id;
            v_skipped := v_skipped + 1;
            continue;
        end if;

        perform pgmq.send('payment_side_effects', jsonb_build_object(
            'type', 'send_simple_email',
            'data', jsonb_build_object(
                'to', r.email,
                'subject', 'How was ' || r.title || '?',
                'html', event_feedback_email_html(r.token, r.name, r.title, r.business_name, false),
                'sender_name', coalesce(r.business_name, 'HangHut'))));
        update event_feedback set sent_at = now() where id = r.id;
        v_sent := v_sent + 1;
    end loop;

    -- (3) ONE REMINDER, 3 days later, only if they have not rated yet.
    for r in
        select f.id, f.token, f.email, f.name, f.partner_id, e.title, p.business_name
          from event_feedback f
          join events e on e.id = f.event_id
          left join partners p on p.id = f.partner_id
         where f.sent_at is not null
           and f.sent_at <= now() - interval '3 days'
           and f.sent_at >  now() - interval '10 days'
           and f.reminder_sent_at is null
           and f.rating is null
         order by f.sent_at
         limit greatest(0, v_budget - v_sent - v_skipped)
           for update of f skip locked
    loop
        if exists (select 1 from email_suppressions s
                    where lower(s.email) = r.email
                      and (s.partner_id is null or s.partner_id = r.partner_id))
           or exists (select 1 from feedback_optouts x
                       where x.partner_id = r.partner_id and x.email = r.email) then
            update event_feedback set reminder_sent_at = now(), skipped_reason = 'suppressed' where id = r.id;
            v_skipped := v_skipped + 1;
            continue;
        end if;

        perform pgmq.send('payment_side_effects', jsonb_build_object(
            'type', 'send_simple_email',
            'data', jsonb_build_object(
                'to', r.email,
                'subject', 'Quick one: how was ' || r.title || '?',
                'html', event_feedback_email_html(r.token, r.name, r.title, r.business_name, true),
                'sender_name', coalesce(r.business_name, 'HangHut'))));
        update event_feedback set reminder_sent_at = now() where id = r.id;
        v_reminded := v_reminded + 1;
    end loop;

    return jsonb_build_object('created', v_created, 'sent', v_sent,
                              'reminded', v_reminded, 'skipped', v_skipped);
end;
$$;

-- ── Who may call what ──────────────────────────────────────────────────────
-- PUBLIC and anon are separate grants; revoke both, then grant precisely.
revoke all on function public.get_event_feedback_form(uuid)               from public, anon, authenticated;
revoke all on function public.submit_event_feedback(uuid, integer, text)  from public, anon, authenticated;
revoke all on function public.feedback_opt_out(uuid)                      from public, anon, authenticated;
revoke all on function public.get_event_feedback_summary(uuid)            from public, anon, authenticated;
revoke all on function public.queue_event_feedback_emails(integer, timestamptz)        from public, anon, authenticated;
revoke all on function public.event_feedback_email_html(uuid, text, text, text, boolean) from public, anon, authenticated;

grant execute on function public.get_event_feedback_form(uuid)              to anon, authenticated, service_role;
grant execute on function public.submit_event_feedback(uuid, integer, text) to anon, authenticated, service_role;
grant execute on function public.feedback_opt_out(uuid)                     to anon, authenticated, service_role;
grant execute on function public.get_event_feedback_summary(uuid)           to service_role;
grant execute on function public.queue_event_feedback_emails(integer, timestamptz)       to service_role;

-- ── Schedule ───────────────────────────────────────────────────────────────
select cron.schedule('event-feedback-emails', '4,19,34,49 * * * *',
                     'select public.queue_event_feedback_emails(150)');

commit;

-- VERIFY:
-- select jobname, schedule, active from cron.job where jobname = 'event-feedback-emails';
-- select public.queue_event_feedback_emails(0);   -- creates rows, sends nothing
