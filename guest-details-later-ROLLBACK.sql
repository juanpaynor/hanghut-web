-- ROLLBACK for guest-details-later-DEPLOY.sql: restores the four functions from
-- backup.fn_defs_guest_details_20261214 and drops the helpers. The two new
-- columns are LEFT (dropping them would forget organizer settings); with the
-- functions restored nothing reads them. Run as ONE paste.
begin;
do $rb$
declare r record;
begin
  for r in select def from backup.fn_defs_guest_details_20261214 loop
    execute r.def;
  end loop;
end $rb$;
drop function if exists public.attendee_status_for_scope(uuid, text, uuid);
drop function if exists public.ticket_inherited_answers(uuid);
drop function if exists public.attendee_detail_closes_at(uuid);
commit;
