-- ROLLBACK for byaheng-copy-map-to-main-DEPLOY.sql — ONLY valid BEFORE main's map is
-- published. Puts main's old draft and seat picking mode back from the backup.
begin;
update seat_map_drafts d
   set canvas_data = b.canvas_data, version = d.version + 1,
       base_published_version = b.base_published_version, updated_at = now()
  from backup.byaheng_main_before_copy_20261213 b
 where d.event_id = 'c96020ac-5a30-457b-a679-312a3afd2830' and b.event_id = d.event_id;
update events e set seat_selection_mode = b.old_seat_selection_mode
  from backup.byaheng_main_before_copy_20261213 b
 where e.id = 'c96020ac-5a30-457b-a679-312a3afd2830';
commit;
