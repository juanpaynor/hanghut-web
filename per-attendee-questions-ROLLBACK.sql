-- ============================================================================
-- ROLLBACK for per-attendee-questions-DEPLOY.sql
--
-- Run this and prod is back exactly where it was before that file.
--
-- The function body below is the VERBATIM definition captured from prod with
-- pg_get_functiondef() on 2026-11-28, immediately before the deploy was
-- written. It is not a reconstruction.
--
-- ORDER MATTERS: restore the function FIRST. It is the only part that changes
-- behaviour, so if you only want to undo the behaviour and keep the (harmless,
-- unused) columns, run section 1 alone and stop.
--
-- ⚠ If the frontend has already been pushed, roll THAT back too, or revert this
-- in the other order: the pushed code selects attendee_index and writes
-- per_attendee, so dropping the columns under a live frontend breaks the
-- Responses page and question saving. Safe sequence is: revert the frontend
-- deploy, then run section 2.
-- ============================================================================

-- ── 1. Put the original function back ──────────────────────────────────────
-- Safe on its own and at any time. Per-attendee answers already written stay in
-- the table (they just stop being read as such), and ordinary answers behave
-- exactly as they did before the deploy.
--
-- NOTE this original has the two bugs the deploy fixed, and restoring it
-- restores them:
--   a) deletes by question_id alone, so saving attendee 2 wipes attendee 1
--   b) deletes rows that carry a ticket_id, destroying /d/<token> answers
-- That is the correct trade if the new version is misbehaving, but do not leave
-- it here indefinitely.
CREATE OR REPLACE FUNCTION public.upsert_registration_answers(
    p_registration_id uuid,
    p_answers jsonb
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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

    -- Answering again replaces, never duplicates.
    DELETE FROM registration_answers ra
    WHERE ra.registration_id = p_registration_id
      AND ra.question_id IN (
          SELECT (a->>'question_id')::UUID
          FROM jsonb_array_elements(COALESCE(p_answers, '[]'::jsonb)) AS a
          WHERE a->>'question_id' IS NOT NULL
      );

    -- The join to registration_questions is the guard: a caller can only answer
    -- questions that belong to THIS registration's event.
    INSERT INTO registration_answers (registration_id, question_id, answer)
    SELECT
        p_registration_id,
        q.id,
        CASE
            WHEN jsonb_typeof(a->'answer') = 'string' THEN a->>'answer'
            ELSE (a->'answer')::TEXT
        END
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


-- ── 2. Remove the schema (OPTIONAL, and only with the frontend reverted) ───
-- Commented out deliberately. The columns are inert once section 1 has run, so
-- there is no urgency, and dropping them under a live frontend breaks pages.
-- Uncomment only when you actually want them gone.
--
-- Dropping attendee_index DOES discard any per-ticket answers already
-- collected. Check first if that matters:
--     select count(*) from registration_answers where attendee_index is not null;
--
-- drop index if exists public.uniq_registration_answer_per_attendee;
-- alter table public.registration_answers
--     drop constraint if exists registration_answers_attendee_index_check;
-- alter table public.registration_answers  drop column if exists attendee_index;
-- alter table public.registration_questions drop column if exists per_attendee;


-- ── Verify the rollback ────────────────────────────────────────────────────
-- Expect the function source to contain NEITHER 'attendee_index' NOR
-- 'ra.ticket_id IS NULL':
--
-- select pg_get_functiondef(p.oid) like '%attendee_index%' as still_new
-- from pg_proc p join pg_namespace n on n.oid = p.pronamespace
-- where n.nspname = 'public' and p.proname = 'upsert_registration_answers';
-- -- expect: false
-- ============================================================================
