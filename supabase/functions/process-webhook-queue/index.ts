import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.112.0"

/**
 * ============================================================================
 * PARTNER WEBHOOK QUEUE CONSUMER
 * ============================================================================
 * Drains `webhook_deliveries` (status='pending', next_attempt_at <= now) and
 * POSTs each one to the partner's registered URL.
 *
 * WHY THIS EXISTS. dispatchWebhook() used to POST inline and swallow the
 * result: on failure it logged success=false and returned normally. Because
 * ticket.purchased reaches it through
 *
 *     pgmq → /api/v1/internal/dispatch-webhook → dispatchWebhook() → partner
 *
 * the swallowed failure meant the internal endpoint answered 200 and pgmq
 * deleted the message as a success. The retry machinery existed and never once
 * fired for a partner-side failure. A three-second blip on their server lost
 * the sale notification permanently, and nothing on our side said so.
 *
 * Now dispatchWebhook() only INSERTs, and delivery happens here with backoff.
 *
 * ORDERING IS NOT GUARANTEED, deliberately. Rows go out oldest-due-first, but a
 * retried event will arrive after later ones. Receivers must key off the event
 * `id` and `created_at`, which is why both are stable across retries.
 *
 * Triggered by pg_cron every 20s. verify_jwt = true (cron passes service role).
 * ============================================================================
 */

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")

const BATCH_SIZE = 50          // deliveries claimed per tick
const REQUEST_TIMEOUT_MS = 10_000
const MAX_ATTEMPTS = 6         // 30s, 2m, 10m, 1h, 6h, then give up (~8h)

interface Delivery {
    id: string
    url: string
    secret: string
    event_type: string
    payload: Record<string, unknown>
    attempts: number
    created_at: string
}

/**
 * HMAC-SHA256 over the EXACT bytes we send, via WebCrypto (Deno has no node
 * `crypto.createHmac`). Signing the same string we pass as the body is the
 * whole contract: sign anything else and the receiver's check fails for
 * reasons they cannot debug.
 */
async function sign(secret: string, body: string): Promise<string> {
    const key = await crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
    )
    const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body))
    return Array.from(new Uint8Array(mac))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("")
}

serve(async () => {
    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
        return new Response(JSON.stringify({ error: "Missing service configuration" }), {
            status: 500, headers: { "Content-Type": "application/json" },
        })
    }

    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)

    // Claim. The RPC bumps `attempts` inside the same statement under
    // FOR UPDATE SKIP LOCKED, so overlapping ticks never double-deliver and a
    // run that dies mid-POST has still consumed an attempt — the failure mode
    // that once produced a 199,000-retry message on the payment queue.
    const { data: claimed, error: claimError } = await supabase
        .rpc("claim_webhook_deliveries", { p_limit: BATCH_SIZE })

    if (claimError) {
        console.error("claim_webhook_deliveries failed:", claimError)
        return new Response(JSON.stringify({ error: claimError.message }), {
            status: 500, headers: { "Content-Type": "application/json" },
        })
    }

    const deliveries = (claimed ?? []) as Delivery[]
    if (deliveries.length === 0) {
        return new Response(JSON.stringify({ processed: 0 }), {
            headers: { "Content-Type": "application/json" },
        })
    }

    let delivered = 0
    let failed = 0

    // In parallel: these are independent third-party endpoints and one slow
    // partner must not delay another's. Capped by BATCH_SIZE.
    await Promise.all(deliveries.map(async (d) => {
        // The id and created_at come from the stored row, so a retry is
        // byte-identical to the first attempt and the receiver can dedupe on
        // `id` instead of processing the same sale twice.
        const body = JSON.stringify({
            id: d.id,
            type: d.event_type,
            created_at: d.created_at,
            data: d.payload,
        })

        let status = 0
        let responseBody = ""
        let ok = false

        try {
            const signature = await sign(d.secret, body)
            const res = await fetch(d.url, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "X-HangHut-Signature": signature,
                    "X-HangHut-Event": d.event_type,
                    "X-HangHut-Delivery": d.id,
                    // Lets a receiver tell a redelivery from a first attempt
                    // without keeping their own counter.
                    "X-HangHut-Attempt": String(d.attempts),
                },
                body,
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            })
            status = res.status
            ok = res.ok
            responseBody = await res.text().catch(() => "")
        } catch (err) {
            // Timeout, DNS failure, refused connection, bad TLS.
            status = 0
            responseBody = err instanceof Error ? err.message : "Connection failed"
            ok = false
        }

        const { error: recordError } = await supabase.rpc("record_webhook_attempt", {
            p_delivery_id: d.id,
            p_status_code: status,
            p_body: responseBody,
            p_success: ok,
            p_max_attempts: MAX_ATTEMPTS,
        })
        if (recordError) {
            // The attempt already happened; losing the bookkeeping means it is
            // retried later, which is the safe direction to fail in.
            console.error("record_webhook_attempt failed for", d.id, recordError)
        }

        if (ok) delivered++
        else failed++
    }))

    console.log(`📡 Webhooks: ${delivered} delivered, ${failed} failed (will retry)`)

    return new Response(JSON.stringify({ processed: deliveries.length, delivered, failed }), {
        headers: { "Content-Type": "application/json" },
    })
})
