// @ts-nocheck
// Supabase Edge Function: send-event-reminder
// Called by pg_cron every hour (jobs event-reminder-24h and event-reminder-1h).
// Body: { window_hours: 24 | 1 }
// Finds all active events starting in (window_hours - 0.25)h to (window_hours + 0.25)h,
// then reminds every active ticket holder by push and email.
//
// ============================================================================
// REWRITTEN 2026-12-10. FOUR THINGS WERE WRONG AND ONLY ONE WAS THE REPORTED ONE.
// ============================================================================
//
// 1. IT SENT ONE EMAIL PER TICKET, NOT PER BUYER. The loop walked `tickets`
//    and mailed each row, so somebody holding 21 tickets for one show got
//    TWENTY-ONE copies of the same reminder. Measured on prod before the
//    rewrite: 466 of 2,023 recipient/event pairs were duplicated, 843 surplus
//    emails, worst case 21. Now grouped by ORDER, which took 2,866 sends down
//    to 2,167.
//
//    PER ORDER, NOT PER PERSON -- Rich's call, and it is the right one: two
//    separate orders hold different tickets, and each email links to its own
//    order's page. Collapsing them to one would send a buyer to a page that
//    cannot show the other order's tickets.
//
// 2. PUSH DUPLICATED THE SAME WAY, and a push has no per-order content at all
//    ("your event is in 24 hours"). So push is deduped PER USER PER EVENT --
//    one notification however many tickets or orders they hold.
//
//    NOT FIXED HERE, ON PURPOSE: a SECOND push system, the SQL function
//    send_event_reminders_24h(), also runs hourly on cron job 1 and sends its
//    own push for the same events. App users can therefore still be pushed
//    twice from two places. Left alone so that if push volume changes after
//    this deploy, it is attributable to one change.
//
// 3. THE EMAIL HAD NO LINK IN IT. Not a wrong link -- none. It was plain text
//    saying "see you there", with nothing to tap. It now carries a button to
//    /t/<access_token>, the hosted order page that already existed and already
//    renders every ticket in the order with its QR.
//
// 4. IT WAS BRANDED AS HANGHUT. A HANGHUT wordmark block sat at the top of an
//    email about somebody else's show, and the organizer appeared only inside
//    "Via HangHut" in the sender. Now the organizer's own logo and name lead,
//    and HangHut is one honest line in the footer.
//
// AND THE REASON THIS GOT LOOKED AT: the link goes to the ORGANIZER'S OWN
// DOMAIN where they have one. See partnerOrigin() below.
//
// A deploy note that is not optional: the import below is PINNED. It used to
// read `@supabase/supabase-js@2`, which floats to a version whose postgrest
// submodule 404s on esm.sh -- so this function COULD NOT BE DEPLOYED AT ALL.
// Keep the pin.
// ============================================================================

import { serve } from 'https://deno.land/std@0.177.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.112.0'

const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY')
const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!

// Two names for the platform origin are already in use across these functions
// (process-payment-queue reads APP_URL, send-event-invite reads SITE_URL), so
// accept either rather than introduce a third secret nobody has set.
const ROOT_DOMAIN = Deno.env.get('ROOT_DOMAIN') || 'hanghut.com'
const PLATFORM_ORIGIN = (
    Deno.env.get('APP_URL') || Deno.env.get('SITE_URL') || `https://${ROOT_DOMAIN}`
).replace(/\/+$/, '')

const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

function sanitizeSenderName(name: string): string {
    return name.toLowerCase().replace(/[^a-z0-9]/g, '')
}

/**
 * The origin a partner's own audience should see, most-owned first:
 *   1. verified custom domain  -> https://tickets.conyomanila.com
 *   2. their HangHut subdomain -> https://comedymanila.hanghut.com
 *   3. the platform            -> https://hanghut.com
 *
 * A DELIBERATE DUPLICATE of partnerOrigin() in src/lib/events/urls.ts. That file
 * imports Next-only modules and reads process.env, so it cannot be imported
 * here; this is the smallest faithful copy. IF THE FALLBACK CHAIN CHANGES THERE,
 * CHANGE IT HERE TOO.
 *
 * custom_domain_verified is REQUIRED, not optional. An unverified domain has no
 * DNS pointing at us yet, so linking to it produces a dead link -- worse than
 * the hanghut.com link it replaces. It is the same check the middleware makes
 * when deciding whether to serve that host at all, so the two cannot disagree.
 *
 * /t IS SAFE TO PUT ON A PARTNER HOST: it is in APP_ROUTE_PREFIXES in
 * src/lib/routing/app-routes.ts, so the middleware serves the app route instead
 * of rewriting it to the storefront. It 404'd there before 2026-11-16, which is
 * exactly why nothing dared point at a partner domain until now.
 */
function partnerOrigin(p: any): string {
    if (!p) return PLATFORM_ORIGIN
    if (p.custom_domain && p.custom_domain_verified) return `https://${p.custom_domain}`
    if (p.slug) return `https://${p.slug}.${ROOT_DOMAIN}`
    return PLATFORM_ORIGIN
}

/** Buyer-supplied text goes into an HTML email, so escape it. */
function esc(s: string): string {
    return String(s ?? '')
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

serve(async (req) => {
    if (req.method === 'OPTIONS') {
        return new Response('ok', { headers: corsHeaders })
    }

    try {
        const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)

        const { window_hours } = await req.json()
        if (window_hours !== 24 && window_hours !== 1) {
            throw new Error('window_hours must be 24 or 1')
        }

        // Find events starting in window_hours ± 15 minutes
        const now = new Date()
        const windowMs = window_hours * 60 * 60 * 1000
        const toleranceMs = 15 * 60 * 1000
        const rangeStart = new Date(now.getTime() + windowMs - toleranceMs).toISOString()
        const rangeEnd = new Date(now.getTime() + windowMs + toleranceMs).toISOString()

        // The partner fields are what decide the link's domain and the branding.
        // slug / custom_domain / custom_domain_verified are exactly the three
        // partnerOrigin() needs; profile_photo_url is the logo.
        const { data: events, error: eventsError } = await supabase
            .from('events')
            .select(`
                id,
                title,
                start_datetime,
                venue_name,
                partners!events_organizer_id_fkey (
                    business_name,
                    slug,
                    custom_domain,
                    custom_domain_verified,
                    profile_photo_url
                )
            `)
            .eq('status', 'active')
            .gte('start_datetime', rangeStart)
            .lte('start_datetime', rangeEnd)

        if (eventsError) throw eventsError
        if (!events || events.length === 0) {
            return new Response(JSON.stringify({ success: true, processed: 0 }), {
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            })
        }

        const label = window_hours === 24 ? '24 hours' : '1 hour'
        let totalSent = 0
        let totalFailed = 0
        let totalPushed = 0

        for (const event of events) {
            const partner = (event.partners as any) || null
            const organizerName = partner?.business_name || 'HangHut'
            const origin = partnerOrigin(partner)
            const logoUrl = partner?.profile_photo_url || null

            const eventDate = new Date(event.start_datetime).toLocaleString('en-PH', {
                weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
                hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Manila',
            })

            // purchase_intents carries access_token, which is the key to the
            // hosted order page. It is NOT NULL and 0 rows on prod are null, and
            // every one of the 2,866 live tickets has a purchase_intent_id, so
            // there is no ticket this cannot build a link for.
            const { data: tickets, error: ticketsError } = await supabase
                .from('tickets')
                .select(`
                    user_id,
                    guest_email,
                    guest_name,
                    purchase_intent_id,
                    purchase_intents ( access_token )
                `)
                .eq('event_id', event.id)
                .in('status', ['valid', 'approved'])

            if (ticketsError || !tickets) {
                console.error('reminder: could not load tickets for event', event.id, ticketsError)
                continue
            }

            // Resolve logged-in users' addresses in ONE query. This used to be a
            // SELECT per ticket inside the loop.
            const userIds = [...new Set(
                tickets.filter(t => !t.guest_email && t.user_id).map(t => t.user_id)
            )]
            const userById = new Map<string, any>()
            if (userIds.length > 0) {
                const { data: users } = await supabase
                    .from('users')
                    .select('id, email, display_name')
                    .in('id', userIds)
                for (const u of users ?? []) userById.set(u.id, u)
            }

            // ── Group: one email per ORDER, one push per PERSON ──────────────
            const orders = new Map<string, {
                email: string; name: string; token: string | null; tickets: number
            }>()
            const pushUserIds = new Set<string>()

            for (const t of tickets) {
                if (t.user_id) pushUserIds.add(t.user_id)

                const u = t.user_id ? userById.get(t.user_id) : null
                const email = t.guest_email || u?.email || null
                if (!email) continue

                const name = t.guest_name || u?.display_name || 'there'
                const token = (t.purchase_intents as any)?.access_token ?? null

                // Keyed by order AND address: a buyer who put a friend's email
                // on one ticket of the same order is a different recipient.
                const key = `${t.purchase_intent_id ?? 'none'}|${email.toLowerCase()}`
                const existing = orders.get(key)
                if (existing) existing.tickets += 1
                else orders.set(key, { email, name, token, tickets: 1 })
            }

            // ── Push: once per app user, whatever they hold ──────────────────
            for (const userId of pushUserIds) {
                try {
                    await fetch(`${SUPABASE_URL}/functions/v1/send-push`, {
                        method: 'POST',
                        headers: {
                            Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
                            'Content-Type': 'application/json',
                        },
                        body: JSON.stringify({
                            user_id: userId,
                            title: `⏰ ${event.title} is in ${label}!`,
                            body: `${event.venue_name ? `At ${event.venue_name}. ` : ''}See you there!`,
                            data: {
                                type: 'event_reminder',
                                event_id: event.id,
                                event_title: event.title,
                                window_hours,
                            },
                        }),
                    })
                    totalPushed++
                } catch (pushErr) {
                    console.error('reminder push failed for user', userId, pushErr)
                }
            }

            // ── Email: once per order ───────────────────────────────────────
            for (const r of orders.values()) {
                try {
                    const sanitized = sanitizeSenderName(organizerName) || 'hanghut'
                    // The sender stays on hanghut.com: a per-partner sending
                    // domain needs its own Resend domain and verification, which
                    // is a separate piece of work. Only the LINKS move here.
                    const from = `${organizerName} via HangHut <${sanitized}@hanghut.com>`

                    // No token should be impossible (NOT NULL, 0 nulls on prod),
                    // but an email with a dead button is worse than one without,
                    // so fall back to text rather than linking to /t/null.
                    const ticketUrl = r.token ? `${origin}/t/${r.token}` : null

                    const ticketWord = r.tickets === 1 ? 'ticket' : `${r.tickets} tickets`
                    const subject = `⏰ Reminder: ${event.title} is in ${label}`

                    const header = logoUrl
                        ? `<img src="${esc(logoUrl)}" alt="${esc(organizerName)}" height="40" style="display:block;margin:0 auto;max-height:40px;border:0;" />`
                        : `<span style="font-size:18px;font-weight:800;color:#111827;letter-spacing:-0.3px;">${esc(organizerName)}</span>`

                    const button = ticketUrl
                        ? `<div style="margin:0 0 24px;text-align:center;">
        <a href="${esc(ticketUrl)}" style="display:inline-block;background:#111827;color:#ffffff;text-decoration:none;font-size:15px;font-weight:600;padding:14px 28px;border-radius:8px;">View your ${ticketWord}</a>
      </div>
      <p style="margin:0 0 24px;font-size:13px;color:#6b7280;text-align:center;line-height:1.5">
        Have it open at the door. No need to print anything.
      </p>`
                        : `<p style="margin:0 0 24px;font-size:14px;color:#374151;">Your ${ticketWord} ${r.tickets === 1 ? 'is' : 'are'} confirmed. Check your original confirmation email for your QR code.</p>`

                    const html = `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
<body style="margin:0;padding:0;background:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
  <div style="max-width:480px;margin:40px auto;background:white;border-radius:12px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,0.1);">
    <div style="background:#ffffff;border-bottom:1px solid #f3f4f6;padding:24px;text-align:center;">
      ${header}
    </div>
    <div style="padding:32px 24px;">
      <p style="margin:0 0 8px;font-size:13px;color:#6b7280;text-transform:uppercase;letter-spacing:0.05em;font-weight:600;">Event Reminder</p>
      <h1 style="margin:0 0 24px;font-size:22px;font-weight:800;color:#111827;line-height:1.3">${esc(event.title)} is in ${label}!</h1>
      <p style="margin:0 0 8px;font-size:15px;color:#374151;">Hi ${esc(r.name)},</p>
      <p style="margin:0 0 24px;font-size:15px;color:#374151;line-height:1.6">
        Just a heads up &mdash; <strong>${esc(event.title)}</strong> starts in <strong>${label}</strong>.
      </p>
      <div style="background:#f9fafb;border-radius:8px;padding:20px;margin-bottom:24px;">
        <table style="width:100%;border-collapse:collapse;">
          <tr>
            <td style="padding:6px 0;font-size:13px;color:#6b7280;font-weight:600;width:80px;">DATE</td>
            <td style="padding:6px 0;font-size:14px;color:#111827;font-weight:500;">${esc(eventDate)}</td>
          </tr>
          ${event.venue_name ? `<tr>
            <td style="padding:6px 0;font-size:13px;color:#6b7280;font-weight:600;">VENUE</td>
            <td style="padding:6px 0;font-size:14px;color:#111827;font-weight:500;">${esc(event.venue_name)}</td>
          </tr>` : ''}
        </table>
      </div>
      ${button}
    </div>
    <div style="padding:20px 24px;border-top:1px solid #f3f4f6;text-align:center;">
      <p style="margin:0 0 6px;font-size:12px;color:#9ca3af;">
        You received this because you have ${r.tickets === 1 ? 'a ticket' : `${r.tickets} tickets`} for ${esc(event.title)}.
      </p>
      <p style="margin:0;font-size:12px;color:#9ca3af;">
        Sent by ${esc(organizerName)} through HangHut.
      </p>
    </div>
  </div>
</body>
</html>`

                    if (RESEND_API_KEY) {
                        const res = await fetch('https://api.resend.com/emails', {
                            method: 'POST',
                            headers: {
                                'Authorization': `Bearer ${RESEND_API_KEY}`,
                                'Content-Type': 'application/json',
                            },
                            body: JSON.stringify({ from, to: [r.email], subject, html }),
                        })
                        if (res.ok) totalSent++
                        else {
                            totalFailed++
                            console.error('reminder email rejected by Resend', res.status, await res.text())
                        }
                    }
                } catch (mailErr) {
                    console.error('Failed to send reminder for order', r.email, mailErr)
                    totalFailed++
                }
            }
        }

        console.log(
            `send-event-reminder [${window_hours}h]: ${events.length} events, ` +
            `${totalSent} emails sent, ${totalFailed} failed, ${totalPushed} pushed`
        )
        return new Response(
            JSON.stringify({
                success: true,
                events: events.length,
                sent: totalSent,
                failed: totalFailed,
                pushed: totalPushed,
            }),
            { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
    } catch (err: any) {
        console.error('send-event-reminder error:', err)
        return new Response(JSON.stringify({ error: err.message }), {
            status: 400,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        })
    }
})
