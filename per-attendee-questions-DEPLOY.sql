-- ============================================================================
-- PER-ATTENDEE REGISTRATION QUESTIONS — Phase 1 (schema + RPC)
--
-- WHAT THIS IS FOR
-- A music festival sells tiers and wants each ticket holder to pick their own
-- drink. Tier-scoped questions already exist and already work (they are asked
-- at checkout, after the tier is chosen, and saved by
-- upsert_registration_answers). What does NOT exist is asking them ONCE PER
-- TICKET: today a buyer taking 4 VIP tickets picks one drink for all four.
--
-- WHY attendee_index AND NOT ticket_id
-- registration_answers.ticket_id already exists and is the right long-term
-- home, but it CANNOT be used at checkout: tickets do not exist until payment
-- clears and issue_tickets runs. So the answer is keyed by POSITION in the
-- order (1..N) at collection time. A later phase can map index -> ticket_id
-- once tickets exist.
--
-- That choice is deliberate and it is what keeps this change safe right now:
-- nothing here touches create-purchase-intent, issue_tickets or the seat path,
-- all of which are frozen until TRESPASSING runs on 19 December 2026.
--
-- INERT ON ARRIVAL
-- per_attendee defaults false, so every one of the ~145 existing questions
-- behaves exactly as it does today until an organizer ticks the box.
-- ============================================================================

begin;

-- ── 1. Mark a question as "ask this for every ticket" ───────────────────────
alter table public.registration_questions
    add column if not exists per_attendee boolean not null default false;

comment on column public.registration_questions.per_attendee is
    'When true, checkout asks this question once for EVERY ticket in the order '
    'instead of once for the order. Answers are stored with '
    'registration_answers.attendee_index set to the ticket position (1-based).';

-- ── 2. Which ticket in the order an answer belongs to ──────────────────────
alter table public.registration_answers
    add column if not exists attendee_index integer;

comment on column public.registration_answers.attendee_index is
    'Ticket position within the order, 1-based, for answers collected BEFORE '
    'tickets exist. NULL means the answer is order-level (one per purchase). '
    'ticket_id stays the authority once real tickets have been issued.';

-- A sane ceiling. max_tickets_per_purchase is organizer-set and small; 100 is
-- far above anything real and stops a crafted payload inserting 10,000 rows.
do $$
begin
    if not exists (
        select 1 from pg_constraint
        where conname = 'registration_answers_attendee_index_check'
    ) then
        alter table public.registration_answers
            add constraint registration_answers_attendee_index_check
            check (attendee_index is null or (attendee_index between 1 and 100));
    end if;
end $$;

-- ── 3. One answer per question per attendee ────────────────────────────────
-- NULLS NOT DISTINCT so the order-level row (both keys null) can exist exactly
-- once alongside the per-attendee rows.
--
-- VERIFIED SAFE on prod 2026-11-28 before writing this: grouping all 20,528
-- existing rows by (registration_id, question_id, ticket_id) yields ZERO groups
-- with more than one row, and attendee_index is null everywhere, so this index
-- builds without touching a single row. (The 61 pre-existing duplicate pairs on
-- (registration_id, question_id) are each one order-level row plus one
-- ticket-linked row, which this key separates correctly.)
create unique index if not exists uniq_registration_answer_per_attendee
    on public.registration_answers (registration_id, question_id, ticket_id, attendee_index)
    nulls not distinct;

-- ── 4. Teach the RPC about attendee_index ──────────────────────────────────
-- SIGNATURE UNCHANGED on purpose. attendee_index rides inside each element of
-- the existing p_answers jsonb, so checkout-client.tsx and every other current
-- caller keeps working untouched and no overload ambiguity is created.
--
-- TWO FIXES BEYOND THE NEW FEATURE:
--
--   a) The delete is now keyed on (question_id, attendee_index), not
--      question_id alone. Without this, saving attendee 2's drink would delete
--      attendee 1's — the siblings share a question_id.
--
--   b) The delete now skips rows that carry a ticket_id. The previous version
--      deleted EVERY row for the question, so a buyer who reached checkout
--      again (resumed cart, re-answered tier question) silently destroyed the
--      per-attendee answers collected afterwards by the /d/<token> flow. 105
--      rows on prod carry a ticket_id and were all exposed to that.
create or replace function public.upsert_registration_answers(
    p_registration_id uuid,
    p_answers jsonb
)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
DECLARE
    v_event_id UUID;
    v_saved INT := 0;
BEGIN
    -- Attach answers to a registration that already exists.
    --
    -- Needed because tier-scoped questions cannot be asked at the same moment
    -- as the rest: the buyer registers first, picks a tier second. Checkout
    -- collects the tier's own questions and lands them here rather than
    -- re-running submit_event_request, which wipes and rewrites every answer
    -- and would therefore destroy the ones given at the register step.
    SELECT event_id INTO v_event_id
    FROM event_registrations
    WHERE id = p_registration_id;

    IF v_event_id IS NULL THEN
        RAISE EXCEPTION 'Registration not found' USING ERRCODE = 'P0002';
    END IF;

    -- Answering again replaces, never duplicates -- per question AND per
    -- attendee. `IS NOT DISTINCT FROM` so a NULL index matches a NULL index.
    DELETE FROM registration_answers ra
    USING jsonb_array_elements(COALESCE(p_answers, '[]'::jsonb)) AS a
    WHERE ra.registration_id = p_registration_id
      AND ra.question_id = (a->>'question_id')::UUID
      AND ra.ticket_id IS NULL
      AND ra.attendee_index IS NOT DISTINCT FROM NULLIF(a->>'attendee_index', '')::INT;

    -- The join to registration_questions is the guard: a caller can only answer
    -- questions that belong to THIS registration's event.
    INSERT INTO registration_answers (registration_id, question_id, answer, attendee_index)
    SELECT
        p_registration_id,
        q.id,
        CASE
            WHEN jsonb_typeof(a->'answer') = 'string' THEN a->>'answer'
            ELSE (a->'answer')::TEXT
        END,
        NULLIF(a->>'attendee_index', '')::INT
    FROM jsonb_array_elements(COALESCE(p_answers, '[]'::jsonb)) AS a
    JOIN registration_questions q
      ON q.id = (a->>'question_id')::UUID
     AND q.event_id = v_event_id
    WHERE a->>'answer' IS NOT NULL
      AND trim(a->>'answer') <> '';

    GET DIAGNOSTICS v_saved = ROW_COUNT;

    RETURN jsonb_build_object('saved', v_saved);
END;
$function$;

commit;

-- ============================================================================
-- VERIFY (expect, in order: 0, 0, true, 'saved' with no error)
-- ============================================================================
-- select count(*) from registration_questions where per_attendee;          -- 0
-- select count(*) from registration_answers where attendee_index is not null; -- 0
-- select exists (select 1 from pg_indexes
--   where indexname = 'uniq_registration_answer_per_attendee');            -- true
--
-- ROLLBACK
--   See per-attendee-questions-ROLLBACK.sql, which carries the VERBATIM
--   previous function body (captured from prod with pg_get_functiondef before
--   this file was written, not reconstructed) plus the column drops.
--
--   Section 1 of that file -- restoring the function -- is the whole rollback
--   for BEHAVIOUR, is safe on its own, and leaves the two new columns sitting
--   inert. The column drops are optional, commented out, and must not be run
--   while the frontend that reads attendee_index is deployed.
--
-- WHY A SQL EDITOR WILL WARN ABOUT THIS FILE
--   It scans for words, not meaning. The DELETE it sees is inside the CREATE
--   FUNCTION body (stored text, executed later, and already present in the
--   function today), and every drop/alter it sees in this footer is behind a
--   `--` comment. What this file actually executes is: two ADD COLUMN, one ADD
--   CONSTRAINT, one CREATE INDEX, one CREATE OR REPLACE FUNCTION. Nothing is
--   deleted and nothing is dropped.
-- ============================================================================
