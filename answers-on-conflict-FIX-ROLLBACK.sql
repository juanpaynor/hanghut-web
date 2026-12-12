-- ROLLBACK for answers-on-conflict-FIX-DEPLOY.sql: puts the 3-column ON CONFLICT
-- back in both functions (restores md5 447806e7… and 2a9046df…). Note this brings
-- the "no unique or exclusion constraint" error back. Run as ONE paste.
do $rb$
declare
  v_fn text; v_def text;
  v_old text := 'ON CONFLICT (registration_id, question_id, ticket_id, attendee_index)';
  v_new text := 'ON CONFLICT (registration_id, question_id, ticket_id)';
begin
  foreach v_fn in array array[
    'public.submit_event_request(uuid,jsonb,uuid,text,text)',
    'public.save_attendee_details(uuid,jsonb,uuid,text,text)'] loop
    v_def := pg_get_functiondef(v_fn::regprocedure);
    if (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 1 then
      raise exception '% is not in the fixed state. Nothing applied.', v_fn;
    end if;
    execute replace(v_def, v_old, v_new);
  end loop;
end
$rb$;
