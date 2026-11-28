import { createAdminClient } from '@/lib/supabase/admin'

/**
 * Enqueue a webhook event for every endpoint of a partner that subscribes to it.
 *
 * ── THIS NO LONGER SENDS ANYTHING ───────────────────────────────────────────
 *
 * It used to POST to each partner inline, await the response, and swallow any
 * failure: the catch block logged `success: false` and returned normally. Two
 * things were wrong with that, and the second is the dangerous one.
 *
 * 1. IT BLOCKED US. The fetch ran inside the request that triggered it, with a
 *    10s timeout, serially per endpoint. A partner with a slow server added up
 *    to 10 seconds to OUR API response, for every endpoint they had registered.
 *
 * 2. IT LOST EVENTS, SILENTLY, WHILE LOOKING HEALTHY. ticket.purchased already
 *    rides the pgmq payment queue, which retries — but the chain is
 *
 *        pgmq → /api/v1/internal/dispatch-webhook → here → partner
 *
 *    and because this function caught the partner's failure, the internal
 *    endpoint answered 200 and pgmq deleted the message as a success. The retry
 *    machinery was real and never once fired for the case it exists for. A
 *    partner whose server blipped for three seconds lost that sale
 *    notification permanently, with nothing anywhere saying so.
 *
 * So: insert a row, return. `process-webhook-queue` does the sending, with
 * backoff (30s, 2m, 10m, 1h, 6h, then give up) — the same shape as
 * process-email-queue and process-push-queue.
 *
 * Still deliberately never throws. A webhook is a courtesy to a third party;
 * failing to enqueue one must not fail the refund, check-in or event edit that
 * caused it. The difference is that now a failure to ENQUEUE is the only way to
 * lose an event, and that is our own database being down.
 */
export async function dispatchWebhook(
    partnerId: string,
    eventType: string,
    payload: Record<string, any>
) {
    try {
        const supabase = createAdminClient()

        // `contains` on the text[] column so the filter runs in Postgres rather
        // than pulling every endpoint back to filter in JS.
        const { data: endpoints, error } = await supabase
            .from('webhook_endpoints')
            .select('id')
            .eq('partner_id', partnerId)
            .eq('is_active', true)
            .contains('events', [eventType])

        if (error) {
            console.error('dispatchWebhook: endpoint lookup failed', error)
            return
        }
        if (!endpoints || endpoints.length === 0) return

        // created_at is left to the column default on purpose: it is the
        // timestamp inside the signed body, and it must NOT move between
        // retries or the receiver sees a new event rather than a redelivery.
        const { error: insertError } = await supabase
            .from('webhook_deliveries')
            .insert(endpoints.map((ep) => ({
                webhook_endpoint_id: ep.id,
                event_type: eventType,
                payload,
                status: 'pending',
            })))

        if (insertError) {
            console.error('dispatchWebhook: enqueue failed', eventType, insertError)
        }
    } catch (err) {
        console.error('dispatchWebhook: unexpected error', eventType, err)
    }
}
