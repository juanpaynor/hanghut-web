-- ============================================================================
-- INCIDENT 2026-11-21 — a recycled ticket row carried the previous almost-buyer's
-- email, so the WRONG ACCOUNT saw valid entry QR codes in My Tickets.
--
-- WHAT HAPPENED. 6 valid tickets on TRESPASSING SA MUSIC MUSEUM carried an email
-- belonging to someone other than the person who paid:
--
--   TK-EC89EC18 BL244  paid by carylmcleenmae@   showed to gerbe_ortiz@
--   TK-5A53F141 D421   paid by attycoco1@ 5,030  showed to jasminetapong@
--   TK-E4394061 D422   paid by attycoco1@ 5,030  showed to jasminetapong@
--   TK-5E667741 BL241  paid by johnpauloaguilera@ showed to jasminetapong@
--   TK-490D9B9E BL242  paid by johnpauloaguilera@ showed to jasminetapong@
--   TK-1FE9D4C1 F609   paid by lorenzvillahermosa@ 5,030 showed to drewbandrew@
--
-- Each of the three wrong recipients had a run of FAILED checkouts on this event
-- immediately before the contaminated tickets appeared (Gerbe 3 on 11 Nov,
-- Jasmine 11 failed + 2 expired on 13 Nov, Drew 3 on 13 Nov).
--
-- THE CHAIN.
--   1. A failed checkout leaves its reserved rows released with
--      `status = 'available'` and NOTHING else cleared -- see
--      create-purchase-intent lines ~1018 (tier capacity) and ~1071 (seat
--      assignment), both of which do `.update({ status: 'available' })` alone.
--      The dead purchase_intent_id, guest_name and guest_email all stay put.
--   2. populate_ticket_guest_info only CLEARS when purchase_intent_id goes NULL.
--      Because step 1 never nulls it, the clearing branch never ran. Verified on
--      prod: all 16 poisoned pool rows were `available` with a dead intent still
--      attached.
--   3. On reassignment the same trigger fills guest fields ONLY IF THEY ARE
--      NULL, so the stranger's email survived into the new owner's ticket.
--   4. get_user_tickets matches a guest ticket on lower(trim(guest_email)),
--      so the previous almost-buyer saw a stranger's seat and QR.
--
-- WHAT THIS FILE DOES. It fixes step 2/3 -- the trigger -- which is the layer
-- that catches EVERY path, including release paths neither we nor the bug report
-- have found. The edge-function release paths are fixed separately; this is the
-- backstop that holds even if another one is added later.
--
-- Containment already done (2026-11-21, before this ran): the 16 unsold poisoned
-- pool rows were scrubbed, snapshot kept in public._incident_20261121_poisoned_pool.
-- ============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.populate_ticket_guest_info()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
DECLARE
    v_guest_name  text;
    v_guest_email text;
BEGIN
    -- Releasing a ticket must not leave the previous almost-buyer's details on
    -- it, or a resold ticket would carry a stranger's name.
    IF NEW.purchase_intent_id IS NULL THEN
        NEW.guest_name  := NULL;
        NEW.guest_email := NULL;
        RETURN NEW;
    END IF;

    -- THE FIX. A row whose OWNER CHANGED is a different person's ticket now, so
    -- its identity is re-derived from the new order unconditionally. The old
    -- behaviour (fill only when NULL) silently preserved the previous occupant's
    -- email through a reassignment, which is the whole incident.
    --
    -- This deliberately covers INSERT too: a row can be created already carrying
    -- guest fields, and the only identity we trust is the order's.
    IF TG_OP = 'INSERT'
       OR NEW.purchase_intent_id IS DISTINCT FROM OLD.purchase_intent_id
    THEN
        SELECT guest_name, guest_email INTO v_guest_name, v_guest_email
        FROM public.purchase_intents WHERE id = NEW.purchase_intent_id;

        -- Assign unconditionally, NOT "if not null". A logged-in buyer's intent
        -- legitimately has no guest_email, and in that case the ticket must have
        -- none either -- carrying the previous guest's address forward is exactly
        -- the leak. user_id is what identifies those tickets.
        NEW.guest_name  := v_guest_name;
        NEW.guest_email := v_guest_email;

        RETURN NEW;
    END IF;

    -- SAME owner, later UPDATE. Only fill gaps, never overwrite -- this is what
    -- preserves save_attendee_details(), which sets guest_name to the real
    -- attendee after purchase. That is a supported, explicit assignment and must
    -- survive; it runs on the same purchase_intent_id, so it lands here.
    IF NEW.user_id IS NULL AND (NEW.guest_name IS NULL OR NEW.guest_email IS NULL) THEN
        SELECT guest_name, guest_email INTO v_guest_name, v_guest_email
        FROM public.purchase_intents WHERE id = NEW.purchase_intent_id;
        IF v_guest_name  IS NOT NULL THEN NEW.guest_name  := v_guest_name;  END IF;
        IF v_guest_email IS NOT NULL THEN NEW.guest_email := v_guest_email; END IF;
    END IF;

    RETURN NEW;
END;
$function$;

COMMIT;
