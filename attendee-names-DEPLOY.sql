-- ============================================================================
-- ATTENDEE NAMES FOR MULTI-PERSON TICKETS — schema
--
-- THE PROBLEM
-- A tier called "Table - 8 Pax" sells ONE ticket that admits EIGHT people.
-- Nothing in the database knows that: the 8 exists only as text in the tier's
-- name. Verified on prod 2026-11-30 — no pax/capacity/admits column on
-- ticket_tiers, and those tiers have no rows in `seats` either (the 20 seats on
-- that event are attached to no tier at all). So checkout can only ever ask for
-- one person per ticket.
--
-- This is the same shape of bug as [[multi-session-events]], where a showtime
-- had nowhere to live and ended up inside the tier NAME, and 120 buyers were
-- shown the wrong hour. Real information in a free-text label is information
-- the system cannot act on.
--
-- WHAT THIS ADDS
--   1. ticket_tiers.admits_count  — how many people one ticket lets in
--   2. a wider ceiling on registration_answers.attendee_index
--   3. registration_questions.system_role — marks the auto-created Name/Email
--      questions so a guest list can find them
--
-- INERT ON ARRIVAL. admits_count defaults to 1, which is what every one of the
-- existing tiers means today, so no event changes behaviour until an organizer
-- types a number.
-- ============================================================================

begin;

-- ── 1. How many people does one of these tickets admit? ────────────────────
alter table public.ticket_tiers
    add column if not exists admits_count integer not null default 1;

comment on column public.ticket_tiers.admits_count is
    'People admitted by ONE ticket of this tier. 1 for an ordinary ticket; 8 for '
    'a "Table - 8 Pax". Checkout asks for quantity x admits_count attendees. '
    'Does NOT affect inventory: quantity_total still counts TICKETS, not people.';

do $$
begin
    if not exists (select 1 from pg_constraint where conname = 'ticket_tiers_admits_count_check') then
        alter table public.ticket_tiers
            add constraint ticket_tiers_admits_count_check
            check (admits_count between 1 and 100);
    end if;
end $$;

-- ── 2. Raise the attendee ceiling from 100 to 500 ──────────────────────────
-- 100 was chosen when one ticket meant one person. It does not survive this
-- change: an 11-pax couch x 10 tickets needs 110 slots, and the 101st INSERT
-- would raise a check violation DURING CHECKOUT. The guard still exists — it
-- stops a crafted payload writing thousands of rows — it is just no longer
-- reachable by a real purchase.
alter table public.registration_answers
    drop constraint if exists registration_answers_attendee_index_check;

alter table public.registration_answers
    add constraint registration_answers_attendee_index_check
    check (attendee_index is null or (attendee_index between 1 and 500));

-- ── 3. Mark the auto-created Name / Email questions ────────────────────────
-- "Collect every attendee's name" creates two ordinary per-attendee questions
-- rather than inventing an attendee table. That reuses the storage, the
-- checkout rendering, the Responses view and the CSV export that already work.
--
-- But a guest list has to know WHICH question holds a name and which holds an
-- email, and it cannot go by the label — an organizer can rename them, and
-- someone else's hand-made question called "Name" must not be mistaken for one.
-- Hence an explicit role rather than a guess.
alter table public.registration_questions
    add column if not exists system_role text;

do $$
begin
    if not exists (select 1 from pg_constraint where conname = 'registration_questions_system_role_check') then
        alter table public.registration_questions
            add constraint registration_questions_system_role_check
            check (system_role is null or system_role in ('attendee_name', 'attendee_email'));
    end if;
end $$;

comment on column public.registration_questions.system_role is
    'Set only on the questions created by "Collect every attendee''s name". '
    'NULL for every question an organizer wrote themselves. The guest list reads '
    'this, never the label, because labels are editable and not unique.';

-- At most one of each role per event, so a guest list never has to choose
-- between two "name" questions. Partial, so the thousands of NULLs are ignored.
create unique index if not exists uniq_question_system_role_per_event
    on public.registration_questions (event_id, system_role)
    where system_role is not null;

commit;

-- ============================================================================
-- VERIFY (expect: 1, 1, 0, true  — then the counts stay 0 until used)
-- ============================================================================
-- select count(*) from information_schema.columns
--   where table_name='ticket_tiers' and column_name='admits_count';            -- 1
-- select count(*) from information_schema.columns
--   where table_name='registration_questions' and column_name='system_role';   -- 1
-- select count(*) from ticket_tiers where admits_count <> 1;                    -- 0
-- select pg_get_constraintdef(oid) like '%500%'
--   from pg_constraint where conname='registration_answers_attendee_index_check';
--                                                                               -- true
--
-- WHY A SQL EDITOR WILL WARN
--   It scans for words. The one DROP here is `drop constraint if exists` on the
--   attendee_index check, immediately re-added one statement later with a higher
--   ceiling — a check constraint holds no data, and dropping it cannot delete a
--   row. Everything else is ADD COLUMN / ADD CONSTRAINT / CREATE INDEX.
--
-- ROLLBACK
--   alter table registration_answers drop constraint if exists registration_answers_attendee_index_check;
--   alter table registration_answers add constraint registration_answers_attendee_index_check
--       check (attendee_index is null or (attendee_index between 1 and 100));
--   drop index if exists uniq_question_system_role_per_event;
--   alter table registration_questions drop column if exists system_role;
--   alter table ticket_tiers drop constraint if exists ticket_tiers_admits_count_check;
--   alter table ticket_tiers drop column if exists admits_count;
--   (Reverting the 100 ceiling will FAIL if any answer already uses an index
--    above it. Check first: select max(attendee_index) from registration_answers;)
-- ============================================================================
