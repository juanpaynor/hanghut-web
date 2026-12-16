-- TEST: applies the fix + 4 checks in ONE block, then rolls everything back on purpose.
do $test$
declare

  v_def  text := pg_get_functiondef('public.submit_event_request(uuid,jsonb,uuid,text,text)'::regprocedure);
  v_old1 text := E'presale_registration_closes_at\n      INTO v_event';
  v_new1 text := E'presale_registration_closes_at, public_sale_starts_at\n      INTO v_event';
  v_old2 text := E'       AND v_eligibility = ''none'' THEN\n        RAISE EXCEPTION ''Registration for this event has closed''';
  v_new2 text := E'       AND v_eligibility = ''none''\n       -- Public sale open = the list no longer matters (fix 2026-12-16).\n       AND (v_event.public_sale_starts_at IS NULL OR now() < v_event.public_sale_starts_at) THEN\n        RAISE EXCEPTION ''Registration for this event has closed''';
  ev uuid := 'c96020ac-5a30-457b-a679-312a3afd2830';
  em text := 'cutoff-test-' || gen_random_uuid() || '@hanghut.internal';
  code text; n int := 0;
  function_result jsonb;
begin

  if md5(v_def) <> '9072a8f2dfd08f1c335a41a3f9615fda' then
    raise exception 'submit_event_request changed since this was written (md5 %). Nothing applied.', md5(v_def);
  end if;
  if (length(v_def) - length(replace(v_def, v_old1, ''))) / length(v_old1) <> 1
     or (length(v_def) - length(replace(v_def, v_old2, ''))) / length(v_old2) <> 1 then
    raise exception 'anchor text not found exactly once. Nothing applied.';
  end if;
  -- 0. BEFORE the fix: prove the bug (stranger refused during public sale)
  begin
    function_result := submit_event_request(ev, '[]'::jsonb, null, 'z-'||em, 'Test');
    code := 'ok';
  exception when others then code := sqlstate; end;
  if code <> 'P0006' then raise exception 'T0: bug did not reproduce (%)', code; end if;
  n := n + 1;

  execute replace(replace(v_def, v_old1, v_new1), v_old2, v_new2);

  -- 1. Public sale open (real BeatBridge state): stranger must NOT get P0006
  begin
    function_result := submit_event_request(ev, '[]'::jsonb, null, em, 'Test');
    code := 'ok';
  exception when others then code := sqlstate; end;
  if code = 'P0006' then raise exception 'T1 FAIL: public sale still refused'; end if;
  n := n + 1;

  -- 2. Public sale in the future: cutoff still applies
  update events set public_sale_starts_at = now() + interval '1 day' where id = ev;
  begin
    function_result := submit_event_request(ev, '[]'::jsonb, null, 'b-'||em, 'Test');
    code := 'ok';
  exception when others then code := sqlstate; end;
  if code <> 'P0006' then raise exception 'T2 FAIL: presale cutoff not enforced (%)', code; end if;
  n := n + 1;

  -- 3. Presale-only event (no public date): cutoff still applies
  update events set public_sale_starts_at = null where id = ev;
  begin
    function_result := submit_event_request(ev, '[]'::jsonb, null, 'c-'||em, 'Test');
    code := 'ok';
  exception when others then code := sqlstate; end;
  if code <> 'P0006' then raise exception 'T3 FAIL: presale-only cutoff not enforced (%)', code; end if;
  n := n + 1;

  -- 4. List still open: no P0006
  update events set presale_registration_closes_at = now() + interval '1 hour' where id = ev;
  begin
    function_result := submit_event_request(ev, '[]'::jsonb, null, 'd-'||em, 'Test');
    code := 'ok';
  exception when others then code := sqlstate; end;
  if code = 'P0006' then raise exception 'T4 FAIL: open list refused'; end if;
  n := n + 1;

  raise exception 'ALL % CHECKS PASSED (rolled back)', n;
end
$test$;
