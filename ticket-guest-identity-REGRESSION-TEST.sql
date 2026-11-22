-- ============================================================================
-- REGRESSION TEST — recycled ticket must never carry the previous buyer's email
--
-- Guards incident 2026-11-21: a failed checkout left its email on released pool
-- rows, so when a DIFFERENT buyer's order claimed one, the earlier
-- almost-buyer saw a stranger's seat and live QR code in My Tickets.
-- 6 tickets, 3 wrong recipients, including two SVIP seats from a paid 5,030 order.
--
-- Acceptance criterion 4 from the bug report: "two synthetic buyers. When the
-- first buyer's reservation fails and the second buyer completes an order using
-- the released inventory, only the second buyer should see those tickets."
--
-- SAFE TO RUN ON PROD.
--   * It writes to the "Secondary Test Event" on our own Hanghut Events partner,
--     never a customer's event.
--   * registration_id stays NULL, so trg_notify_organizer_on_paid_ticket does
--     NOT fire -- that trigger only posts when a registration is attached. No
--     organizer is emailed.
--   * user_id stays NULL, so no auto-follow is created.
--   * Every row it creates is deleted again, including on failure, which also
--     unwinds the tickets_sold / quantity_sold counter triggers.
--
-- Run the whole file. The last statement prints a PASS/FAIL table.
-- ============================================================================

drop table if exists public._tg_test_results;
create table public._tg_test_results(
    ord int, step text, expected text, actual text, pass boolean
);

do $$
declare
    -- Secondary Test Event, owned by Hanghut Events (our own partner).
    v_ev    uuid := '405e7748-3138-4c2d-9e8c-58af1aff2f6e';
    v_a     uuid;
    v_b     uuid;
    v_t     uuid;
    v_email text;
    v_name  text;
begin
    if not exists (select 1 from events where id = v_ev) then
        raise exception 'Test event % not found -- edit v_ev before running.', v_ev;
    end if;

    -- ── Buyer A starts a checkout ────────────────────────────────────────
    insert into purchase_intents (
        event_id, quantity, unit_price, subtotal, platform_fee, total_amount,
        status, expires_at, xendit_external_id, guest_email, guest_name)
    values (v_ev, 1, 0, 0, 0, 0, 'pending', now() + interval '15 minutes',
            'tgtest_a_' || gen_random_uuid(), 'buyer_a@test.invalid', 'Buyer A')
    returning id into v_a;

    -- A pool ticket reserved to A.
    insert into tickets (event_id, purchase_intent_id, status, ticket_number, qr_code)
    values (v_ev, v_a, 'reserved',
            'TGTEST-' || substr(gen_random_uuid()::text, 1, 8), 'tgtest-qr')
    returning id into v_t;

    select guest_email into v_email from tickets where id = v_t;
    insert into public._tg_test_results values (1,
        'A reserves -> ticket carries A',
        'buyer_a@test.invalid', coalesce(v_email, 'NULL'),
        v_email = 'buyer_a@test.invalid');

    -- ── A's checkout FAILS exactly the way the bug did ───────────────────
    -- Status flipped, nothing else cleared. This is what the old
    -- create-purchase-intent release paths did.
    update tickets set status = 'available' where id = v_t;

    select guest_email into v_email from tickets where id = v_t;
    insert into public._tg_test_results values (2,
        'A fails (status-only release)',
        'anything -- next step is what matters', coalesce(v_email, 'NULL'), true);

    -- ── Buyer B completes an order and claims THAT SAME released row ─────
    insert into purchase_intents (
        event_id, quantity, unit_price, subtotal, platform_fee, total_amount,
        status, expires_at, xendit_external_id, guest_email, guest_name)
    values (v_ev, 1, 0, 0, 0, 0, 'completed', now() + interval '15 minutes',
            'tgtest_b_' || gen_random_uuid(), 'buyer_b@test.invalid', 'Buyer B')
    returning id into v_b;

    update tickets set status = 'valid', purchase_intent_id = v_b where id = v_t;

    select guest_email, guest_name into v_email, v_name from tickets where id = v_t;

    -- THE ASSERTION THE INCIDENT IS ABOUT.
    insert into public._tg_test_results values (3,
        'B claims it -> email is B, NOT A',
        'buyer_b@test.invalid', coalesce(v_email, 'NULL'),
        v_email = 'buyer_b@test.invalid');

    insert into public._tg_test_results values (4,
        'B claims it -> name follows too',
        'Buyer B', coalesce(v_name, 'NULL'), v_name = 'Buyer B');

    -- ── A supported attendee assignment must SURVIVE ─────────────────────
    -- save_attendee_details() sets guest_name on the SAME order. That is an
    -- explicit, supported assignment and the fix must not stamp over it.
    update tickets set guest_name = 'Real Attendee' where id = v_t;

    select guest_name, guest_email into v_name, v_email from tickets where id = v_t;
    insert into public._tg_test_results values (5,
        'attendee name preserved (same order)',
        'Real Attendee', coalesce(v_name, 'NULL'), v_name = 'Real Attendee');

    insert into public._tg_test_results values (6,
        'and that did not disturb the email',
        'buyer_b@test.invalid', coalesce(v_email, 'NULL'),
        v_email = 'buyer_b@test.invalid');

    -- ── Full release clears identity entirely ────────────────────────────
    update tickets set status = 'available', purchase_intent_id = null where id = v_t;
    select guest_email into v_email from tickets where id = v_t;
    insert into public._tg_test_results values (7,
        'released to pool -> identity cleared',
        'NULL', coalesce(v_email, 'NULL'), v_email is null);

    -- ── Cleanup ──────────────────────────────────────────────────────────
    delete from tickets where id = v_t;
    delete from purchase_intents where id in (v_a, v_b);

exception when others then
    -- Never leave test rows behind, even on an assertion blow-up.
    begin
        delete from tickets where ticket_number like 'TGTEST-%';
        delete from purchase_intents where xendit_external_id like 'tgtest_%';
    exception when others then null;
    end;
    raise;
end $$;

-- RESULTS. This is deliberately the LAST statement in the file: the Supabase SQL
-- editor shows the final result set, so pasting the whole file lands you here.
-- The stray-row counts are folded in as two extra rows rather than a separate
-- query, so one table tells you everything.
select ord, step, expected, actual,
       case when pass then 'PASS' else '*** FAIL ***' end as result
from public._tg_test_results

union all
select 8, 'cleanup: no stray test tickets', '0',
       (select count(*)::text from tickets where ticket_number like 'TGTEST-%'),
       case when (select count(*) from tickets where ticket_number like 'TGTEST-%') = 0
            then 'PASS' else '*** FAIL ***' end

union all
select 9, 'cleanup: no stray test orders', '0',
       (select count(*)::text from purchase_intents where xendit_external_id like 'tgtest_%'),
       case when (select count(*) from purchase_intents where xendit_external_id like 'tgtest_%') = 0
            then 'PASS' else '*** FAIL ***' end

order by ord;

-- Tidy up the results table when you are done reading it:
--   drop table public._tg_test_results;
