-- AFTER-DEPLOY TEST for answers-on-conflict-FIX — one atomic DO block, RAISES at
-- the end so everything rolls back. Uses the HIDDEN test event "Revel At The
-- Palace" and a throwaway question. Success is 'ALL 4 CHECKS PASSED (rolled back)'.
do $test$
declare
  v_revel uuid := '266b9025-5970-453f-867d-09bcb76e5dba';
  v_q uuid; v_reg uuid; r jsonb; v_log text := '';
begin
  insert into registration_questions (event_id, label, question_type, is_required, display_order)
  values (v_revel, 'Step test question', 'short_text', true, 999) returning id into v_q;

  -- 1. a guest registers with an answer: saved (this is what "Registration Failed" broke)
  r := public.submit_event_request(v_revel, jsonb_build_array(jsonb_build_object('question_id', v_q, 'answer', 'hello')),
                                   null, 'onconflict-test-1@example.com', 'Test One');
  v_reg := (r->>'registration_id')::uuid;
  if v_reg is null or (select answer from registration_answers where registration_id = v_reg and question_id = v_q) <> 'hello' then
    raise exception 'TEST 1 FAILED: %', r;
  end if;
  v_log := v_log || ' 1:ok';

  -- 2. the same guest comes back and changes the answer: still ONE row, new value
  r := public.submit_event_request(v_revel, jsonb_build_array(jsonb_build_object('question_id', v_q, 'answer', 'changed')),
                                   null, 'onconflict-test-1@example.com', 'Test One');
  if (r->>'registration_id')::uuid <> v_reg
     or (select count(*) from registration_answers where registration_id = v_reg and question_id = v_q) <> 1
     or (select answer from registration_answers where registration_id = v_reg and question_id = v_q) <> 'changed' then
    raise exception 'TEST 2 FAILED: %', r;
  end if;
  v_log := v_log || ' 2:ok';

  -- 3. per-guest answers (checkout step 1b) sit alongside, not on top
  perform public.upsert_registration_answers(v_reg, jsonb_build_array(
    jsonb_build_object('question_id', v_q, 'answer', 'guest one', 'attendee_index', 1),
    jsonb_build_object('question_id', v_q, 'answer', 'guest two', 'attendee_index', 2)));
  if (select count(*) from registration_answers where registration_id = v_reg and question_id = v_q) <> 3 then
    raise exception 'TEST 3 FAILED: expected 3 rows (order-level + 2 guests)';
  end if;
  v_log := v_log || ' 3:ok';

  -- 4. the attendee-link statement shape works against the index
  insert into registration_answers (registration_id, question_id, ticket_id, answer)
  values (v_reg, v_q, null, 'via attendee link')
  on conflict (registration_id, question_id, ticket_id, attendee_index)
  do update set answer = excluded.answer;
  if (select answer from registration_answers where registration_id = v_reg and question_id = v_q and attendee_index is null) <> 'via attendee link' then
    raise exception 'TEST 4 FAILED';
  end if;
  v_log := v_log || ' 4:ok';

  raise exception 'ALL 4 CHECKS PASSED (rolled back):%', v_log;
end
$test$;
