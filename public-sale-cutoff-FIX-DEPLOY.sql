-- FIX: "Registration closed — The organizer has closed the list for this event"
--      shown to buyers AFTER the public sale opened (BeatBridge, 16 Dec 2026).
--
-- ROOT CAUSE: submit_event_request's list cutoff (P0006) refuses anyone with no
--   registration once presale_registration_closes_at has passed. It never looked
--   at public_sale_starts_at, so after the public sale opened every NEW buyer on
--   an event with questions was refused (checkout calls submit_event_request to
--   hold the answers). check_presale_access was already correct.
--
-- THE FIX: the cutoff only applies while the event is NOT yet on public sale:
--   public_sale_starts_at IS NULL (presale-only event) OR now() < public_sale_starts_at.
--   Two text swaps on the live definition, md5-guarded, each asserted exactly once.
--   Nothing else changes: approval, invite-only, ration, required questions, reuse.
-- GRANTS: unchanged (CREATE OR REPLACE keeps them).
-- ROLLBACK: rollback/public-sale-cutoff-FIX-ROLLBACK.sql
do $deploy$
declare
  v_def  text := pg_get_functiondef('public.submit_event_request(uuid,jsonb,uuid,text,text)'::regprocedure);
  v_old1 text := E'presale_registration_closes_at\n      INTO v_event';
  v_new1 text := E'presale_registration_closes_at, public_sale_starts_at\n      INTO v_event';
  v_old2 text := E'       AND v_eligibility = ''none'' THEN\n        RAISE EXCEPTION ''Registration for this event has closed''';
  v_new2 text := E'       AND v_eligibility = ''none''\n       -- Public sale open = the list no longer matters (fix 2026-12-16).\n       AND (v_event.public_sale_starts_at IS NULL OR now() < v_event.public_sale_starts_at) THEN\n        RAISE EXCEPTION ''Registration for this event has closed''';
begin
  if md5(v_def) <> '9072a8f2dfd08f1c335a41a3f9615fda' then
    raise exception 'submit_event_request changed since this was written (md5 %). Nothing applied.', md5(v_def);
  end if;
  if (length(v_def) - length(replace(v_def, v_old1, ''))) / length(v_old1) <> 1
     or (length(v_def) - length(replace(v_def, v_old2, ''))) / length(v_old2) <> 1 then
    raise exception 'anchor text not found exactly once. Nothing applied.';
  end if;
  execute replace(replace(v_def, v_old1, v_new1), v_old2, v_new2);
end
$deploy$;

-- VERIFY: select pg_get_functiondef('public.submit_event_request(uuid,jsonb,uuid,text,text)'::regprocedure) like '%now() < v_event.public_sale_starts_at%';
