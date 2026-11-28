-- ============================================================================
-- WEBHOOK RETRY QUEUE — turn webhook_deliveries from a LOG into a QUEUE.
--
-- WHY. Today dispatchWebhook() POSTs to the partner inline and swallows the
-- result: on failure it writes a row with success=false and RETURNS NORMALLY.
-- That matters more than it sounds, because ticket.purchased already rides the
-- pgmq payment queue -- which retries. But the queue is retrying the wrong
-- thing. The chain is
--
--   pgmq → /api/v1/internal/dispatch-webhook → dispatchWebhook() → partner
--
-- and step 3 catches the partner's failure, so step 2 answers 200 and pgmq
-- deletes the message as a success. The retry machinery is real and never fires
-- for the case it exists for. A partner whose server blips for three seconds
-- loses the sale notification permanently, and every log on our side says the
-- system is healthy.
--
-- The other three events (ticket.refunded, ticket.checked_in, event.updated)
-- are worse: dispatched inline from the API route, so a slow partner endpoint
-- also adds up to 10s to OUR response, per endpoint, serially.
--
-- WHAT THIS DOES. Adds the four columns that make the existing table a work
-- queue. dispatchWebhook() then only INSERTs (fast, never blocks, never loses),
-- and a cron'd edge function does the sending with backoff -- the same shape as
-- process-email-queue / process-payment-queue / process-push-queue.
--
-- SAFE: webhook_deliveries has ZERO rows and zero partners are subscribed
-- (webhook_endpoints is also empty), so there is nothing to backfill and
-- nothing in flight to disturb.
-- ============================================================================

BEGIN;

ALTER TABLE public.webhook_deliveries
    -- pending → delivered | failed. 'failed' is terminal: attempts exhausted.
    ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'pending',
    ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0,
    -- Due time. Defaults to now() so a fresh row is picked up on the next tick.
    ADD COLUMN IF NOT EXISTS next_attempt_at timestamptz NOT NULL DEFAULT now(),
    -- When the row was ENQUEUED, as opposed to delivered_at, which until now
    -- defaulted to now() and meant "when we logged it". It is the timestamp in
    -- the signed body, so it must NOT move between retries or the receiver sees
    -- a different event each time instead of a redelivery.
    ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();

ALTER TABLE public.webhook_deliveries
    DROP CONSTRAINT IF EXISTS webhook_deliveries_status_check;
ALTER TABLE public.webhook_deliveries
    ADD CONSTRAINT webhook_deliveries_status_check
    CHECK (status IN ('pending', 'delivered', 'failed'));

-- delivered_at now means what it says: set on success, NULL while pending.
ALTER TABLE public.webhook_deliveries ALTER COLUMN delivered_at DROP DEFAULT;

-- The only hot query: "what is due?". Partial, so the index stays tiny however
-- much delivered history accumulates beside it.
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_due
    ON public.webhook_deliveries (next_attempt_at)
    WHERE status = 'pending';

-- Claim due work atomically.
--
-- FOR UPDATE SKIP LOCKED is what makes overlapping cron ticks safe: a row being
-- worked by one run is invisible to the next, so nobody double-delivers. The
-- attempts bump happens HERE, inside the claim, so a run that crashes mid-POST
-- still consumed an attempt and cannot spin forever -- the failure mode that
-- produced a 199,000-retry message on the payment queue.
CREATE OR REPLACE FUNCTION public.claim_webhook_deliveries(p_limit integer DEFAULT 50)
RETURNS TABLE (
    id uuid, url text, secret text, event_type text,
    payload jsonb, attempts integer, created_at timestamptz
)
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
    WITH due AS (
        SELECT d.id
        FROM public.webhook_deliveries d
        JOIN public.webhook_endpoints e ON e.id = d.webhook_endpoint_id
        WHERE d.status = 'pending'
          AND d.next_attempt_at <= now()
          AND e.is_active
        ORDER BY d.next_attempt_at
        LIMIT p_limit
        FOR UPDATE OF d SKIP LOCKED
    ),
    bumped AS (
        UPDATE public.webhook_deliveries d
           SET attempts = d.attempts + 1
          FROM due
         WHERE d.id = due.id
        RETURNING d.id, d.webhook_endpoint_id, d.event_type, d.payload,
                  d.attempts, d.created_at
    )
    SELECT b.id, e.url, e.secret, b.event_type, b.payload, b.attempts, b.created_at
    FROM bumped b
    JOIN public.webhook_endpoints e ON e.id = b.webhook_endpoint_id;
$function$;

-- Record the outcome of one attempt.
--
-- BACKOFF: 30s, 2m, 10m, 1h, 6h, then give up. Six attempts spanning ~8 hours,
-- which covers a deploy, a restart or a short outage on the partner's side
-- without hammering a server that is genuinely down.
CREATE OR REPLACE FUNCTION public.record_webhook_attempt(
    p_delivery_id uuid,
    p_status_code integer,
    p_body text,
    p_success boolean,
    p_max_attempts integer DEFAULT 6
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
    v_attempts integer;
BEGIN
    SELECT attempts INTO v_attempts
      FROM public.webhook_deliveries WHERE id = p_delivery_id;

    IF p_success THEN
        UPDATE public.webhook_deliveries
           SET status = 'delivered', success = true, delivered_at = now(),
               response_status = p_status_code,
               response_body = left(coalesce(p_body, ''), 2000)
         WHERE id = p_delivery_id;
        RETURN;
    END IF;

    UPDATE public.webhook_deliveries
       SET success = false,
           response_status = p_status_code,
           response_body = left(coalesce(p_body, ''), 2000),
           status = CASE WHEN v_attempts >= p_max_attempts THEN 'failed' ELSE 'pending' END,
           next_attempt_at = now() + CASE v_attempts
               WHEN 1 THEN interval '30 seconds'
               WHEN 2 THEN interval '2 minutes'
               WHEN 3 THEN interval '10 minutes'
               WHEN 4 THEN interval '1 hour'
               ELSE        interval '6 hours'
           END
     WHERE id = p_delivery_id;
END;
$function$;

-- Service role only. These read endpoint SECRETS and must never be callable by
-- anon or authenticated -- the same reasoning that locked check_presale_access.
REVOKE ALL ON FUNCTION public.claim_webhook_deliveries(integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.record_webhook_attempt(uuid, integer, text, boolean, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_webhook_deliveries(integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.record_webhook_attempt(uuid, integer, text, boolean, integer) TO service_role;

COMMIT;

-- ============================================================================
-- STEP 2 — RUN THIS ONLY AFTER `process-webhook-queue` IS DEPLOYED.
--
-- Scheduling a cron against a function that does not exist yet just logs
-- failures every 20 seconds. Same shape as process-email-queue (jobid 17) and
-- process-push-queue (jobid 8).
--
-- 20s rather than 10s: webhooks are a courtesy to a third party, not the money
-- path, and a partner gets a sale notification within 20 seconds either way.
-- ============================================================================
--
-- SELECT cron.schedule(
--   'process-webhook-queue',
--   '20 seconds',
--   $$
--   SELECT net.http_post(
--     url     := (SELECT get_secret('supabase_url')) || '/functions/v1/process-webhook-queue',
--     headers := jsonb_build_object(
--                  'Content-Type',  'application/json',
--                  'Authorization', 'Bearer ' || (SELECT get_secret('service_role_key'))
--                ),
--     body    := '{}'::jsonb
--   );
--   $$
-- );
--
-- ROLLBACK (no deploy needed, takes effect immediately):
--   SELECT cron.unschedule('process-webhook-queue');
-- Deliveries then pile up as 'pending' and resume when it is rescheduled --
-- nothing is lost, which is the whole point of making this a queue.
