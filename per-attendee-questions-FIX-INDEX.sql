-- ============================================================================
-- FIX: uniq_registration_answer_per_attendee is missing attendee_index
--
-- WHAT IS ON PROD RIGHT NOW (read back 2026-11-28, after the deploy ran):
--   CREATE UNIQUE INDEX uniq_registration_answer_per_attendee
--     ON public.registration_answers (registration_id, question_id, ticket_id)
--     NULLS NOT DISTINCT;
--
-- WHAT per-attendee-questions-DEPLOY.sql ASKED FOR:
--   ... (registration_id, question_id, ticket_id, attendee_index) NULLS NOT DISTINCT
--
-- attendee_index is absent. I cannot tell from here how (the deploy file's text
-- names all four columns), but the live definition is the live definition.
--
-- ── WHY THIS BREAKS THE FEATURE OUTRIGHT ───────────────────────────────────
--
-- Per-attendee answers are collected BEFORE tickets exist, so every one of
-- them has ticket_id = NULL. Under NULLS NOT DISTINCT, NULL equals NULL, so
-- for one registration answering one question for four tickets the index key
-- is the SAME for all four:
--
--     (reg, question, NULL)   <- ticket 1
--     (reg, question, NULL)   <- ticket 2   ** duplicate **
--
-- The second row raises unique_violation. Worse, the order-level row already
-- occupies that exact key, so even ticket 1 collides. A buyer taking two or
-- more tickets would hit a hard error at checkout.
--
-- The 3-column index is not WRONG for today's data -- it correctly enforces one
-- answer per question per ticket -- it just cannot see attendee slots. So it has
-- to be replaced, not supplemented.
--
-- ── WHY RE-RUNNING THE DEPLOY FILE WILL NOT FIX THIS ───────────────────────
--
-- It says CREATE UNIQUE INDEX **IF NOT EXISTS**. An index with that name now
-- exists, so Postgres skips the statement and reports success while leaving the
-- wrong definition in place. The old index must be dropped by name first, which
-- is what this file does.
-- ============================================================================

begin;

-- Safe to drop: it was created minutes ago by the deploy, nothing references it
-- by name, and the correct index replacing it covers a strict superset of what
-- it enforced. Dropping a unique index does not touch a single row of data.
drop index if exists public.uniq_registration_answer_per_attendee;

create unique index uniq_registration_answer_per_attendee
    on public.registration_answers (registration_id, question_id, ticket_id, attendee_index)
    nulls not distinct;

commit;

-- ============================================================================
-- VERIFY -- the definition must now name FOUR columns ending in attendee_index
-- ============================================================================
-- select indexdef from pg_indexes
-- where indexname = 'uniq_registration_answer_per_attendee';
--
-- expect:
--   CREATE UNIQUE INDEX uniq_registration_answer_per_attendee
--     ON public.registration_answers
--     USING btree (registration_id, question_id, ticket_id, attendee_index)
--     NULLS NOT DISTINCT
--
-- Row count must be untouched (20,528 before this file ran):
-- select count(*) from registration_answers;
-- ============================================================================
