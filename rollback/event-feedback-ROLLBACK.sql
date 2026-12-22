-- ROLLBACK for event-feedback-DEPLOY.sql. Removes everything it added; touches nothing else.
-- NOTE: this deletes any feedback already collected.
begin;
select cron.unschedule('event-feedback-emails') where exists (select 1 from cron.job where jobname = 'event-feedback-emails');
drop function if exists public.queue_event_feedback_emails(integer, timestamptz);
drop function if exists public.event_feedback_email_html(uuid, text, text, text, boolean);
drop function if exists public.get_event_feedback_summary(uuid);
drop function if exists public.feedback_opt_out(uuid);
drop function if exists public.submit_event_feedback(uuid, integer, text);
drop function if exists public.get_event_feedback_form(uuid);
drop table if exists public.feedback_optouts;
drop table if exists public.event_feedback;
commit;
