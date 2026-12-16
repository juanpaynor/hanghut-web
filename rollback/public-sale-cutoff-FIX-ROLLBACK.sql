-- ROLLBACK for public-sale-cutoff-FIX-DEPLOY.sql (restores the 2026-12-16 pre-fix text exactly)
do $rb$
declare
  v_def  text := pg_get_functiondef('public.submit_event_request(uuid,jsonb,uuid,text,text)'::regprocedure);
  v_new1 text := E'presale_registration_closes_at\n      INTO v_event';
  v_old1 text := E'presale_registration_closes_at, public_sale_starts_at\n      INTO v_event';
  v_new2 text := E'       AND v_eligibility = ''none'' THEN\n        RAISE EXCEPTION ''Registration for this event has closed''';
  v_old2 text := E'       AND v_eligibility = ''none''\n       -- Public sale open = the list no longer matters (fix 2026-12-16).\n       AND (v_event.public_sale_starts_at IS NULL OR now() < v_event.public_sale_starts_at) THEN\n        RAISE EXCEPTION ''Registration for this event has closed''';
begin
  if position(v_old1 in v_def) = 0 or position(v_old2 in v_def) = 0 then
    raise exception 'fix not present; nothing to roll back';
  end if;
  execute replace(replace(v_def, v_old1, v_new1), v_old2, v_new2);
  if md5(pg_get_functiondef('public.submit_event_request(uuid,jsonb,uuid,text,text)'::regprocedure)) <> '9072a8f2dfd08f1c335a41a3f9615fda' then
    raise exception 'rollback text mismatch; aborted';
  end if;
end
$rb$;
