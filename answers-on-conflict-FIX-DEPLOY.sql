-- FIX: "there is no unique or exclusion constraint matching the ON CONFLICT specification"
--
-- WHAT BROKE: per-attendee-questions-FIX-INDEX.sql (~28 Nov) rebuilt
--   uniq_registration_answer_per_attendee as
--     (registration_id, question_id, ticket_id, attendee_index) NULLS NOT DISTINCT
--   but two functions still say ON CONFLICT (registration_id, question_id, ticket_id).
--   No 3-column unique index exists any more, so EVERY call that saves an answer fails:
--     submit_event_request   -> checkout + event-page register step ("Registration Failed")
--     save_attendee_details  -> the post-checkout attendee details link (/d/<token>)
--   No answer has been saved since 2026-11-16.
--
-- THE FIX: in each function, ONLY that ON CONFLICT column list changes, to the
--   index's four columns. Both statements insert attendee_index = NULL, and the
--   index is NULLS NOT DISTINCT, so the conflict target is exactly the same rows
--   as before the index changed. Nothing else in either function is touched: the
--   text is read from the live definition and edited in place, and the block
--   refuses unless the old phrase appears exactly once.
-- GRANTS: unchanged (CREATE OR REPLACE keeps them).
-- ROLLBACK: answers-on-conflict-FIX-ROLLBACK.sql
-- Run as ONE paste.
do $deploy$
declare
  v_fn   text;
  v_def  text;
  v_old  text := 'ON CONFLICT (registration_id, question_id, ticket_id)';
  v_new  text := 'ON CONFLICT (registration_id, question_id, ticket_id, attendee_index)';
  v_md5  text;
begin
  foreach v_fn in array array[
    'public.submit_event_request(uuid,jsonb,uuid,text,text)',
    'public.save_attendee_details(uuid,jsonb,uuid,text,text)'] loop
    v_def := pg_get_functiondef(v_fn::regprocedure);
    v_md5 := md5(v_def);
    if v_md5 not in ('447806e7064a13182a92c0697142e828', '2a9046df355e1943cbeb37e2fa48e7a9') then
      raise exception '% changed since this was written (md5 %). Nothing applied.', v_fn, v_md5;
    end if;
    if (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 1 then
      raise exception '% does not contain the old ON CONFLICT exactly once. Nothing applied.', v_fn;
    end if;
    execute replace(v_def, v_old, v_new);
  end loop;
end
$deploy$;

-- VERIFY (expect two rows, both fixed = true):
-- select p.proname, pg_get_functiondef(p.oid) like '%ticket_id, attendee_index)%' as fixed
-- from pg_proc p where p.proname in ('submit_event_request','save_attendee_details');
