import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
// Pinned, not floating `@2`: on 2026-09-02 the float resolved to 2.113.0, whose
// postgrest-js submodule 404s on esm.sh, and EVERY edge function using `@2`
// became undeployable with no change on our side. A pin makes deploys
// reproducible instead of dependent on a CDN's latest build.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.112.0'

const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

// --- PLATFORM PRICING (mirror of src/lib/payment/platform-fees.ts) ---
// Deno can't import from src/, so keep these in sync by hand.
const DEFAULT_PLATFORM_PCT = 2   // new standard commission (%)
const DEFAULT_FIXED_FEE = 15     // per-ticket fixed booking fee (₱)

// --- TERMS ACCEPTANCE ---
// Mirror of PLATFORM_TERMS_VERSION in src/lib/legal/terms-version.ts, used only
// when a client does not report which version it showed. Deno can't import from
// src/, so keep the two in sync by hand.
const PLATFORM_TERMS_VERSION = '2026-05-08'

// Web has gated on both acceptances since launch; the app shipped its gate on
// 2026-09-25 and had NONE before that. Turning this on refuses any paid intent
// that arrives without a complete acceptance — correct once both platforms are
// live, and a total outage for app buyers on the old build before then. Flip it
// when the app team confirms their patch has rolled out (#335).
const REQUIRE_TERMS_ACCEPTANCE = false

// Same posture for the per-document consents (waiver, privacy, …). The WEB
// checkout blocks on them already. The app does not render them at all yet, so
// enforcing here would refuse every app purchase of an event that has required
// documents -- the organizer would see the feature working on web and silently
// losing app buyers. Record now, enforce once the app ships its gate.
const REQUIRE_TERMS_DOCUMENTS = false

// Mirror of the shape check in src/lib/email/validate.ts. Deno can't import
// from src/, so keep the two in sync by hand. The client offers domain
// suggestions; the server only refuses addresses that cannot receive mail at
// all — a ticket with nowhere to go is worse than a rejected checkout.
const EMAIL_SHAPE = /^[^\s@,;<>()[\]\\]+@[^\s@,;<>()[\]\\]+\.[A-Za-z]{2,}$/
function normalizeEmailAddress(raw: unknown): string {
    if (typeof raw !== 'string') return ''
    let v = raw.trim()
    const angled = v.match(/<([^<>]+)>\s*$/)
    if (angled) v = angled[1].trim()
    v = v.replace(/^[<"'\s]+|[>"'\s.,;]+$/g, '')
    const at = v.lastIndexOf('@')
    if (at === -1) return v
    return v.slice(0, at) + '@' + v.slice(at + 1).toLowerCase()
}

// Xendit rejects a mobile_number that is not bare E.164 with a hard 400
// API_VALIDATION_ERROR, which fails the whole checkout before the buyer ever
// reaches a payment page. Buyers type "+63 967 246 7837", "0930 2262 977 ",
// "(0917) 555-1234" — all legitimate, all rejected. Normalise here; on anything
// unparseable fall back to the placeholder rather than losing the sale, since
// Xendit only uses this for the receipt.
const PLACEHOLDER_PHONE = '+639000000000'
function toE164PH(raw: unknown): string {
    if (typeof raw !== 'string') return PLACEHOLDER_PHONE
    const trimmed = raw.trim()
    // Remember the buyer's intent before stripping: a leading + means they already
    // wrote a country code, so the PH local-prefix rules below must not apply.
    const hadPlus = trimmed.startsWith('+')
    let digits = trimmed.replace(/\D/g, '')
    if (!digits) return PLACEHOLDER_PHONE
    if (!hadPlus) {
        // PH local forms: 09XXXXXXXXX (11 digits) and 9XXXXXXXXX (10).
        if (digits.length === 11 && digits.startsWith('09')) digits = '63' + digits.slice(1)
        else if (digits.length === 10 && digits.startsWith('9')) digits = '63' + digits
    }
    // E.164 caps at 15 digits; anything very short is a typo, not a number.
    if (digits.length < 8 || digits.length > 15) return PLACEHOLDER_PHONE
    return '+' + digits
}

/**
 * Hand a reserved ticket row back to the pool, COMPLETELY.
 *
 * Both failure paths used to do `.update({ status: 'available' })` and nothing
 * else, which left the dead purchase_intent_id and the failed buyer's name and
 * email sitting on a row that was now for sale again. The next buyer to claim it
 * inherited those details, and because get_user_tickets matches a guest ticket on
 * guest_email, the PREVIOUS almost-buyer saw a stranger's seat and live QR code
 * in My Tickets.
 *
 * Incident 2026-11-21: 6 tickets on TRESPASSING, 3 wrong recipients, including
 * two SVIP seats from a paid 5,030 order. 16 further poisoned rows were still
 * unsold in the pool when it was found.
 *
 * Nulling purchase_intent_id is the load-bearing part -- populate_ticket_guest_info
 * clears the guest fields exactly when it goes NULL. The explicit nulls below are
 * belt and braces so this is correct even read on its own.
 */
async function releaseReservedTickets(admin: any, intentId: string) {
    const { error } = await admin
        .from('tickets')
        .update({
            status: 'available',
            purchase_intent_id: null,
            guest_email: null,
            guest_name: null,
            held_until: null,
        })
        .eq('purchase_intent_id', intentId)
        .eq('status', 'reserved')
    if (error) {
        // Loud, because a half-released row is the bug this function exists to
        // stop. The caller still returns its own refusal to the buyer.
        console.error('releaseReservedTickets FAILED for intent', intentId, error)
    }
}

serve(async (req) => {
    // Handle CORS preflight
    if (req.method === 'OPTIONS') {
        return new Response('ok', { headers: corsHeaders })
    }

    try {
        // Initialize Supabase client
        const supabaseClient = createClient(
            Deno.env.get('SUPABASE_URL') ?? '',
            Deno.env.get('SUPABASE_ANON_KEY') ?? '',
            {
                global: {
                    headers: { Authorization: req.headers.get('Authorization')! },
                },
            }
        )

        // Initialize Admin client for privileged operations (RLS bypass)
        const supabaseAdmin = createClient(
            Deno.env.get('SUPABASE_URL') ?? '',
            Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
        )

        // Parse request body
        const { event_id, quantity, tier_id, seat_ids, seat_session_id, section_id, occurrence_id, promo_code, channel_code, guest_details, success_url, failure_url, subscribed_to_newsletter, registration_id, metadata: clientMetadata, attribution, source, terms, email_confirmed, presale_token } = await req.json()

        // Which client created this order. Whitelisted rather than stored raw so the column
        // can't drift into 'App'/'ios'/'mobile-web' variants; anything unrecognised is stored
        // as NULL ("client did not report it") instead of being coerced to 'web', which would
        // silently mislabel app orders as web ones.
        const ALLOWED_SOURCES = ['web', 'app', 'embed', 'api']
        const orderSource = typeof source === 'string' && ALLOWED_SOURCES.includes(source) ? source : null

        // Get authenticated user (if any)
        const {
            data: { user },
        } = await supabaseClient.auth.getUser()

        // Guest Checkout Validation
        if (!user) {
            // If no user, MUST have guest details
            if (!guest_details?.email || !guest_details?.name) {
                return new Response(
                    JSON.stringify({
                        success: false,
                        error: { code: 'UNAUTHORIZED', message: 'Authentication or Guest Details required' }
                    }),
                    { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
                )
            }
            // Only presence was ever checked here, so anything the client sent
            // became the delivery address for a real ticket — including a stray
            // "name <addr>" wrapper. Normalise, then refuse the unreachable.
            const cleanEmail = normalizeEmailAddress(guest_details.email)
            if (!EMAIL_SHAPE.test(cleanEmail)) {
                return new Response(
                    JSON.stringify({
                        success: false,
                        error: { code: 'INVALID_EMAIL', message: 'That email address doesn\u2019t look valid. Please check it — your ticket is sent there.' }
                    }),
                    { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
                )
            }
            guest_details.email = cleanEmail

            // A LIKELY TYPO, not a malformed address. `gmail.con` passes every
            // structural test above — it is a perfectly valid address that
            // simply does not exist — so the shape check waves it through and
            // the ticket is delivered nowhere. 25 addresses already in our data
            // are this exact mistake.
            //
            // The rules live in SQL (check_email_address) rather than here
            // because the web client, this function and the mobile app must not
            // be able to disagree about what counts as a typo, and a Deno copy
            // would drift from the TypeScript one the browser runs.
            //
            // `email_confirmed` is the buyer saying "no, it's correct" — always
            // honoured, because a wrong auto-correct is worse than the typo.
            // A client that never asked simply does not send it, which is the
            // safe default: we would rather stop a sale than post a ticket to
            // an address nobody reads.
            if (email_confirmed !== true) {
                const { data: emailCheck, error: emailCheckError } = await supabaseAdmin
                    .rpc('check_email_address', { p_email: cleanEmail })
                // Never fail a sale because the checker itself is unavailable.
                if (emailCheckError) {
                    console.error('check_email_address failed (non-fatal):', emailCheckError)
                } else if (emailCheck?.suggestion) {
                    return new Response(
                        JSON.stringify({
                            success: false,
                            error: {
                                code: 'EMAIL_LIKELY_TYPO',
                                message: `Did you mean ${emailCheck.suggestion}? Your ticket is sent to this address.`,
                                suggestion: emailCheck.suggestion,
                            }
                        }),
                        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
                    )
                }
            }
        }

        // Get user profile for customer details (only if authenticated)
        // `users` has display_name and NO phone column at all — the old
        // `.select('full_name, phone')` threw 42703 on EVERY authenticated checkout. The
        // error was swallowed (only `data` was destructured), so userProfile silently came
        // back null and every logged-in buyer was treated as nameless.
        let userProfile: { display_name: string | null } | null = null
        if (user) {
            const { data: profile, error: profileError } = await supabaseClient
                .from('users')
                .select('display_name')
                .eq('id', user.id)
                .single()
            if (profileError) console.error('Failed to load buyer profile:', profileError)
            userProfile = profile
        }

        // Validate basic input
        if (!event_id || !quantity || quantity < 1) {
            return new Response(
                JSON.stringify({
                    success: false,
                    error: { code: 'VALIDATION_ERROR', message: 'Invalid event_id or quantity' }
                }),
                { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
            )
        }

        // --- APPROVAL GATE (server-side enforcement) ---
        const { data: gateEvent, error: gateError } = await supabaseClient
            .from('events')
            .select('require_approval, invite_only, custom_tos, status, sales_end_datetime, one_ticket_per_email, presale_starts_at, public_sale_starts_at')
            .eq('id', event_id)
            .single()

        if (gateError || !gateEvent) {
            return new Response(
                JSON.stringify({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Invalid Event' } }),
                { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
            )
        }

        // --- EVENT-LEVEL SALES WINDOW ---
        // Checked BEFORE the approval gate, and off the row that gate already
        // fetched. Both halves matter:
        //   - Closed is closed regardless of approval. With this below the gate,
        //     an invite-only event whose sales had ended answered
        //     REGISTRATION_REQUIRED — telling someone to go register for
        //     something they can no longer buy. Every Mimic event is
        //     invite_only, so that was the answer their buyers would have got.
        //   - Reusing `gateEvent` keeps this at zero extra round trips. A second
        //     SELECT on the hottest path in the product is not worth a tidier
        //     code block.
        //
        // events.sales_end_datetime was written by the event form and read by
        // NOBODY until now, so online sales never stopped on their own — Mimic
        // watched orders land past their own cutoff and reported it. The
        // tier-level window further down (TIER_SALES_CLOSED) already worked;
        // this is the same rule one level up, covering the tiered, tier-less and
        // seated paths alike.
        //
        // Door sales are deliberately NOT affected: the box office writes
        // through the create_box_office_order RPC and never reaches this
        // function (ALLOWED_SOURCES is web/app/embed/api). Closing ONLINE sales
        // at a deadline while the door keeps selling is the point of the field.
        //
        // `paused` is the manual twin of the same rule and was equally
        // unenforced here. The public event page already 404s a paused event, so
        // that arm closes a stale-checkout-tab hole rather than changing any
        // flow that currently works.
        if (gateEvent.status === 'paused') {
            return new Response(
                JSON.stringify({
                    success: false,
                    error: { code: 'EVENT_SALES_PAUSED', message: 'Online sales for this event are paused.' },
                }),
                { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
            )
        }
        {
            const salesEndMs = gateEvent.sales_end_datetime
                ? new Date(gateEvent.sales_end_datetime).getTime()
                : NaN
            // An unparseable date must never close an otherwise open event — the
            // same call tierSaleState makes. A typo should not stop a sale.
            if (!Number.isNaN(salesEndMs) && salesEndMs < Date.now()) {
                return new Response(
                    JSON.stringify({
                        success: false,
                        error: { code: 'EVENT_SALES_CLOSED', message: 'Online sales for this event have closed.' },
                    }),
                    { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
                )
            }
        }

        // --- NIGHT (multi-night seat maps) ---
        //
        // Added 2026-12-11 for events that sell the same seat once PER NIGHT
        // (first user: Chrome Dinagyang, 23-24 Jan 2027).
        //
        // A night is OPTIONAL in the request. When it is absent NOTHING below
        // runs -- no query, no branch -- and the order takes exactly the path it
        // took before this existed. That is every order on the platform today,
        // TRESPASSING's included.
        //
        // When present it must be one of THIS event's nights, still scheduled,
        // and not over. Checked here, before reserve_tickets, so a bad night
        // never creates an order.
        //
        // A seat bought on a multi-night event WITHOUT a night is refused further
        // down by the database itself (trigger require_night_for_seat, P0010),
        // whichever client sent it. That is what stops the app -- which does not
        // know about nights yet -- from selling a seat that belongs to no night.
        let nightId: string | null = null
        if (occurrence_id !== undefined && occurrence_id !== null && occurrence_id !== '') {
            const looksLikeUuid = typeof occurrence_id === 'string'
                && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(occurrence_id)
            const { data: night, error: nightError } = looksLikeUuid
                ? await supabaseAdmin
                    .from('event_occurrences')
                    .select('id, event_id, status, starts_at, ends_at')
                    .eq('id', occurrence_id)
                    .maybeSingle()
                : { data: null, error: null }

            // Fails CLOSED, but only for an order that named a night -- a lookup
            // error here cannot affect any order that did not.
            if (nightError) {
                console.error('Night lookup failed:', nightError)
                return new Response(
                    JSON.stringify({ success: false, error: { code: 'NIGHT_CHECK_UNAVAILABLE', message: 'We could not confirm that night. Please try again.' } }),
                    { status: 503, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
                )
            }

            // "Over" = past ends_at, or 6 hours after it starts when no end is set.
            const nightOverMs = night
                ? (night.ends_at
                    ? new Date(night.ends_at).getTime()
                    : new Date(night.starts_at).getTime() + 6 * 60 * 60 * 1000)
                : NaN
            if (!night
                || night.event_id !== event_id
                || night.status !== 'scheduled'
                || (!Number.isNaN(nightOverMs) && nightOverMs < Date.now())) {
                return new Response(
                    JSON.stringify({ success: false, error: { code: 'NIGHT_NOT_ON_SALE', message: 'That night is not on sale. Please choose another night.' } }),
                    { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
                )
            }
            nightId = night.id
        }

        // --- PRESALE: NOT OPEN YET (opt-in, per event) ---
        //
        // The first half of the presale gate, and the only half that applies to
        // everybody. Before presale_starts_at NOBODY buys -- not the list, not
        // the public, not a logged-in organizer's own test purchase.
        //
        // Sits here, immediately under the sales window, because it IS a sales
        // window: this is the start the platform has never had. "Tickets are not
        // on sale yet" has to outrank every other refusal below, exactly as
        // "sales have closed" does -- being told to go and pre-register for
        // something that is not purchasable by anyone yet is the worse answer.
        //
        // The second half ("you are not on the list") is a question about a
        // PERSON, so it lives with the other person-shaped gates further down,
        // beside the approval check.
        //
        // An unparseable date must never close an otherwise open event, the
        // same call the sales_end block above makes. A typo should not stop a
        // sale -- and here it would stop EVERY sale on the event.
        {
            const presaleStartMs = gateEvent.presale_starts_at
                ? new Date(gateEvent.presale_starts_at).getTime()
                : NaN
            if (!Number.isNaN(presaleStartMs) && presaleStartMs > Date.now()) {
                return new Response(
                    JSON.stringify({
                        success: false,
                        error: {
                            code: 'EVENT_NOT_YET_ON_SALE',
                            message: 'Tickets for this event are not on sale yet.',
                            opens_at: gateEvent.presale_starts_at,
                        },
                    }),
                    { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
                )
            }
        }

        // --- ONE TICKET PER EMAIL (opt-in, per event) ---
        // Anti Club Running Club asked for this on Sinadya Run: one runner, one
        // email, one set of answers.
        //
        // OFF for every event unless the organizer switched it on, and it has to
        // stay that way -- across all selling events on prod this rule would
        // have refused 1,230 of 3,529 tickets. check_one_ticket_per_email
        // returns {enforced:false} for an event without the flag, so this is a
        // no-op for everyone else.
        //
        // Placed BELOW the sales window and ABOVE the approval gate, for the
        // same reason the window sits where it does: "sales have closed" beats
        // "you already have a ticket", and both beat "go and register" -- being
        // told to register for something you already hold is the worse answer.
        //
        // The rule lives in SQL, like check_email_address, so this function,
        // the web client and the app cannot disagree about who may buy. It runs
        // on the ADMIN client because counting another buyer's tickets needs to
        // be invisible to anon -- "is this person registered?" is an
        // enumeration oracle, so check_one_ticket_per_email is granted to
        // service_role alone.
        if (gateEvent.one_ticket_per_email) {
            const buyerEmail = (guest_details?.email ?? user?.email ?? '').trim()
            const { data: oneCheck, error: oneCheckError } = await supabaseAdmin
                .rpc('check_one_ticket_per_email', {
                    p_event_id: event_id,
                    p_email: buyerEmail || null,
                    p_quantity: quantity,
                })

            // Unlike the typo checker, a failure here is NOT waved through. That
            // one is advisory; this one is the organizer's capacity rule, and
            // silently selling a second ticket to the same runner is the exact
            // outcome they turned it on to prevent.
            if (oneCheckError) {
                console.error('check_one_ticket_per_email failed:', oneCheckError)
                return new Response(
                    JSON.stringify({
                        success: false,
                        error: { code: 'ONE_PER_EMAIL_UNAVAILABLE', message: 'We could not verify this email right now. Please try again in a moment.' }
                    }),
                    { status: 503, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
                )
            }

            if (oneCheck?.blocked) {
                return new Response(
                    JSON.stringify({
                        success: false,
                        error: {
                            code: oneCheck.code ?? 'ONE_TICKET_PER_EMAIL',
                            message: oneCheck.message ?? 'This event allows one ticket per email address.',
                        }
                    }),
                    { status: 409, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
                )
            }
        }

        if (gateEvent.require_approval || gateEvent.invite_only) {
            if (!registration_id) {
                return new Response(
                    JSON.stringify({
                        success: false,
                        error: { code: 'REGISTRATION_REQUIRED', message: 'This event requires approval. Submit a registration request before purchasing.' }
                    }),
                    { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
                )
            }

            const { data: reg, error: regError } = await supabaseClient
                .from('event_registrations')
                .select('id, status, event_id, user_id, guest_email')
                .eq('id', registration_id)
                .single()

            if (regError || !reg || reg.event_id !== event_id) {
                return new Response(
                    JSON.stringify({
                        success: false,
                        error: { code: 'REGISTRATION_INVALID', message: 'Registration not found for this event.' }
                    }),
                    { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
                )
            }

            const ownsRegistration = user
                ? reg.user_id === user.id
                : (!!reg.guest_email && reg.guest_email.toLowerCase() === (guest_details?.email ?? '').toLowerCase())

            if (!ownsRegistration) {
                return new Response(
                    JSON.stringify({
                        success: false,
                        error: { code: 'REGISTRATION_INVALID', message: 'Registration does not match this account.' }
                    }),
                    { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
                )
            }

            if (reg.status !== 'approved') {
                const code = reg.status === 'pending'
                    ? 'REGISTRATION_PENDING'
                    : reg.status === 'rejected'
                        ? 'REGISTRATION_REJECTED'
                        : 'REGISTRATION_NOT_APPROVED'
                return new Response(
                    JSON.stringify({
                        success: false,
                        error: { code, message: `Registration is ${reg.status}. Payment is only allowed after the organizer approves.` }
                    }),
                    { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
                )
            }
        }

        // --- PRESALE: ARE YOU ON THE LIST? (opt-in, per event) ---
        //
        // The second half of the presale gate. The first half (above, with the
        // sales window) already refused everyone if the presale has not opened,
        // so by here the presale is open and the only question left is WHO.
        //
        // Placed BELOW the approval gate on purpose. An unreviewed
        // pre-registrant on an approval event is not "missing from the list" --
        // they are on it and waiting -- so they must hear REGISTRATION_PENDING,
        // which is true and actionable, rather than being told to go and
        // pre-register for something they already pre-registered for. The two
        // gates are independent and both must pass: presale clearance can never
        // satisfy an approval requirement, because this block cannot be reached
        // without the block above having already said yes.
        //
        // The rule lives in SQL for the same reason one_ticket_per_email does:
        // this function, the browser and the mobile app must not be able to
        // disagree about who may buy, and a Deno copy would drift from the SQL
        // the rest of the platform reads.
        //
        // ADMIN client, like check_one_ticket_per_email: "is this person on the
        // guest list" is an enumeration oracle, so check_presale_access is
        // granted to service_role alone.
        if (gateEvent.presale_starts_at) {
            const presaleEmail = (guest_details?.email ?? user?.email ?? '').trim()
            // Shape-check before it reaches Postgres. The parameter is uuid, so
            // a junk string raises 22P02 inside the RPC, which the fail-closed
            // branch below would turn into a 503 "try again" -- telling a buyer
            // with a mangled link to retry forever instead of falling back to
            // the email match that would have let them in.
            const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
            const presaleToken = typeof presale_token === 'string' && UUID_RE.test(presale_token.trim())
                ? presale_token.trim()
                : null
            const { data: presale, error: presaleErr } = await supabaseAdmin.rpc('check_presale_access', {
                p_event_id: event_id,
                p_user_id: user?.id ?? null,
                p_email: presaleEmail || null,
                p_access_token: presaleToken,
            })

            // FAIL CLOSED, matching one_ticket_per_email rather than the email
            // typo check. A presale that silently opens to everyone when a
            // lookup hiccups is not a presale, and the organizer promised their
            // list first access. 503 so the client can retry rather than treat
            // it as a refusal.
            if (presaleErr) {
                console.error('check_presale_access failed', presaleErr)
                return new Response(
                    JSON.stringify({
                        success: false,
                        error: { code: 'PRESALE_CHECK_UNAVAILABLE', message: 'Could not confirm early access just now. Please try again.' },
                    }),
                    { status: 503, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
                )
            }

            if (presale?.blocked === true) {
                return new Response(
                    JSON.stringify({
                        success: false,
                        error: {
                            code: presale.code ?? 'PRESALE_REGISTRATION_REQUIRED',
                            message: presale.message ?? 'Tickets are open to people who pre-registered.',
                            opens_at: presale.opens_at ?? null,
                        },
                    }),
                    { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
                )
            }
        }

        // --- PRICING LOGIC ---
        let unitPrice = 0
        let tierName = 'General Admission'
        let organizerId = null

        // A tiered event must be bought THROUGH a tier. Without this, a request
        // that omits tier_id priced from events.ticket_price and skipped every
        // tier guard (lock, sales window, quantity) — the web gate did exactly
        // that when an organizer locked their only tier, issuing tier-less
        // "general admission" tickets for an event that was meant to be closed.
        // If exactly one tier is on sale we take it (single-tier free claims and
        // older clients never sent one); otherwise the buyer has to choose, or
        // there is nothing to choose.
        let effectiveTierId: string | null = tier_id ?? null
        if (!effectiveTierId) {
            const { data: eventTiers } = await supabaseClient
                .from('ticket_tiers')
                .select('id, is_active, sales_start, sales_end')
                .eq('event_id', event_id)
            if (eventTiers && eventTiers.length > 0) {
                const nowMs = Date.now()
                const onSale = eventTiers.filter(t =>
                    t.is_active !== false
                    && !(t.sales_start && new Date(t.sales_start).getTime() > nowMs)
                    && !(t.sales_end && new Date(t.sales_end).getTime() < nowMs))
                if (onSale.length === 0) {
                    return new Response(
                        JSON.stringify({ success: false, error: { code: 'TIER_LOCKED', message: 'Tickets for this event are not on sale right now.' } }),
                        { status: 409, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
                    )
                }
                if (onSale.length > 1) {
                    return new Response(
                        JSON.stringify({ success: false, error: { code: 'TIER_REQUIRED', message: 'Please choose a ticket type.' } }),
                        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
                    )
                }
                effectiveTierId = onSale[0].id
            }
        }

        if (effectiveTierId) {
            const { data: tier, error: tierError } = await supabaseClient
                .from('ticket_tiers')
                .select('price, name, quantity_sold, quantity_total, is_active, sales_start, sales_end, min_per_order, max_per_order, events(organizer_id, max_tickets_per_purchase)')
                .eq('id', effectiveTierId)
                .eq('event_id', event_id)
                .single()

            if (tierError || !tier) {
                return new Response(JSON.stringify({ success: false, error: { message: 'Invalid Ticket Tier' } }), { status: 400, headers: corsHeaders })
            }

            // The organizer's lock. Every buyer surface hides an inactive tier and the
            // tier manager promises "Inactive tiers won't be available for purchase",
            // but this path never checked — so a locked tier stayed purchasable by
            // anyone still holding its id: a stale tab, a bookmarked checkout, the
            // embed widget, a replayed request. /api/v1/checkouts already enforced
            // this, so the two checkout paths disagreed about whether a lock meant
            // anything.
            //
            // `=== false` (not `!tier.is_active`) deliberately: NULL means "never
            // configured", which the buyer-side filters treat as active. Blocking on
            // null would silently close tiers that were only ever meant to be open.
            if (tier.is_active === false) {
                return new Response(
                    JSON.stringify({ success: false, error: { code: 'TIER_LOCKED', message: 'This ticket type is not on sale right now.' } }),
                    { status: 409, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
                )
            }

            // Scheduled window. Columns already exist and the save path accepts them
            // (no UI yet, 0 rows set), so enforcing now costs nothing today and means
            // a future "sales open/close at" picker is a pure frontend change.
            const nowMs = Date.now()
            if (tier.sales_start && new Date(tier.sales_start).getTime() > nowMs) {
                return new Response(
                    JSON.stringify({ success: false, error: { code: 'TIER_NOT_YET_ON_SALE', message: 'Sales for this ticket type have not opened yet.' } }),
                    { status: 409, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
                )
            }
            if (tier.sales_end && new Date(tier.sales_end).getTime() < nowMs) {
                return new Response(
                    JSON.stringify({ success: false, error: { code: 'TIER_SALES_CLOSED', message: 'Sales for this ticket type have closed.' } }),
                    { status: 409, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
                )
            }

            // The organizer's per-order limit. UI-ONLY until now: `max_per_order`
            // and `max_tickets_per_purchase` appeared nowhere in any edge
            // function, so the entire server-side quantity check was
            // `quantity < 1`. The web picker clamps correctly, which is why this
            // looked like it worked -- but the app does not, and it reached this
            // endpoint with quantity 6 against a tier limited to 1 (Anti Club
            // Running Club, SINADYA RUN 2026, a 21KM race entry). That intent
            // expired unpaid; had it been paid, six race entries would have been
            // issued on a one-per-order tier.
            //
            // Enforced here rather than in each client because web, the mobile
            // app and /api/v1/checkouts are three separate callers and only this
            // one is common to all of them. Same reason the tier lock moved here.
            //
            // The LOWER of the two limits wins. The tier must not be able to
            // raise an event-level cap: an organizer who sets "1 per purchase" on
            // the event and never touches the tier would otherwise be overridden
            // by the tier's untouched default of 10, which is exactly what makes
            // the setting look broken on other events.
            const eventMax = Number((tier as any).events?.max_tickets_per_purchase) || null
            const tierMax = Number(tier.max_per_order) || null
            const perOrderMax = [eventMax, tierMax].filter((v): v is number => !!v && v > 0)
            if (perOrderMax.length > 0) {
                const cap = Math.min(...perOrderMax)
                if (quantity > cap) {
                    return new Response(
                        JSON.stringify({
                            success: false,
                            error: {
                                code: 'QUANTITY_LIMIT',
                                message: cap === 1
                                    ? 'Only 1 ticket of this type can be bought per order.'
                                    : `A maximum of ${cap} tickets of this type can be bought per order.`,
                                max_per_order: cap,
                            },
                        }),
                        { status: 409, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
                    )
                }
            }

            // Minimum, for the same reason. A tier sold in pairs is a real
            // configuration (table seatings), and a client that ignores it
            // produces an order the organizer cannot honour.
            const tierMin = Number(tier.min_per_order) || 0
            if (tierMin > 1 && quantity < tierMin) {
                return new Response(
                    JSON.stringify({
                        success: false,
                        error: {
                            code: 'QUANTITY_LIMIT',
                            message: `This ticket type is sold in a minimum of ${tierMin}.`,
                            min_per_order: tierMin,
                        },
                    }),
                    { status: 409, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
                )
            }

            if (tier.quantity_sold + quantity > tier.quantity_total) {
                return new Response(JSON.stringify({ success: false, error: { message: 'Selected ticket tier is sold out' } }), { status: 400, headers: corsHeaders })
            }

            unitPrice = tier.price
            tierName = tier.name
            // @ts-ignore
            organizerId = tier.events?.organizer_id
        } else {
            const { data: event, error: eventError } = await supabaseClient
                .from('events')
                .select('ticket_price, organizer_id, max_tickets_per_purchase')
                .eq('id', event_id)
                .single()

            if (eventError || !event) {
                return new Response(JSON.stringify({ success: false, error: { message: 'Invalid Event' } }), { status: 400, headers: corsHeaders })
            }

            // Same cap on the tier-less path. An event with no tiers was
            // otherwise unbounded entirely.
            const eventCap = Number(event.max_tickets_per_purchase) || null
            if (eventCap && eventCap > 0 && quantity > eventCap) {
                return new Response(
                    JSON.stringify({
                        success: false,
                        error: {
                            code: 'QUANTITY_LIMIT',
                            message: eventCap === 1
                                ? 'Only 1 ticket can be bought per order for this event.'
                                : `A maximum of ${eventCap} tickets can be bought per order for this event.`,
                            max_per_order: eventCap,
                        },
                    }),
                    { status: 409, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
                )
            }

            unitPrice = event.ticket_price
            organizerId = event.organizer_id
        }

        // --- PLATFORM FEE CONFIG ---
        // Single source of truth for the take: pct% of net + fixed×qty, collected as
        // ONE inline Xendit PLATFORM fee (no split rules). The pass-fees toggle only
        // moves WHO pays it. Processing (Xendit MDR) is always absorbed by the
        // organizer (charged on their sub-wallet), never added to the customer.
        let platformFeePercentage = DEFAULT_PLATFORM_PCT
        let fixedFeePerTicket = DEFAULT_FIXED_FEE
        // Two independent pass-through toggles. Defaults mirror a brand-new partner:
        // the ₱15 booking fee is passed to the customer, the 2% commission is not.
        let passFixedToCustomer = true
        let passPercentageToCustomer = false
        let useMainWallet = false
        let organizerCardsGcashLive = false
        let partnerXenditAccountId: string | null = null
        let partnerCustomTos: string | null = null
        if (organizerId) {
            // `status` added 2026-12-05 for the money gate below.
            const { data: partner, error: partnerError } = await supabaseClient
                .from('partners')
                .select('custom_percentage, pass_fixed_to_customer, pass_percentage_to_customer, fixed_fee_per_ticket, xendit_account_id, use_main_wallet, xendit_cards_gcash_live, custom_tos, status')
                .eq('id', organizerId)
                .single()

            // ── THE MONEY GATE ──────────────────────────────────────────────
            //
            // Until now NOTHING in this function looked at partners.status. An
            // unapproved partner with a live paid event could take money, and
            // with no xendit_account_id the charge lands in HANGHUT'S OWN
            // WALLET -- our money to find and hand back, not theirs to refund.
            //
            // Nothing is leaking today and we checked rather than assumed:
            // on 2026-12-05 the 9 pending and 2 rejected partners hold ZERO
            // live events and ZERO live paid events between them. This exists
            // because the app is about to let any of 893 users create events
            // (team_comms #399/#405), and it is the gate that has to be
            // standing BEFORE that ships, not after.
            //
            // THREE DELIBERATE CHOICES:
            //
            // 1. PAID ORDERS ONLY. `unitPrice > 0`. A free RSVP moves no money,
            //    so there is nothing to protect, and refusing one would strand
            //    attendees of an event that is already live. A pending partner
            //    should not have a live event at all -- #403 decided they are
            //    draft-only -- so this is a backstop, not the primary control.
            //
            // 2. status = 'approved' ALONE. NOT xendit_account_id, and NOT
            //    kyc_status. 378 approved partner-events legitimately have no
            //    Xendit account because they run on the main wallet, and
            //    gating on that would kill every one of them. KYC gates the
            //    PAYOUT, never the sale -- Rich's call, relayed in #403.
            //
            // 3. A READ FAILURE LETS THE SALE THROUGH. Deliberate, and the
            //    uncomfortable one. Failing closed on a transient error would
            //    take down paid checkout for the whole platform during an
            //    on-sale, to guard against a case that currently has zero
            //    exposure. A row that comes back and says "pending" is a
            //    different thing from a row we could not read, and only the
            //    first is a decision. The error is logged loudly so it cannot
            //    pass unnoticed.
            //    A MISSING row still refuses: events.organizer_id has an FK to
            //    partners and 0 of 509 events are orphaned, so "no row, no
            //    error" is not a state that should exist.
            if (unitPrice > 0) {
                if (partnerError) {
                    console.error(
                        '⚠️ MONEY GATE COULD NOT READ partners.status — ALLOWING SALE. organizer:',
                        organizerId, partnerError,
                    )
                } else if (partner?.status !== 'approved') {
                    console.warn(
                        '🚫 MONEY GATE refused a paid order. organizer:',
                        organizerId, 'status:', partner?.status ?? '(no row)',
                    )
                    return new Response(
                        JSON.stringify({
                            success: false,
                            error: {
                                code: 'ORGANIZER_NOT_APPROVED',
                                message: 'This organizer is not yet approved to sell tickets. Please contact them, or try again later.',
                            },
                        }),
                        { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
                    )
                }
            }
            // ── END MONEY GATE ──────────────────────────────────────────────

            useMainWallet = partner?.use_main_wallet === true
            // DELIBERATELY UNUSED since 2026-11-06. Kept only so the column
            // and its intent stay visible here. It must NOT become a gate
            // again until the KYC capability flow actually sets it -- see the
            // allowed_payment_channels comment below.
            organizerCardsGcashLive = partner?.xendit_cards_gcash_live === true
            passFixedToCustomer = partner?.pass_fixed_to_customer === true
            passPercentageToCustomer = partner?.pass_percentage_to_customer === true
            partnerXenditAccountId = partner?.xendit_account_id ?? null
            // Use ?? (not ||) so a deliberate 0% / ₱0 is respected.
            platformFeePercentage = partner?.custom_percentage ?? DEFAULT_PLATFORM_PCT
            fixedFeePerTicket = partner?.fixed_fee_per_ticket ?? DEFAULT_FIXED_FEE
            partnerCustomTos = typeof partner?.custom_tos === 'string' ? partner.custom_tos : null
        }

        // --- TERMS ACCEPTANCE ---
        // The SNAPSHOT is resolved here, from the database, and never taken from
        // the request. A client-supplied snapshot would be forgeable, which would
        // make this record worth less than no record: the one thing it exists to
        // prove is the one thing the buyer's device must not get to assert.
        //
        // Resolution order matches the checkout page exactly — the event's own
        // terms win, the partner's apply otherwise. Whitespace-only counts as
        // ABSENT, because an organizer who cleared the field has no terms, and a
        // blank snapshot above a recorded acceptance is a lie in the audit trail.
        // Additional, separately-accepted documents. Resolved from the database
        // for the same reason the blob above is: the client says only WHICH
        // documents it ticked, and the title and body recorded against that
        // acceptance are ours. For a participant waiver that distinction is the
        // entire value of the record.
        const acceptedDocumentIds: string[] = Array.isArray(terms?.accepted_document_ids)
            ? terms.accepted_document_ids.filter((v: unknown) => typeof v === 'string')
            : []

        const { data: eventDocs } = await supabaseClient
            .from('event_terms_documents')
            .select('id, title, body, is_required, display_order')
            .eq('event_id', event_id)
            .order('display_order', { ascending: true })

        const allDocs = eventDocs ?? []
        const acceptedIdSet = new Set(acceptedDocumentIds)
        const acceptedDocs = allDocs.filter(d => acceptedIdSet.has(d.id))
        const missingRequiredDocs = allDocs.filter(
            d => d.is_required !== false && !acceptedIdSet.has(d.id)
        )

        if (REQUIRE_TERMS_DOCUMENTS && missingRequiredDocs.length > 0) {
            return new Response(
                JSON.stringify({
                    success: false,
                    error: {
                        code: 'TERMS_DOCUMENTS_NOT_ACCEPTED',
                        message: `Please accept: ${missingRequiredDocs.map(d => d.title).join(', ')}.`,
                        documents: missingRequiredDocs.map(d => ({ id: d.id, title: d.title })),
                    }
                }),
                { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
            )
        }

        const eventTos = typeof gateEvent.custom_tos === 'string' ? gateEvent.custom_tos.trim() : ''
        const partnerTos = typeof partnerCustomTos === 'string' ? partnerCustomTos.trim() : ''
        const organizerTermsText = eventTos || partnerTos || null
        const organizerTermsSource = eventTos ? 'event' : partnerTos ? 'partner' : null

        // The client asserts only what it cannot forge anyway: that the buyer
        // ticked. What they ticked is ours to record.
        const platformAccepted = terms?.platform_accepted === true
        const organizerAccepted = terms?.organizer_accepted === true
        const platformTermsVersion = typeof terms?.platform_version === 'string' && terms.platform_version.trim()
            ? terms.platform_version.trim()
            : PLATFORM_TERMS_VERSION

        // Partial acceptance is recorded as NO acceptance. A row saying "agreed"
        // when only one of two mandatory boxes was ticked is worse than a null,
        // because a null is honest about the gap and a half-truth is not.
        const termsComplete = platformAccepted && (!organizerTermsText || organizerAccepted)

        if (REQUIRE_TERMS_ACCEPTANCE && !termsComplete) {
            return new Response(
                JSON.stringify({
                    success: false,
                    error: {
                        code: 'TERMS_NOT_ACCEPTED',
                        message: organizerTermsText && !organizerAccepted
                            ? "Please accept the organizer's terms and conditions to continue."
                            : 'Please accept the HangHut Terms of Service to continue.'
                    }
                }),
                { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
            )
        }

        const termsFields = termsComplete
            ? {
                accepted_platform_terms_version: platformTermsVersion,
                accepted_organizer_terms_text: organizerTermsText,
                accepted_organizer_terms_source: organizerTermsSource,
                terms_accepted_at: new Date().toISOString(),
            }
            : {}

        // Recorded independently of termsComplete: a buyer who ticked the waiver
        // but not the platform terms still ticked the waiver, and dropping that
        // because a different box was missed would lose the stronger record of
        // the two.
        const termsDocumentFields = acceptedDocs.length > 0
            ? {
                accepted_terms_documents: acceptedDocs.map(d => ({
                    id: d.id,
                    title: d.title,
                    body: d.body,
                    is_required: d.is_required !== false,
                })),
            }
            : {}

        // --- PROMO CODE LOGIC ---
        let discountAmount = 0
        let promoCodeId = null

        if (promo_code) {
            const { data: promo, error: promoError } = await supabaseClient
                .from('promo_codes')
                .select('*')
                .eq('event_id', event_id)
                .eq('code', promo_code.toUpperCase())
                .eq('is_active', true)
                .single()

            if (promo) {
                const now = new Date()
                if (promo.expires_at && new Date(promo.expires_at) < now) {
                    return new Response(JSON.stringify({ success: false, error: { message: 'Promo code expired' } }), { status: 400, headers: corsHeaders })
                }

                // NOT YET STARTED. promo_codes.starts_at has existed since the table
                // was created and has NEVER been enforced anywhere -- not here, not in
                // validatePromoCode -- so a code scheduled for next month worked the
                // moment it was saved. Latent rather than exploited: 0 codes are
                // future-dated today, which is also why enforcing it now breaks nothing.
                //
                // Unparseable dates must not block a sale, the same call the presale
                // and sales_end blocks make above: a typo should not refuse a discount
                // the organizer meant to give.
                if (promo.starts_at) {
                    const startsMs = new Date(promo.starts_at).getTime()
                    if (!Number.isNaN(startsMs) && startsMs > now.getTime()) {
                        return new Response(JSON.stringify({
                            success: false,
                            error: { code: 'PROMO_NOT_STARTED', message: 'This promo code is not active yet.', starts_at: promo.starts_at },
                        }), { status: 400, headers: corsHeaders })
                    }
                }

                // APP ONLY. validatePromoCode (the buyer-facing preview) has always
                // returned APP_ONLY for these and checkout-client shows "download the
                // app to use it" -- but THIS function never checked, so the rule was
                // UI-only and anyone posting straight to the endpoint got the discount.
                // The same shape as subscriber_early_access_hours and tier is_active
                // before they were fixed.
                //
                // Safe to start enforcing: all 26 completed redemptions of an app_only
                // code across prod carry source='app', so no working flow is refused.
                // 5 active app_only codes exist, one of them 100 off.
                //
                // STRICT on a MISSING source, on purpose. `source` is null on 266
                // intents, but only ONE of those completed in the last 90 days -- real
                // clients set it. And the semantics favour strictness anyway: the
                // organizer said app-only, so a caller that will not identify itself as
                // the app has not met the condition. Being lenient here would make the
                // rule bypassable by simply omitting a field, which is no rule at all.
                // 'app' is the only app-side value in use (the others are web,
                // box_office, embed) -- do not add aliases without checking that query.
                //
                // AND BE HONEST ABOUT WHAT THIS IS: `source` is declared by the caller,
                // so anyone who can read this code can post source='app' and get the
                // discount. This is a speed bump, not a lock. It is still worth having
                // -- it closes the accidental path, where a code leaks out of the app
                // and gets pasted into web checkout by ordinary buyers, which is the
                // only way these 5 codes have ever actually escaped. A real lock needs
                // something the client cannot assert, e.g. requiring an app-issued
                // token; nobody has asked for that and it is not built.
                if (promo.app_only === true && source !== 'app') {
                    return new Response(JSON.stringify({
                        success: false,
                        error: { code: 'PROMO_APP_ONLY', message: 'This promo code can only be used in the HangHut app.' },
                    }), { status: 400, headers: corsHeaders })
                }

                // USAGE LIMIT. Never enforced here before v140: usage_limit was only
                // checked by the PREVIEWS (web validatePromoCode, the app, and now
                // preview_promo_code), so anyone posting straight to this endpoint
                // could use a "max 10" code an 11th time. 0 of 65 limited codes were
                // over their limit when this was added, so nothing real is refused.
                //
                // Counts: finished orders (usage_count, kept exact by the
                // trigger_update_promo_usage_count trigger) + OTHER buyers' checkouts
                // still inside their payment window. Holds matter because the 15-min
                // payment window is exactly when two people race for the last use.
                //
                // The buyer's OWN unfinished tries are NOT counted: 11 codes are
                // single-use (personal codes like CHROMEVIP<NAME>), and a buyer whose
                // payment page failed must be able to retry at once, not be locked
                // out of their own code for 15 minutes.
                //
                // Not airtight: two requests landing in the same instant for the last
                // use can both pass (no lock spans the HTTP call). Closing that needs
                // a database-side lock; this closes the direct-post hole and the
                // slow-payer race, which are the real ones.
                //
                // usage_limit 0 / null = unlimited (same as every preview).
                const usageLimit = Number(promo.usage_limit) || 0
                if (usageLimit > 0) {
                    const used = Number(promo.usage_count) || 0
                    let othersHolding = 0
                    if (used < usageLimit) {
                        const buyerEmail = String(guest_details?.email ?? user?.email ?? '').trim().toLowerCase()
                        const { data: holds, error: holdsError } = await supabaseClient
                            .from('purchase_intents')
                            .select('user_id, guest_email')
                            .eq('promo_code_id', promo.id)
                            .eq('status', 'pending')
                            .or(`expires_at.is.null,expires_at.gt.${now.toISOString()}`)
                            .limit(1000)
                        if (holdsError) {
                            // Fail OPEN on the holds half only: the finished-orders
                            // half above still applies, and a lookup hiccup must not
                            // refuse a legitimate discount.
                            console.error('[promo] hold count failed:', holdsError.message)
                        } else {
                            othersHolding = (holds ?? []).filter((h: { user_id: string | null; guest_email: string | null }) => {
                                const mine = (user?.id && h.user_id === user.id)
                                    || (buyerEmail && String(h.guest_email ?? '').trim().toLowerCase() === buyerEmail)
                                return !mine
                            }).length
                        }
                    }
                    if (used >= usageLimit) {
                        return new Response(JSON.stringify({
                            success: false,
                            error: { code: 'PROMO_USED_UP', message: 'This promo code has been fully used.' },
                        }), { status: 400, headers: corsHeaders })
                    }
                    if (used + othersHolding >= usageLimit) {
                        return new Response(JSON.stringify({
                            success: false,
                            error: {
                                code: 'PROMO_USED_UP',
                                message: 'The last use of this promo code is in someone else\'s checkout right now. If they don\'t pay, it frees up within 15 minutes.',
                            },
                        }), { status: 400, headers: corsHeaders })
                    }
                }

                // TIER SCOPE. NULL / non-array / empty array all mean "every tier",
                // which is what every pre-existing code reads, so they are unchanged.
                //
                // Matched against effectiveTierId, NOT the tier_id off the request: a
                // buyer who sends no tier gets one auto-picked above, and a seated
                // order derives its tier. Checking the raw param would let a scoped
                // code through on whatever tier the server actually charged for.
                //
                // REFUSES rather than silently dropping the discount. Someone who
                // types a code expecting money off and is billed in full has been
                // quietly overcharged; being told "this code is only for VIP" lets
                // them change tier.
                const scope = promo.tier_ids
                const isScoped = Array.isArray(scope) && scope.length > 0
                if (isScoped && !scope.map(String).includes(String(effectiveTierId ?? ''))) {
                    // Name the tiers it DOES work on. The organizer wrote the code for
                    // a reason and the buyer cannot guess which ticket to pick.
                    const { data: scopeTiers } = await supabaseClient
                        .from('ticket_tiers')
                        .select('name')
                        .in('id', scope.map(String))
                    const names = (scopeTiers ?? []).map((t: { name: string }) => t.name).filter(Boolean)
                    return new Response(JSON.stringify({
                        success: false,
                        error: {
                            code: 'PROMO_WRONG_TIER',
                            message: names.length
                                ? `This promo code only applies to: ${names.join(', ')}.`
                                : 'This promo code does not apply to the ticket you selected.',
                            tier_ids: scope,
                        },
                    }), { status: 400, headers: corsHeaders })
                }

                promoCodeId = promo.id

                const subtotal = unitPrice * quantity
                if (promo.discount_type === 'percentage') {
                    discountAmount = subtotal * (promo.discount_amount / 100)
                } else {
                    discountAmount = promo.discount_amount
                }

                if (discountAmount > subtotal) discountAmount = subtotal
            } else {
                return new Response(JSON.stringify({ success: false, error: { message: 'Invalid Promo Code' } }), { status: 400, headers: corsHeaders })
            }
        }

        const { data: intentData, error: reserveError } = await supabaseClient.rpc(
            'reserve_tickets',
            {
                p_event_id: event_id,
                p_user_id: user?.id ?? null,
                p_quantity: quantity,
                p_guest_email: guest_details?.email ?? user?.email ?? null,
                p_guest_name: guest_details?.name ?? userProfile?.display_name ?? null,
                // No phone is stored on `users` anywhere in the schema — checkout input is
                // the only source, for guests and signed-in buyers alike.
                p_guest_phone: guest_details?.phone ?? null,
            }
        )

        if (reserveError) {
            console.error('Reserve tickets error:', reserveError)
            return new Response(
                JSON.stringify({
                    success: false,
                    error: {
                        code: reserveError.message.includes('sold out') ? 'SOLD_OUT' : 'SERVER_ERROR',
                        message: reserveError.message
                    }
                }),
                { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
            )
        }

        const intentId = intentData

        // NIGHT: record it on the order. assign_seats_to_intent_night reads the
        // night from HERE -- never from the request -- and stamps it on every
        // ticket; book_seats_for_intent uses it to skip the all-nights seat flag.
        // Both triggers on purchase_intents that react to an UPDATE
        // (on_ticket_confirmed, on_purchase_subscribe) act only on a status change
        // to 'completed', so this write fires nothing.
        // `.select('id')` because an update that matches nothing reports success.
        if (nightId) {
            const { data: stamped, error: nightStampError } = await supabaseAdmin
                .from('purchase_intents')
                .update({ occurrence_id: nightId })
                .eq('id', intentId)
                .select('id')
            if (nightStampError || !stamped || stamped.length !== 1) {
                await supabaseAdmin.from('purchase_intents').update({ status: 'failed' }).eq('id', intentId)
                await releaseReservedTickets(supabaseAdmin, intentId)
                console.error('Could not record the night on the order:', nightStampError)
                return new Response(
                    JSON.stringify({ success: false, error: { code: 'SERVER_ERROR', message: 'Could not reserve that night. Please try again.' } }),
                    { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
                )
            }
        }

        // --- ATOMIC TIER CAPACITY CLAIM (GA only) ---
        //
        // The check at the top of this function is a read-then-compare with no
        // lock, and tier.quantity_sold counts only ISSUED tickets -- so a buyer
        // on the GCash screen counts as zero. With 1 ticket left and 10
        // simultaneous clicks, all 10 passed that check and all 10 were sent to
        // pay.
        //
        // It never oversold, because ticket_tiers_check1 holds. That is the
        // worse outcome: the money is taken first and the CHECK fires later
        // inside issue_tickets, so the buyer is charged and gets nothing. Retry
        // cannot fix it either -- reconcile_paid_missing_tickets would hit the
        // same CHECK every 2 minutes forever.
        //
        // Placed HERE, not at the earlier check: the intent must exist before it
        // can be counted, and this still runs before Xendit is contacted, so a
        // refusal costs the buyer nothing. The earlier check stays as a cheap
        // early-out for an obviously sold-out tier.
        //
        // ⚠ SEATED EVENTS ARE UNTOUCHED -- the RPC returns ok=true for them
        // without writing anything. There the seat is the real inventory and
        // assign_seats_to_intent already claims it atomically, and that path is
        // frozen until TRESPASSING SA MUSIC MUSEUM runs on 19 Dec 2026.
        if (effectiveTierId) {
            const { data: claim, error: claimError } = await supabaseAdmin.rpc(
                'claim_tier_capacity',
                { p_intent_id: intentId, p_tier_id: effectiveTierId, p_quantity: quantity }
            )

            // Fail CLOSED. A capacity check that cannot run must not wave the
            // sale through -- that is the exact failure it exists to prevent.
            if (claimError || !claim || (claim as any).ok !== true) {
                await supabaseAdmin.from('purchase_intents').update({ status: 'failed' }).eq('id', intentId)
                await releaseReservedTickets(supabaseAdmin, intentId)

                if (claimError) {
                    console.error('Tier capacity claim failed:', claimError)
                    return new Response(
                        JSON.stringify({ success: false, error: { code: 'CAPACITY_CHECK_UNAVAILABLE', message: 'We could not confirm availability. Please try again.' } }),
                        { status: 503, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
                    )
                }

                const left = Number((claim as any)?.available ?? 0)
                console.log(`Tier ${effectiveTierId} sold out under lock:`, claim)
                return new Response(
                    JSON.stringify({
                        success: false,
                        error: {
                            code: 'SOLD_OUT',
                            message: left > 0
                                ? `Only ${left} left of this ticket type — someone else just took the rest.`
                                : 'Sorry, this ticket type just sold out.',
                            available: left,
                        },
                    }),
                    { status: 409, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
                )
            }
        }

        // --- SEAT ASSIGNMENT (seated events) ---
        let assignedSeats = null
        if (effectiveTierId) {
            const { data: seatAssignment, error: seatError } = await supabaseAdmin.rpc(
                // NIGHT: a night order takes the night-aware twin, which reads the
                // night off the order. Without a night: the function it always used.
                nightId ? 'assign_seats_to_intent_night' : 'assign_seats_to_intent',
                {
                    p_intent_id: intentId,
                    p_tier_id: effectiveTierId,
                    p_quantity: quantity,
                    p_seat_ids: Array.isArray(seat_ids) && seat_ids.length > 0 ? seat_ids : null,
                    // Lets the RPC confirm the buyer STILL holds these seats.
                    // Without it the checkout countdown is UI-only: the RPC can
                    // see whether someone else holds a seat, but not whether the
                    // buyer's own hold lapsed while they sat on the page.
                    p_session_id: typeof seat_session_id === 'string' && seat_session_id
                        ? seat_session_id : null,
                    // Buy-by-section without pre-held seats (public API, integrations):
                    // the RPC picks best available inside this section.
                    p_section_id: typeof section_id === 'string' && section_id ? section_id : null,
                }
            )

            if (seatError) {
                await supabaseAdmin.from('purchase_intents').update({ status: 'failed' }).eq('id', intentId)
                await releaseReservedTickets(supabaseAdmin, intentId)
                console.error('Seat assignment error:', seatError)
                const code = seatError.message?.includes('SEATS_EXPIRED') ? 'SEATS_EXPIRED'
                    // NIGHT: P0010 = a seat with no night on a multi-night event
                    : (seatError.code === 'P0010' || seatError.message?.includes('NIGHT_REQUIRED')) ? 'NIGHT_REQUIRED'
                    : seatError.message?.includes('NIGHT_NOT_ON_SALE') ? 'NIGHT_NOT_ON_SALE'
                    : seatError.message?.includes('SEATS_UNAVAILABLE') ? 'SEATS_UNAVAILABLE'
                    : seatError.message?.includes('SEAT_COUNT_MISMATCH') ? 'SEAT_COUNT_MISMATCH'
                    : 'SERVER_ERROR'
                return new Response(
                    JSON.stringify({ success: false, error: { code, message: seatError.message } }),
                    { status: 409, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
                )
            }
            assignedSeats = seatAssignment
            if (assignedSeats) {
                console.log(`Assigned ${assignedSeats.length} seat(s) to intent ${intentId}`)
            }
        }

        // --- SUBSCRIBER DISCOUNT ---
        let subscriberDiscountAmount = 0
        let subscriberDiscountMeta: Record<string, unknown> = {}

        if (user && clientMetadata?.has_subscriber_discount === true) {
            try {
                const { data: discountResult } = await supabaseClient.rpc(
                    'get_subscriber_event_discount',
                    { p_event_id: event_id }
                )

                if (discountResult?.has_discount === true) {
                    const eligibleQty = Math.min(quantity, discountResult.max_tickets ?? 1)
                    const saving = Math.round((unitPrice - discountResult.discounted_price) * eligibleQty)
                    if (saving > 0) {
                        subscriberDiscountAmount = saving
                        subscriberDiscountMeta = {
                            applied: true,
                            saving,
                            discounted_price: discountResult.discounted_price,
                            original_price: discountResult.original_price,
                            eligible_tickets: eligibleQty,
                            tier_id: discountResult.subscription_tier_id,
                        }
                        console.log(`Subscriber discount applied: -${saving} (${eligibleQty}x tickets, tier ${discountResult.subscription_tier_id})`)
                    }
                } else if (discountResult?.has_discount === false) {
                    // REMOVED 2026-10-06: a client-supplied discount fallback.
                    //
                    // This branch used to read `clientMetadata.subscriber_saving` --
                    // a number straight off the request body -- and subtract it,
                    // precisely when the server RPC had just answered "this buyer
                    // gets NO discount". Since net is clamped at
                    // `max(subtotal - discount, 0)`, any logged-in caller could send
                    //
                    //     metadata: { has_subscriber_discount: true,
                    //                 subscriber_saving: <subtotal> }
                    //
                    // and check out a paid ticket for zero. The discount a buyer
                    // receives is ours to determine, never theirs to assert --
                    // the same rule the terms snapshot already follows.
                    //
                    // Its stated intent was to honour a price the UI had shown when
                    // a subscription lapsed mid-checkout. That is a real problem and
                    // this was not a safe answer to it: the fix is to re-price
                    // server-side from the subscription, not to trust the browser.
                    //
                    // Safe to delete outright: across ALL purchase_intents, zero
                    // rows carry metadata.subscriber_discount at all -- neither this
                    // fallback nor the legitimate branch above has ever applied
                    // once. Nothing depends on it.
                    console.log('Subscriber discount: RPC says not eligible; no discount applied')
                }
            } catch (e) {
                console.warn('Subscriber discount check failed (non-fatal):', e)
            }
        }

        // --- PLATFORM TAKE + ORDER TOTAL ---
        // take = pct% of net + fixed×qty, charged in BOTH modes (the toggle only moves
        // who pays it). Computed on the post-discount net so the checkout UI and this
        // Xendit fee never drift.
        const subtotal = unitPrice * quantity
        const totalDiscount = discountAmount + subscriberDiscountAmount
        const net = Math.max(subtotal - totalDiscount, 0)
        // Split the take: pct portion (2%) + fixed portion (₱15×qty). fixed×qty is a
        // whole number, so rounding the pct alone == rounding the two together.
        const pctTake = net > 0 ? Math.round(net * (platformFeePercentage / 100)) : 0
        const fixedTake = net > 0 ? Math.round(fixedFeePerTicket * quantity) : 0
        // Full HangHut take — always our revenue and always the inline PLATFORM fee,
        // no matter who fronts it. Stored on the intent as the source of truth.
        const platformTake = pctTake + fixedTake
        const platformFee = platformTake
        // Each component is added to the buyer's bill only if its toggle is on; the
        // rest is absorbed from the organizer's payout (webhook derives that from
        // total_amount − take). So total = net + (whichever portions are passed).
        const passedPortion =
            (passPercentageToCustomer ? pctTake : 0) + (passFixedToCustomer ? fixedTake : 0)
        const totalAmount = net + passedPortion

        const feeMetadata: Record<string, unknown> = passedPortion > 0
            ? {
                pass_fees: true,
                pass_percentage: passPercentageToCustomer,
                pass_fixed: passFixedToCustomer,
                platform_fee: platformTake,
                passed_fee: passedPortion,
                fixed_fee: fixedTake,
                platform_pct: platformFeePercentage,
                base_price: net,
            }
            : {}

        console.log(`Updating Intent ${intentId}: Tier=${tierName}, Net=${net}, Take=${platformTake} (pct=${pctTake},fixed=${fixedTake}), Passed=${passedPortion} (pct=${passPercentageToCustomer},fixed=${passFixedToCustomer}), Total=${totalAmount}`)

        const combinedMetadata = {
            ...(Object.keys(feeMetadata).length > 0 ? feeMetadata : {}),
            ...(Object.keys(subscriberDiscountMeta).length > 0 ? { subscriber_discount: subscriberDiscountMeta } : {}),
            // The webhook issues PAID tickets with `intent.metadata.registration_id`,
            // but nothing ever wrote it here — so every paid ticket was issued with
            // registration_id NULL and the organizer could never reach the buyer's
            // answers (the attendee "View answers" button keys off that link). The
            // free path passed registration_id directly and was fine.
            ...(typeof registration_id === 'string' && registration_id ? { registration_id } : {}),
        }

        const { error: updateError } = await supabaseAdmin
            .from('purchase_intents')
            .update({
                tier_id: effectiveTierId,
                promo_code_id: promoCodeId,
                unit_price: unitPrice,
                subtotal: subtotal,
                discount_amount: totalDiscount,
                platform_fee: platformFee,
                total_amount: totalAmount,
                pricing_note: `Tier: ${tierName}${promo_code ? ' | Promo: ' + promo_code : ''}${subscriberDiscountAmount > 0 ? ' | Subscriber discount: -' + subscriberDiscountAmount : ''}`,
                fee_percentage: platformFeePercentage,
                subscribed_to_newsletter: subscribed_to_newsletter ?? false,
                attribution: attribution && typeof attribution === 'object' ? attribution : null,
                source: orderSource,
                ...termsFields,
                ...termsDocumentFields,
                metadata: Object.keys(combinedMetadata).length > 0 ? combinedMetadata : null
            })
            .eq('id', intentId)

        if (updateError) {
            console.error('Failed to update intent pricing:', updateError)
            throw new Error('Failed to update intent pricing details')
        }

        const { data: intent, error: fetchError } = await supabaseAdmin
            .from('purchase_intents')
            .select('*, event:events(*)')
            .eq('id', intentId)
            .single()

        if (fetchError || !intent) {
            throw new Error('Failed to fetch purchase intent')
        }

        // --- FREE EVENT SHORT-CIRCUIT ---
        if (Math.round(Number(intent.total_amount)) === 0) {
            console.log(`Free event -- short-circuiting Xendit for intent ${intentId}`)

            await supabaseAdmin
                .from('purchase_intents')
                .update({
                    status: 'completed',
                    paid_at: new Date().toISOString(),
                    payment_method: 'FREE',
                })
                .eq('id', intentId)

            const { data: tickets, error: issueError } = await supabaseAdmin.rpc(
                'issue_tickets',
                {
                    p_intent_id: intentId,
                    p_registration_id: registration_id ?? intent.metadata?.registration_id ?? null,
                }
            )

            if (issueError) {
                console.error('Failed to issue free tickets:', issueError)
                throw new Error(`Failed to issue free tickets: ${issueError.message}`)
            }

            // ==========================================
            // 💺 BOOK ASSIGNED SEATS
            // ==========================================
            // ⚠ THE FREE PATH USED TO SKIP THIS ENTIRELY, AND THAT SOLD SEATS TWICE.
            //
            // book_seats_for_intent is what flips a seat to 'booked' and drops
            // its hold. It was called in exactly two places -- the Xendit
            // webhook and create_box_office_order -- and a free order reaches
            // NEITHER, because there is no payment and therefore no webhook.
            //
            // So a free seated ticket was issued, emailed, and scannable, while
            // its seat stayed 'available' on the map for anyone else to buy.
            // On TRESPASSING SA MUSIC MUSEUM that left 16 sold seats on sale
            // (100% of its free tickets; 0% of its 158 paid ones). Nobody had
            // taken a duplicate yet, which is luck, not design.
            //
            // Placed here rather than inside issue_tickets because that RPC is
            // shared with paths which already book seats themselves -- doing it
            // there would be a second write on every paid order.
            //
            // Returns 0 and does nothing on a GA intent, so this is inert for
            // every event without a seat map.
            //
            // Logged but NOT thrown, matching the webhook: the buyer already
            // holds a valid ticket by this point, and failing the request would
            // tell them their free RSVP broke when it did not. The watch query
            // is tickets JOIN seats WHERE seats.status <> 'booked'.
            const { data: bookedCount, error: bookError } = await supabaseAdmin.rpc(
                'book_seats_for_intent',
                { p_intent_id: intentId }
            )
            if (bookError) {
                console.error('⚠️ Failed to book seats for free intent:', bookError)
            } else if (bookedCount > 0) {
                console.log(`💺 Booked ${bookedCount} seats for free intent ${intentId}`)
            }

            const recipientEmail = user?.email || guest_details?.email
            const recipientName = user
                ? (userProfile?.display_name ?? null)
                : (guest_details?.name ?? null)

            if (recipientEmail && Array.isArray(tickets) && tickets.length > 0) {
                const { error: queueError } = await supabaseAdmin.rpc('pgmq_send', {
                    queue_name: 'payment_side_effects',
                    message: {
                        type: 'send_ticket_email',
                        data: {
                            email: recipientEmail,
                            name: recipientName,
                            event_title: intent.event?.title || 'Event',
                            event_venue: intent.event?.venue_name || 'Venue',
                            event_date: intent.event?.start_datetime,
                            event_end_date: intent.event?.end_datetime,
                            event_cover_image: intent.event?.cover_image_url,
                            ticket_quantity: quantity,
                            total_amount: 0,
                            transaction_ref: intent.xendit_external_id || intentId,
                            payment_method: 'FREE',
                            tickets,
                        },
                    },
                })
                if (queueError) {
                    console.error('Failed to enqueue free ticket email:', queueError)
                }
            }

            return new Response(
                JSON.stringify({
                    success: true,
                    data: {
                        intent_id: intentId,
                        free: true,
                        // The hosted ticket page (/t/<token>) is public and
                        // token-addressed, so an RSVP can be shown its ticket
                        // immediately without an account. Nothing else knows
                        // this token at claim time — the page was rendered
                        // before the intent existed.
                        access_token: intent.access_token,
                        total_amount: 0,
                        tickets_reserved: quantity,
                        tier_name: tierName,
                        assigned_seats: assignedSeats,
                        event: {
                            title: intent.event?.title,
                            start_datetime: intent.event?.start_datetime,
                        },
                    },
                }),
                { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
            )
        }

        // Create Xendit Payment Session (Hosted Checkout)
        const xenditKey = Deno.env.get('XENDIT_SECRET_KEY')
        if (!xenditKey) {
            throw new Error('XENDIT_SECRET_KEY not configured')
        }

        // Single platform fee — the whole take (pct + fixed). No split rules.
        const hanghutTake = platformTake

        const sessionBody = {
            reference_id: intent.xendit_external_id,
            session_type: 'PAY',
            mode: 'PAYMENT_LINK',
            amount: Math.round(intent.total_amount),
            currency: 'PHP',
            country: 'PH',
            // QRPH TEMPORARILY REMOVED -- 2026-10-15 incident.
            //
            // From 03:47 UTC Xendit began rejecting every paid session with
            //   400 INVALID_PAYMENT_CHANNEL
            //   "Channel(s) QRPH are not available. Please ensure that you have
            //    activated the necessary channels"
            // Because QRPH was listed unconditionally, ONE dead channel failed
            // the whole allowed_payment_channels array and no payment link was
            // created at all -- 62 checkouts and PHP 63,730 blocked across two
            // partners in 77 minutes. Free orders were unaffected: they never
            // call Xendit.
            //
            // Nothing was charged; these die before payment. This removal is a
            // revert-me, not a decision: QRPH is ~60% of paid orders (669 of
            // 1,122 in the last 30 days, PHP 608k). Put the line back the moment
            // Xendit confirms the channel is active again.
            //
            // NOTE for whoever restores it: listing a channel the account has
            // not activated is fatal to the entire session, so the real fix is
            // to source this list from the account's live channels rather than
            // hard-coding it.
            //
            // ── 2026-11-06: SUB-MERCHANTS NOW SEND NO LIST AT ALL ──────────
            //
            // The note directly above is the fix, finally applied. The list is
            // sent ONLY for the main wallet, which is HangHut's own Xendit
            // account where we know these eight channels are live (PHP 2.8M
            // moved through them in the last 30 days).
            //
            // For a sub-merchant the field is OMITTED. Xendit's documented
            // behaviour is "by default, all payment channels will be available
            // if you leave this field empty", meaning all channels THAT
            // ACCOUNT has activated. Sending nothing asserts nothing, so
            // INVALID_PAYMENT_CHANNEL becomes structurally impossible instead
            // of merely unlikely -- and that error does not degrade the
            // checkout, it kills it: no payment link is created at all.
            //
            // Why not gate on partners.xendit_cards_gcash_live, which exists
            // for exactly this: because it is FALSE for all 68 partners and
            // always has been (the protect_partner_status_fields trigger was
            // reverting kyc_status, so the capability flow never once set it).
            // Upper Room Worship is a live sub-merchant taking PHP 239k on its
            // own sub-account while that flag reads false. Gating on it would
            // switch cards off for people who have them. A flag that has never
            // been true is not a gate, it is a guess.
            //
            // The trade-off, stated: for sub-merchants we no longer control
            // which channels appear or in what order. That is strictly better
            // than controlling a list that can refuse to create a payment link.
            ...(useMainWallet ? {
                allowed_payment_channels: ['CARDS', 'GCASH', 'QRPH', 'PAYMAYA', 'GRABPAY', 'BPI_DIRECT_DEBIT', 'UBP_DIRECT_DEBIT', 'RCBC_DIRECT_DEBIT'],
            } : {}),
            ...(organizerId && hanghutTake > 0 && !useMainWallet ? {
                fees: [{ type: 'PLATFORM', value: hanghutTake }]
            } : {}),
            customer: {
                reference_id: (user?.id ? `${user.id}_${Date.now()}` : `guest_${intent.id}_${Date.now()}`),
                type: 'INDIVIDUAL',
                email: user?.email || guest_details?.email || 'customer@example.com',
                // Was `user ? userProfile?.phone : guest_details?.phone` — and since no phone
                // column exists, a signed-in buyer ALWAYS fell through to the dummy number.
                // Checkout collects one from everyone, so use it in both cases.
                // Normalised: a space or dash in the number was a hard 400 from Xendit.
                mobile_number: toE164PH(guest_details?.phone),
                individual_detail: {
                    given_names: user ? (userProfile?.display_name?.split(' ')[0] || 'Customer') : (guest_details?.name?.split(' ')[0] || 'Guest'),
                    surname: (user ? (userProfile?.display_name?.split(' ').slice(1).join(' ')) : (guest_details?.name?.split(' ').slice(1).join(' '))) || '-',
                },
            },
            description: `${quantity}x ${tierName} for ${intent.event.title}`,
            // Carry the intent id back. The checkout page cannot append it — the
            // intent does not exist until this function creates it — so passing
            // success_url through verbatim meant every PAID buyer returned to a
            // bare "Payment Successful" with no event, no seats and, worst, no
            // link to their ticket. Free orders already redirect with this param
            // client-side, which is why only they showed the full page.
            success_return_url: success_url
                ? `${success_url}${success_url.includes('?') ? '&' : '?'}intent_id=${intentId}`
                : undefined,
            cancel_return_url: failure_url || undefined,
            metadata: {
                event_id: event_id,
                intent_id: intentId,
                user_id: user?.id || 'guest',
                is_guest: String(!user),
                tier_id: effectiveTierId || 'default',
                promo_code: promo_code || ''
            },
        }

        console.log('Creating Xendit Payment Session:', JSON.stringify(sessionBody))

        const headers = new Headers()
        headers.set('Authorization', `Basic ${btoa(xenditKey + ':')}`)
        headers.set('Content-Type', 'application/json')

        // Route the settlement to the partner's sub-account. The platform fee is the
        // single inline PLATFORM fee above — split rules are intentionally NOT used
        // (a static split rule can't do a per-ticket flat fee, and stacking it with
        // the inline fee double-charged the percentage).
        if (organizerId && !useMainWallet && partnerXenditAccountId) {
            headers.set('for-user-id', partnerXenditAccountId)
            console.log(`XenPlatform: routing to sub-account ${partnerXenditAccountId}, platform fee ${hanghutTake}`)
        } else if (useMainWallet) {
            console.log(`Main wallet: first-party event ${event_id} settles directly to main account`)
        }

        const xenditResponse = await fetch('https://api.xendit.co/sessions', {
            method: 'POST',
            headers,
            body: JSON.stringify(sessionBody),
        })

        const xenditRawBody = await xenditResponse.text()
        console.log(`Xendit response status: ${xenditResponse.status}`)
        console.log(`Xendit response body: ${xenditRawBody}`)

        if (!xenditResponse.ok) {
            // Save Xendit error to intent metadata for debugging
            let parsedXenditError: unknown = xenditRawBody
            try { parsedXenditError = JSON.parse(xenditRawBody) } catch { /* keep raw string */ }

            await supabaseAdmin
                .from('purchase_intents')
                .update({
                    status: 'failed',
                    metadata: { ...combinedMetadata, xendit_error: parsedXenditError, xendit_status: xenditResponse.status }
                })
                .eq('id', intentId)

            // Release the reserved inventory back to the pool. This branch used to
            // skip it, so a payment-provider failure left its tickets 'reserved'
            // forever: expire_stale_purchase_intents only sweeps intents still
            // 'pending', and this intent is now 'failed', so nothing ever reclaimed
            // them. On prod that leaked 34 seats out of KOOLCHELLA's allocation.
            await supabaseAdmin
                .from('tickets')
                .update({ status: 'available', user_id: null, purchase_intent_id: null })
                .eq('purchase_intent_id', intentId)
                .eq('status', 'reserved')

            // The SEAT too, for the same reason. assign_seats_to_intent parked a
            // seat_holds row keyed by the intent id with an 18-minute TTL — long
            // deliberately, so a LIVE checkout is never cut off mid-payment. This
            // checkout is not live; it just died at the payment provider. Without
            // this the ticket went back on sale while the seat stayed dark for the
            // full 18 minutes, and on a map where one section is one couch that
            // reads as a whole section sold out for a quarter of an hour.
            //
            // expire_stale_purchase_intents does the same release for ABANDONED
            // intents, but only ever sees rows still 'pending' — this one is now
            // 'failed', so nothing else would ever reclaim the seat.
            await supabaseAdmin
                .from('seat_holds')
                .delete()
                .eq('session_id', intentId)

            // events.tickets_sold is NOT touched here. trg_sync_event_tickets_sold
            // decrements it from the ticket rows released above. The old explicit
            // `tickets_sold - quantity` was a second, uncoordinated writer AND a
            // read-modify-write off a stale snapshot — under concurrent failures
            // (exactly what an on-sale rush produces) the writes raced and the
            // counter drifted away from the ticket table.

            throw new Error(`Payment provider error: ${xenditRawBody}`)
        }

        const session = JSON.parse(xenditRawBody)
        console.log('Xendit Payment Session created:', session)

        await supabaseAdmin
            .from('purchase_intents')
            .update({
                xendit_invoice_id: session.id,
                xendit_invoice_url: session.payment_link_url,
                payment_method: 'multiple',
            })
            .eq('id', intentId)

        return new Response(
            JSON.stringify({
                success: true,
                data: {
                    intent_id: intentId,
                    payment_request_id: session.id,
                    subtotal: intent.subtotal,
                    discount_amount: intent.discount_amount,
                    platform_fee: intent.platform_fee,
                    total_amount: intent.total_amount,
                    payment_url: session.payment_link_url,
                    expires_at: intent.expires_at,
                    tickets_reserved: quantity,
                    tier_name: tierName,
                    assigned_seats: assignedSeats,
                    event: {
                        title: intent.event.title,
                        start_datetime: intent.event.start_datetime,
                    },
                },
            }),
            { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )

    } catch (error) {
        console.error('Create purchase intent error:', error)
        return new Response(
            JSON.stringify({
                success: false,
                error: { message: error.message || 'Internal Server Error' }
            }),
            { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
    }
})
