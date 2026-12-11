-- ============================================================================
-- MULTI-NIGHT SEATS — STEP 2: BOOKING STOPS MARKING A SEAT "SOLD FOR EVERY NIGHT"
--
-- THE PROBLEM
-- book_seats_for_intent runs when an order is paid (xendit-webhook) or when a
-- free seated order completes (create-purchase-intent). It sets
-- seats.status = 'booked'. A seat row has no night, so that one flag means
-- "sold on EVERY night". For Chrome Dinagyang, selling couch VIP 05 for
-- Saturday would make it unbuyable for Sunday too.
--
-- THE CHANGE -- one branch, nothing else.
--   Order WITHOUT a night (every order on the platform today, TRESPASSING
--   included): runs the original UPDATE, byte for byte. Same rows, same count.
--   Order WITH a night: does NOT touch seats.status. "Taken on that night" is
--   recorded by the ticket itself -- tickets.occurrence_id plus the per-night
--   unique index tickets_one_live_ticket_per_seat_night (live since Phase 2c).
--   Returns how many seated tickets the order has, so the callers' log line
--   still says something true.
-- The hold cleanup at the end is unchanged for both.
--
-- WHY THIS IS SAFE TO RUN WHILE TRESPASSING SELLS
-- 0 purchase_intents carry an occurrence_id (verified 2026-12-11), so every
-- call takes the ELSE branch, which is the original body.
-- The signature is unchanged, so CREATE OR REPLACE replaces it IN PLACE:
-- grants, owner and SECURITY DEFINER are kept; no second overload appears.
--
-- CALLERS (both checked): they use the return value only for a log line, and
-- log -- never throw -- on error. So the return value cannot break a purchase.
--
-- DELIBERATELY NOT CHANGED (known, separate, out of scope for a money-path
-- edit that must be minimal):
--   * no `SET search_path` on this SECURITY DEFINER function
--   * no status filter on tickets (would also book a cancelled ticket's seat
--     on the same order)
--   * granted to anon
-- ============================================================================

CREATE OR REPLACE FUNCTION public.book_seats_for_intent(p_intent_id uuid)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
AS $function$
DECLARE
  v_count integer;
BEGIN
  -- Multi-night order: the seat is taken for THAT night only, and the ticket's
  -- occurrence_id already says so. Leave the all-nights flag alone.
  IF EXISTS (SELECT 1 FROM purchase_intents
             WHERE id = p_intent_id AND occurrence_id IS NOT NULL) THEN
    SELECT count(*) INTO v_count FROM tickets
    WHERE purchase_intent_id = p_intent_id AND seat_id IS NOT NULL;
  ELSE
  UPDATE seats
  SET status = 'booked'
  WHERE id IN (
    SELECT seat_id FROM tickets
    WHERE purchase_intent_id = p_intent_id AND seat_id IS NOT NULL
  );
  GET DIAGNOSTICS v_count = ROW_COUNT;
  END IF;

  DELETE FROM seat_holds WHERE session_id = p_intent_id::text;
  RETURN v_count;
END;
$function$;

-- ============================================================================
-- VERIFY
-- 1) still exactly ONE book_seats_for_intent, and it has the new branch:
--    select count(*) as overloads,
--           bool_and(prosrc like '%occurrence_id IS NOT NULL%') as has_branch,
--           bool_and(prosecdef) as still_definer
--    from pg_proc where proname = 'book_seats_for_intent';
--    -- expect 1, true, true
-- 2) grants unchanged (anon, authenticated, service_role still EXECUTE):
--    select has_function_privilege('anon','public.book_seats_for_intent(uuid)','execute');
-- 3) still no order carries a night:
--    select count(*) from purchase_intents where occurrence_id is not null;  -- 0
--
-- ROLLBACK: paste the book_seats_for_intent block from
--   rollback/before_multinight_2026-12-11.sql  (md5 b517b6034142004396f8280ba812a61a)
-- Same signature, so it restores in place.
-- ============================================================================
