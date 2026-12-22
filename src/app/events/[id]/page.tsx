import { createPublicClient } from '@/lib/supabase/public'
import { resolveFont } from '@/lib/event-fonts'
import { eventHref, absoluteUrl, storefrontUrl, platformOrigin, partnerOrigin } from '@/lib/events/urls'
import { notFound, redirect } from 'next/navigation'
import Link from 'next/link'
import Image from 'next/image'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { format } from 'date-fns'
import { Calendar, MapPin, Share2, ShieldCheck, Ticket, Phone, ExternalLink, AlertCircle, Globe, Armchair } from 'lucide-react'
import type { Metadata } from 'next'
import { SeatPickerLauncher } from '@/components/events/seat-picker-launcher'
import { loadEventNights } from '@/lib/seat-map/nights'
import { MixedTicketPanel } from '@/components/events/mixed-ticket-panel'
import { getEventTierModes, isMapOwned, isMixedSeating } from '@/lib/tickets/tier-modes'
import { EventGallery } from '@/components/events/event-gallery'
import { RegistrationGate } from '@/components/events/registration-gate'
import { Reveal } from '@/components/events/reveal'
import { EventInviteResponse } from '@/components/events/event-invite-response'
import { getEventInviteByToken } from '@/lib/organizer/event-invite-actions'
import type { QuestionForForm } from '@/components/events/registration-questions-form'
import { cn, hexToHsl, getYouTubeEmbedUrl } from '@/lib/utils'
import { formatEventDateTime, formatEventDate, formatEventTime, formatInManila, isMultiDayEvent, eventDayCount, showsDayCount, formatEventDayRange, formatEventDateWithEnd, formatEventDateTimeWithEnd } from '@/lib/datetime'

import { MobileTicketButton, ShareButton, AddToCalendarButton } from '@/components/events/event-actions'
import { EventViewTracker } from '@/components/events/event-view-tracker'
import { CaptureAttribution } from '@/components/tracking/track-view'
import { MerchSection } from '@/components/merch/merch-section'
import { getPublicMerch } from '@/lib/merch/public-actions'
import { sanitize } from '@/lib/sanitize'
import { EventPageBackground, type BgStyle } from '@/components/events/event-bg'
import { parseVideoFraming } from '@/lib/events/video-framing'
import { getEventThemeCss } from '@/lib/event-themes'
import { getEventLayoutCss } from '@/lib/event-layouts'
import { sanitizeCustomCss, extractCustomCssFontUrls } from '@/lib/storefront-custom-css'
import { StorefrontPreviewBridge } from '@/components/organizer/storefront-preview-bridge'
import { EventCountdown } from '@/components/events/event-countdown'
import { SocialProofTicker } from '@/components/events/social-proof-ticker'

import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { isUuid } from '@/lib/slug'
import { cache } from 'react'
import { LoginNudge } from '@/components/shared/login-nudge'
import { isTierOnSale, isTierVisible, isEventSalesClosed } from '@/lib/tickets/tier-availability'

export const dynamic = 'force-dynamic' // always fresh — bg style changes show immediately

/**
 * Resolve a retired slug to its event, so renamed events redirect instead of 404.
 */
const getEventIdByRetiredSlug = cache(async (slug: string) => {
    const supabase = createPublicClient()
    const { data } = await supabase
        .from('event_slug_history')
        .select('event_id')
        .eq('slug', slug)
        .maybeSingle()

    return data?.event_id ?? null
})

const getEvent = cache(async (idOrSlug: string, allowAnyStatus = false) => {
    const supabase = createPublicClient()

    let query = supabase
        .from('events')
        .select(`
      *,
      organizer:partners!events_organizer_id_fkey(
        id,
        business_name,
        verified,
        profile_photo_url,
        slug,
        contact_number,
        branding,
        custom_domain,
        custom_domain_verified
      ),
      ticket_tiers(*),
      registration_questions(*)
    `)

    // Legacy links carry the UUID, new links carry the slug — both must resolve.
    // UUIDs are already out in sent emails, the sitemap and referral redirects,
    // so they stay valid permanently.
    query = isUuid(idOrSlug) ? query.eq('id', idOrSlug) : query.eq('slug', idOrSlug)

    // Public visitors only see live/unlisted events. Owner preview (below) may
    // pass allowAnyStatus to render a draft in the Design-tab preview iframe.
    if (!allowAnyStatus) query = query.in('status', ['active', 'hidden'])

    const { data: event, error } = await query.single()

    if (error || !event) {
        return null
    }

    // This select is a wildcard, and this page is public — anything on the row
    // reaches anonymous visitors in the RSC payload. online_url is the actual
    // meeting link for an online event; whoever holds it can walk into a paid
    // event. It is released only by get_ticket_order, against an order token,
    // so it must not ride along here. Drop it before the row goes anywhere.
    delete (event as Record<string, unknown>).online_url

    // Use the DB column directly — triggers keep it up to date
    // Only fall back to admin count if tickets_sold looks stale (0 but has tiers with sales)
    let totalSold = event.tickets_sold ?? 0
    const tiersSold = (event.ticket_tiers || []).reduce((sum: number, t: any) => sum + (t.quantity_sold || 0), 0)
    if (tiersSold > totalSold) {
        totalSold = tiersSold
    }

    return {
        ...event,
        tickets_sold: totalSold,
    }
})

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
    const { id } = await params
    const event = await getEvent(id)

    if (!event) return { title: 'Event Not Found' }

    const organizer = (event as any).organizer
    const orgName = organizer?.business_name || 'HangHut'
    const orgIcon = organizer?.profile_photo_url || undefined

    // Plain-text, truncated description for meta tags (strip any HTML/markup).
    const plain = (event.description || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
    const description = plain
        ? plain.slice(0, 157) + (plain.length > 157 ? '…' : '')
        : `Get tickets for ${event.title} on HangHut.`

    // Always canonicalise to the slug, so a visitor arriving on the legacy UUID
    // link doesn't cause the page to be indexed twice.
    //
    // ABSOLUTE, and on the ORGANIZER'S origin where they have one. This was a
    // relative path, which metadataBase resolved against hanghut.com -- so an
    // event served from tickets.conyomanila.com still told Google and every
    // link preview that it really lived on hanghut.com. The organizer paid for
    // that domain to be the address of their show; the canonical should say so.
    //
    // Still exactly ONE canonical per event regardless of which of the three
    // hosts (apex, subdomain, custom domain) the visitor arrived on, so this
    // consolidates duplicates rather than creating them.
    const url = `${partnerOrigin(organizer)}/events/${(event as any).slug || id}`
    const ogImages = event.cover_image_url
        ? [{ url: event.cover_image_url, width: 1200, height: 630, alt: event.title }]
        : []

    // Unlisted (hidden) and private (subscriber-only / invite-only) events must
    // never be indexed by search engines.
    const isPrivate = event.status === 'hidden' || event.is_subscriber_only === true || event.invite_only === true

    return {
        title: event.title,
        description,
        alternates: { canonical: url },
        ...(isPrivate ? { robots: { index: false, follow: false } } : {}),
        // Use the organizer's logo as the browser-tab favicon for their event page.
        ...(orgIcon ? { icons: { icon: orgIcon, shortcut: orgIcon, apple: orgIcon } } : {}),
        openGraph: {
            type: 'website',
            url,
            siteName: 'HangHut',
            title: `${event.title} · ${orgName}`,
            description,
            images: ogImages,
        },
        twitter: {
            card: 'summary_large_image',
            title: `${event.title} · ${orgName}`,
            description,
            images: event.cover_image_url ? [event.cover_image_url] : [],
        },
    }
}

/**
 * What to tell a buyer whose checkout link no longer sells anything. Split by
 * state on purpose: "opens later" is an invitation to return, "closed" is not,
 * and showing one where the other belongs wastes the only moment we have their
 * attention.
 */
const TIER_BOUNCE_COPY: Record<string, { title: string; body: string }> = {
    scheduled: {
        title: 'That ticket isn\u2019t on sale yet',
        body: 'Sales for it haven\u2019t opened. Pick another ticket below, or come back when it does.',
    },
    closed: {
        title: 'That ticket has sold its last',
        body: 'Sales for it have closed \u2014 other tickets below may still be available.',
    },
    locked: {
        title: 'That ticket isn\u2019t available',
        body: 'The organizer has taken it off sale. Other tickets below may still be available.',
    },
}

export default async function PublicEventPage({
    params,
    searchParams,
}: {
    params: Promise<{ id: string }>
    searchParams: Promise<{
        invite?: string
        hh_preview?: string
        // Design-tab live-preview structural overrides (see storefront form). These
        // only change how an ALREADY-PUBLIC event renders — purely cosmetic, so they
        // need no auth gate; the draft-status relaxation below stays owner-gated.
        hh_layout?: string; hh_bg?: string; hh_theme?: string
        hh_fh?: string; hh_fb?: string; hh_cd?: string; hh_sp?: string; hh_bgimg?: string
        hh_panel?: string
        /** Why checkout sent them back: 'locked' | 'scheduled' | 'closed'. */
        tier?: string
        /** Presale access token from the on-sale email. Deliberately NOT the
         *  registration id, which resume exposes every answer for. */
        pt?: string
    }>
}) {
    const { id } = await params
    const sp = await searchParams
    const { invite: inviteToken, hh_preview } = sp
    // Set only by the checkout bounce above, never by a buyer action, so an
    // unrecognised value simply shows nothing rather than an odd banner.
    const tierBounce = TIER_BOUNCE_COPY[sp.tier ?? ''] ?? null
    const isPreview = hh_preview === '1'
    let event = await getEvent(id)

    // Design-tab live preview: let the OWNER preview a draft/paused event that the
    // public fetch above hides. Verify ownership before relaxing the status gate.
    if (!event && isPreview) {
        const authed = await createClient()
        const { data: { user } } = await authed.auth.getUser()
        if (user) {
            const anyStatus = await getEvent(id, true)
            const ownerId = (anyStatus?.organizer as any)?.id
            if (ownerId) {
                const { data: owned } = await authed
                    .from('partners').select('id').eq('id', ownerId).eq('user_id', user.id).maybeSingle()
                if (owned) event = anyStatus
            }
        }
    }

    // The event was renamed and this is one of its old slugs — send visitors to the
    // current URL instead of 404ing, preserving whatever query string they arrived
    // with (invite tokens, ?ref= attribution, preview flags).
    if (!event && !isUuid(id)) {
        const retiredEventId = await getEventIdByRetiredSlug(id)
        if (retiredEventId) {
            const current = await getEvent(retiredEventId)
            if (current?.slug) {
                const qs = new URLSearchParams(
                    Object.entries(sp).filter(
                        (entry): entry is [string, string] => typeof entry[1] === 'string'
                    )
                ).toString()
                redirect(`/events/${current.slug}${qs ? `?${qs}` : ''}`)
            }
        }
    }

    if (!event) notFound()

    // The organizer's storefront link, resolved ONCE.
    //
    // Every one of these used to be a hardcoded `${organizer.slug}.hanghut.com`,
    // which ignored a verified custom domain entirely -- so an event page on
    // tickets.conyomanila.com still pointed its own header back at us. Seven of
    // the nine call sites also only guarded on `event.organizer`, not on
    // `.slug`, so a slugless partner rendered href="https://undefined.hanghut.com".
    // Falling back to the platform origin keeps that case a working link.
    const orgHref = storefrontUrl(event.organizer) ?? platformOrigin()

    // Canonicalise: a UUID link still resolves (they are in sent emails, printed
    // QR codes, the sitemap and referral redirects, so they must never break) but
    // the visitor lands on the readable address. The query string is preserved so
    // invite tokens and ?ref= attribution survive the hop. Skipped for the owner's
    // design-preview iframe, which addresses the event by id on purpose.
    if (isUuid(id) && event.slug && !isPreview) {
        const qs = new URLSearchParams(
            Object.entries(sp).filter(
                (entry): entry is [string, string] => typeof entry[1] === 'string'
            )
        ).toString()
        redirect(`/events/${event.slug}${qs ? `?${qs}` : ''}`)
    }

    // ── Viewer-dependent state (venue, subscriber, tickets) ─────────────────
    // Resolve the viewer ONCE, then run every per-viewer lookup in parallel.
    // (Previously this made two separate auth.getUser() round-trips and ran the
    //  ticket / registration / RPC queries sequentially — the main cause of slow
    //  logged-in loads.)
    let venueVisible = !event.hide_venue_until_registered
    let subscriberDiscount: {
        has_discount: boolean
        discount_type?: 'fixed_price' | 'percentage'
        discount_value?: number
        original_price?: number
        discounted_price?: number
        max_tickets?: number
    } | null = null
    let isActiveSubscriber = false
    let isLoggedIn = false
    let viewerEmail: string | null = null
    let approvedRegistrationId: string | null = null
    let viewerHasTicket = false
    let viewerTicketToken: string | null = null

    // Seat-map presence is viewer-independent — kick it off now so it overlaps
    // the auth work below instead of running strictly after it.
    // NOTE: every query below keys off `event.id`, NOT the `id` route param — that param
    // is whatever was in the URL, which is a SLUG on every canonical event link. Passing it
    // to a uuid column throws 22P02 ("invalid input syntax for type uuid: beyond-the-aswang")
    // and the lookup silently returns nothing.
    const seatMapPromise = createPublicClient()
        .from('event_seat_maps')
        .select('id')
        .eq('event_id', event.id)
        .maybeSingle()
        .then(r => !!r.data, () => false)
    // Multi-night seated events (event_occurrences). Started alongside the seat
    // map lookup; for every other event it is one empty indexed read and the
    // seat button gets no night step.
    const nightsPromise = loadEventNights(createPublicClient(), event.id)

    try {
        const authClient = await createClient()
        const { data: { user } } = await authClient.auth.getUser()
        isLoggedIn = !!user
        viewerEmail = user?.email ?? null
        if (user) {
            const admin = createAdminClient()
            const [regRes, tkRes, discountRes, subRes] = await Promise.all([
                // A returning registrant skips the question step.
                //
                // This used to run only on approval or invite-only events, which
                // is 7 of 482 — so on every ordinary ticketed event a signed-in
                // registrant on a new device was asked everything again. The
                // condition is gone; the guard that replaces it is below, where
                // viewerHasTicket is already known.
                admin.from('event_registrations')
                    .select('id')
                    .eq('event_id', event.id)
                    .eq('user_id', user.id)
                    .in('status', ['approved', 'auto_approved'])
                    .order('created_at', { ascending: false })
                    .limit(1)
                    .maybeSingle(),
                // Held ticket → drives both "You're going" AND venue reveal
                // (a confirmed ticket is exactly the venue-gating condition, so
                //  this single query covers both — no separate venue lookup).
                admin.from('tickets')
                    .select('id, purchase_intents(access_token)')
                    .eq('event_id', event.id)
                    .eq('user_id', user.id)
                    .in('status', ['valid', 'used', 'approved'])
                    .order('created_at', { ascending: false })
                    .limit(1)
                    .maybeSingle(),
                // Subscriber discount + active flag (only when there's an organizer).
                event.organizer?.id
                    ? authClient.rpc('get_subscriber_event_discount', { p_event_id: event.id })
                    : Promise.resolve({ data: null }),
                event.organizer?.id
                    ? authClient.rpc('is_active_subscriber', { p_partner_id: event.organizer.id })
                    : Promise.resolve({ data: null }),
            ])

            const tk = tkRes.data as any
            // Hold the resume back from anyone who ALREADY holds a ticket.
            //
            // On an approval event that case could not arise — one ticket per
            // person is enforced in submit_event_request. Off that gate it
            // arises constantly: a repeat buyer coming back for a second ticket
            // would have had the question step skipped and their answers
            // attached to the finished first order, where the organizer would
            // never see them. The ticket is the signal, and it is already being
            // fetched alongside this, so no extra query pays for it.
            approvedRegistrationId = tk ? null : ((regRes.data as any)?.id ?? null)
            if (tk) {
                viewerHasTicket = true
                viewerTicketToken = tk.purchase_intents?.access_token ?? null
                venueVisible = true
            }
            if ((discountRes.data as any)?.has_discount) subscriberDiscount = discountRes.data as any
            if ((subRes.data as any) === true) isActiveSubscriber = true
        }
    } catch {
        // Non-blocking — anonymous or auth failure keeps public defaults.
    }

    // ── Invite-only resolution ──────────────────────────────────────────────
    // Private events resolve the viewer's invite status from the ?invite=token
    // link OR the logged-in user's email on the allowlist. Drives the gate below.
    // inviteState: 'public' (not private) | 'pending' (invited, awaiting response)
    //            | 'accepted' | 'declined' | 'uninvited'
    let inviteState: 'public' | 'pending' | 'accepted' | 'declined' | 'uninvited' = 'public'
    let inviteTokenForResponse: string | null = null
    let inviteeName: string | null = null
    if (event.invite_only) {
        inviteState = 'uninvited'
        try {
            if (inviteToken) {
                const inv = await getEventInviteByToken(inviteToken)
                // String compare against the ROUTE PARAM was never true on a slug URL, so a
                // valid invite token silently read as "uninvited" on every canonical link.
                if (inv && inv.event_id === event.id) {
                    inviteState = inv.status === 'accepted' ? 'accepted' : inv.status === 'declined' ? 'declined' : 'pending'
                    inviteTokenForResponse = inviteToken
                    inviteeName = inv.name
                }
            }
            // Fall back to the logged-in email if the token didn't resolve a match
            if (inviteState === 'uninvited' && viewerEmail) {
                const admin = createAdminClient()
                const { data: inv } = await admin
                    .from('event_invites')
                    .select('token, name, status')
                    .eq('event_id', event.id)
                    .eq('email', viewerEmail.toLowerCase())
                    .maybeSingle()
                if (inv) {
                    inviteState = inv.status === 'accepted' ? 'accepted' : inv.status === 'declined' ? 'declined' : 'pending'
                    inviteTokenForResponse = inv.token
                    inviteeName = inv.name
                }
            }
        } catch {
            // Non-blocking — fail closed to 'uninvited' (request-to-join wall)
        }
    }

    // ── Presale resolution ──────────────────────────────────────────────────
    //
    // Resolved HERE, on the server, for the same reason isEventSalesClosed is:
    // a `new Date()` comparison inside the client component is a hydration
    // mismatch waiting for the second the clock ticks between server render
    // and hydration.
    //
    // ⚠ THIS IS NOT THE GATE. check_presale_access inside create-purchase-intent
    // decides who may actually buy. Everything below only picks which card the
    // buyer is shown. If the two ever disagree the till wins — which is the
    // right way round, and the opposite of subscriber_early_access_hours a few
    // lines down, which is enforced in this file and nowhere else.
    let presaleState: 'before' | 'presale' | 'public' | null = null
    let onPresaleList = false
    let presaleListClosed = false
    if (event.presale_starts_at) {
        const nowMs = Date.now()
        const presaleMs = new Date(event.presale_starts_at).getTime()
        const publicMs = event.public_sale_starts_at
            ? new Date(event.public_sale_starts_at).getTime() : null
        presaleState = Number.isNaN(presaleMs) ? null
            : nowMs < presaleMs ? 'before'
            : (publicMs !== null && !Number.isNaN(publicMs) && nowMs >= publicMs) ? 'public'
            : 'presale'

        const closesMs = event.presale_registration_closes_at
            ? new Date(event.presale_registration_closes_at).getTime() : null
        presaleListClosed = closesMs !== null && !Number.isNaN(closesMs) && nowMs >= closesMs

        if (presaleState !== null && presaleState !== 'public') {
            // is_on_presale_list, not a second copy of the matching rule written
            // here in TypeScript. check_presale_access calls the same function,
            // so the page and the till cannot disagree about who is on the list.
            // It cannot be check_presale_access itself: that returns
            // "not on sale yet" for everybody before the presale opens, which is
            // exactly the state where this page most needs to tell a member
            // from a stranger.
            try {
                const { data } = await createAdminClient().rpc('is_on_presale_list', {
                    p_event_id: event.id,
                    // Email alone is enough for a signed-in viewer: the
                    // function's third match arm compares the account's own
                    // users.email, so passing the uuid as well would add
                    // nothing. The uuid is not in scope out here anyway.
                    p_user_id: null,
                    p_email: viewerEmail,
                    p_access_token: sp.pt ?? null,
                })
                onPresaleList = data === true
            } catch {
                // Fail to "not on the list": the worst outcome is showing a
                // member the pre-register card, and submit_event_request reuses
                // their existing row rather than duplicating it. Claiming
                // somebody is on a list they are not is the worse mistake.
            }
        }
    }

    // Mirrors the same test inside RegistrationGate. Needed out here because the
    // SEATED branch has to decide whether to open the map at all — and opening
    // it to someone who cannot buy lets them hold seats in front of someone who
    // can. Kept to one expression so the two cannot drift.
    const presaleBlocked = presaleState === 'before'
        || (presaleState === 'presale' && !onPresaleList)

    // Early access window check
    const earlyAccessHours: number | null = event.subscriber_early_access_hours ?? null
    const isSubscriberOnly: boolean = event.is_subscriber_only ?? false
    const now = new Date()
    const eventStart = new Date(event.start_datetime)
    const publicSaleOpen = earlyAccessHours
        ? new Date(eventStart.getTime() - earlyAccessHours * 60 * 60 * 1000)
        : null
    const inEarlyAccessWindow = publicSaleOpen !== null && now < publicSaleOpen
    // Subscribers can always buy if in early access window; non-subscribers wait
    const ticketingBlocked =
        (isSubscriberOnly && !isActiveSubscriber) ||
        (inEarlyAccessWindow && !isActiveSubscriber)

    // Seated event check — resolved from the promise kicked off above so it
    // overlaps the auth work instead of running after it.
    const hasSeatMap = await seatMapPromise
    const seatNights = await nightsPromise

    // ── What "sold out" means ────────────────────────────────────────────
    //
    // Inventory lives in TWO places and they do not sync. The Tickets tab
    // writes ticket_tiers.quantity_total; the Edit Details tab writes
    // events.capacity; neither action touches the other table. On prod they
    // disagree for 20% of live events, in both directions.
    //
    // create-purchase-intent does not read events.capacity at all -- it gates
    // on the tier. So capacity was acting as a silent second ceiling on the
    // BUY BUTTON while the tier governed the actual sale, and whichever
    // happened to be lower won.
    //
    // Back to the Garden was the live example: capacity 1,500, tiers 3,000,
    // 1,244 sold. At ~94 tickets a day it was about three days from showing
    // "Sold Out" with 1,758 tickets still sellable, and nothing in the
    // organizer's Tickets tab would have explained why.
    //
    // So when an event has tiers on sale, the TIERS are the authority and
    // capacity is not consulted. Events with no tiers on sale keep the old
    // capacity behaviour exactly -- that is the legacy/simple path, and
    // changing it here would alter pre-sale and RSVP events that have nothing
    // to do with this bug.
    const activeTiers = event.ticket_tiers?.filter((t: any) => isTierOnSale(t)) || []

    let isSoldOut: boolean
    if (activeTiers.length > 0) {
        isSoldOut = !activeTiers.some(
            (t: any) => Number(t.quantity_total ?? 0) - Number(t.quantity_sold ?? 0) > 0
        )
    } else {
        isSoldOut = (event.capacity - event.tickets_sold) <= 0
    }

    // The event-level cutoff closes the buy path the same way a sold-out event
    // does — folded into isSoldOut because that flag is already threaded to
    // every buy surface and means exactly "cannot buy". The wording is handled
    // separately below: "Sold Out" would be a lie when there are tickets left
    // and the clock simply ran out.
    const eventSalesClosed = isEventSalesClosed(event)
    if (eventSalesClosed) isSoldOut = true

    // ── Mixed ticketing (GA by quantity + seat-mapped tiers), opt-in ──────
    // Gated on seating_type === 'mixed' so every event that exists today takes
    // the exact branches it takes now. A null tierModes (no service-role key,
    // RPC missing, query failed) also falls back to today's rendering: the one
    // thing we must never do is guess a tier is GA and put a seated tier behind
    // a quantity picker.
    const isMixed = hasSeatMap && isMixedSeating(event as { seating_type?: string | null })
    const tierModes = isMixed ? await getEventTierModes(event.id) : null
    const mixedRemaining = (t: any) =>
        Math.max(Number(t.quantity_total ?? 0) - Number(t.quantity_sold ?? 0), 0)
    const gaTiersOnSale = tierModes
        ? activeTiers.filter((t: any) => tierModes.get(t.id) === 'ga')
        : []
    // Everything the picker sells: seat-mapped tiers AND any GA zone (a
    // seatless section with a tier), which the picker already handles by
    // quantity. Both stay out of the page's quantity list.
    const seatedTiersOnSale = tierModes
        ? activeTiers.filter((t: any) => isMapOwned(tierModes.get(t.id)))
        : []
    // Each half opens on its OWN inventory: GA selling out must not close the
    // seat map, and a full house must not hide remaining GA.
    const gaGroupOpen = gaTiersOnSale.some((t: any) => mixedRemaining(t) > 0)
    const seatedGroupOpen = seatedTiersOnSale.some((t: any) => mixedRemaining(t) > 0)
    const renderMixed = !!tierModes && !eventSalesClosed && (gaGroupOpen || seatedGroupOpen)

    // RSVP mode — free events where the organizer opted into a one-tap RSVP instead
    // of the ticket/quantity/checkout flow. Only valid when the event is actually free.
    // A tiered event with every tier locked is closed, not "free at the event
    // price" — the gate renders its own not-on-sale state for that case.
    const hasAnyTier = (event.ticket_tiers?.length ?? 0) > 0
    const isFreeEvent = activeTiers.length > 0
        ? activeTiers.every((t: any) => Number(t.price) === 0)
        : !hasAnyTier && Number(event.ticket_price) === 0
    /** The lowest price a buyer can actually pay.
     *
     *  When an event has tiers, the tiers ARE the price list and
     *  `events.ticket_price` is a legacy scalar organizers set once and rarely
     *  revisit. Reading it directly advertises a price nobody can buy: Hex Fest
     *  showed "Starting at P150" while its cheapest tier was P699.
     *
     *  The JSON-LD block further down already computed this correctly, so
     *  search engines had the right number while the page on screen did not.
     *  Same shape as isFreeEvent above: tiers win, scalar is the fallback for a
     *  genuinely tier-less event. */
    const startingPrice = activeTiers.length > 0
        ? Math.min(...activeTiers.map((t: any) => Number(t.price) || 0))
        : Number(event.ticket_price) || 0

    const rsvpMode = !!event.rsvp_enabled && isFreeEvent
    // rsvp_button_label started life as an RSVP-only field. It is now the
    // organizer's CTA label for ANY internally-ticketed event -- a running
    // organizer wanted "Secure your spot!" on a paid race, which the old
    // free-RSVP-only gate made unreachable. The column keeps its name because
    // renaming it would break every event already using it.
    const customCtaLabel = (event.rsvp_button_label || '').trim()
    const rsvpLabel = customCtaLabel || 'RSVP'
    /** What the buy/reserve button says. Sold-out wording always wins. */
    const ctaLabel = eventSalesClosed
        ? 'Sales closed'
        : rsvpMode
            ? (isSoldOut ? 'Event full' : rsvpLabel)
            : (isSoldOut ? 'Sold Out' : (customCtaLabel || 'Get Tickets'))

    // External ticketing redirect URL (edge function handles click tracking + 302 redirect)
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
    const externalRedirectUrl = event.is_external
        ? `${supabaseUrl}/functions/v1/redirect-to-external?event_id=${event.id}`
        : undefined
    const eventDate = new Date(event.start_datetime)

    // Theme Logic
    const themeStyle = event.theme_color ? {
        '--primary': hexToHsl(event.theme_color),
        '--ring': hexToHsl(event.theme_color),
    } as React.CSSProperties : undefined;

    // Layout Config
    const defaultOrder = ["hero", "title", "details", "about", "lineup", "schedule", "gallery", "organizer", "faq", "sponsors", "tickets"]
    let layoutOrder: string[] = event.layout_config?.order || defaultOrder
    // Events saved before lineup/schedule/faq/sponsors existed have orders without
    // them — merge missing ids in (before tickets) so their content can render.
    {
        const missing = ['lineup', 'schedule', 'faq', 'sponsors'].filter(s => !layoutOrder.includes(s))
        if (missing.length) {
            layoutOrder = [...layoutOrder]
            const ti = layoutOrder.indexOf('tickets')
            layoutOrder.splice(ti === -1 ? layoutOrder.length : ti, 0, ...missing)
        }
    }
    const hiddenSections = new Set(event.layout_config?.hidden || [])
    const rawVideoPosition = event.layout_config?.video_position || 'center 50%'

    // New style config. In the Design-tab preview iframe (isPreview) the organizer's
    // UNSAVED structural picks arrive as URL params — so layout/bg/fonts preview live
    // (a reload, since these are server-rendered) without needing to Save first. A
    // param wins over the saved value; absent → saved value. `?? ` keeps `''`-safe.
    const ov = <T,>(v: T | undefined, saved: T): T => (isPreview && v !== undefined ? v : saved)
    const bgStyle: BgStyle = ov(sp.hh_bg as BgStyle | undefined, event.layout_config?.bg_style || 'default')
    const pageLayout: 'default' | 'poster' | 'minimal' | 'broadside' | 'editorial' | 'cinematic' | 'boutique' | 'stack' | 'split' | 'marquee' | 'stub' | 'billboard' =
        ov(sp.hh_layout as any, event.layout_config?.page_layout || 'default')
    // Art-directed theme: restyles cards/badges/buttons/headers via injected CSS
    const pageTheme: string = ov(sp.hh_theme, event.layout_config?.theme || 'classic')
    const themeCss = getEventThemeCss(pageTheme)
    // Layout "bones" CSS — reshapes the shared body sections to match the chosen
    // skeleton (see event-layouts.ts). Injected AFTER themeCss so structure wins.
    const layoutCss = getEventLayoutCss(pageLayout)
    // Partner/admin custom CSS skin (HelixPay-style). Scoped-by-convention under
    // [data-hh-theme]; sanitized so it can't break out of the <style> tag.
    const customCss = sanitizeCustomCss(event.layout_config?.custom_css)
    /**
     * The long-copy panel's own ground.
     *
     * It was hardcoded `bg-background` — a white slab dropped between a dark
     * hero and a dark footer on every dark page, which is not a design choice
     * anybody made. 'auto' keeps the panel in step with the page: dark when the
     * page has a dark ground, light otherwise. 'light' preserves the old look
     * for anyone who wants it, 'dark' forces it the other way.
     */
    const contentPanel: 'auto' | 'light' | 'dark' =
        ov(sp.hh_panel as 'auto' | 'light' | 'dark' | undefined, event.layout_config?.content_panel || 'auto')

    const showCountdown = ov(sp.hh_cd !== undefined ? sp.hh_cd === '1' : undefined, event.layout_config?.show_countdown ?? false)
    const countdownLabel = event.layout_config?.countdown_label || 'Event starts in'
    const showSocialProof = ov(sp.hh_sp !== undefined ? sp.hh_sp === '1' : undefined, event.layout_config?.show_social_proof ?? false)
    // bg image: the form always sends hh_bgimg (empty = intentionally cleared), so
    // key-presence — not truthiness — decides whether to use the preview value.
    const bgImageUrl: string | undefined = isPreview && sp.hh_bgimg !== undefined
        ? (sp.hh_bgimg || undefined)
        : (event.layout_config?.bg_image_url || undefined)

    // Font config
    const fontHeading: string = ov(sp.hh_fh, event.layout_config?.font_heading || 'inter')
    const fontBody: string = ov(sp.hh_fb, event.layout_config?.font_body || 'inter')
    const headingFont = resolveFont(fontHeading)
    const bodyFont    = resolveFont(fontBody)
    // Font sheets the ORGANIZER's custom CSS asks for, on top of the ones their
    // font picker chose. sanitizeCustomCss strips @import outright, so without
    // this an imported font would load while they designed and then silently
    // vanish on the live page -- which is how Axiom's "BLOOD & GLAM" shipped in
    // a fallback serif instead of Cinzel Decorative.
    const customCssFontUrls = extractCustomCssFontUrls(event.layout_config?.custom_css)
    const googleFontUrls = [...new Set([headingFont.url, bodyFont.url, ...customCssFontUrls].filter(Boolean))]

    // In the design preview, the bridge removes font links whose @import the
    // organizer has just deleted. Tag ONLY the ones custom CSS introduced: a URL
    // the font picker also uses has to survive, or dropping an @import would
    // strip the picked font along with it.
    const pickerFontUrls = new Set([headingFont.url, bodyFont.url].filter(Boolean))
    const customOnlyFontUrls = new Set(customCssFontUrls.filter(u => !pickerFontUrls.has(u)))

    // A multi-day run has to say so on every layout — an "Aug 29 – 30" market that
    // renders as "Aug 29" sends people home a day early. Computed once here; each
    // layout below picks the density it has room for.
    const isMultiDay   = isMultiDayEvent(event.start_datetime, event.end_datetime)
    const dayCount     = eventDayCount(event.start_datetime, event.end_datetime)
    const showDays     = showsDayCount(event.start_datetime, event.end_datetime)
    const whenLong     = formatEventDateWithEnd(event.start_datetime, event.end_datetime)
    const whenFull     = formatEventDateTimeWithEnd(event.start_datetime, event.end_datetime)
    const whenCompact  = formatEventDayRange(event.start_datetime, event.end_datetime, 'short')

    // Color overrides
    const textColor: string  = event.layout_config?.text_color  || ''
    const headingColor: string = event.layout_config?.heading_color || ''
    // Whether a dark bg is active — drives glass card mode and light text.
    //
    // This used to be `bgStyle !== 'default'`, which held only while every
    // non-default background happened to be dark. 'paper' is a LIGHT ground, so
    // the set is now explicit: getting this wrong paints white text on cream.
    const DARK_BG_STYLES = new Set<string>([
        'particles', 'gradient-mesh', 'noise', 'parallax', 'cover-blur', 'custom-image',
        'cover-full', 'spotlight',
    ])
    const isDarkBg = DARK_BG_STYLES.has(bgStyle)

    // Layouts that paint their own dark ground whatever the background style.
    const FORCE_DARK_LAYOUTS = new Set<string>(['marquee', 'billboard'])

    // Whether the shared BODY sections land on something dark — which is not the
    // same question as whether the page has a dark background. marquee and stub
    // both sit on a dark ground but drop their body onto a light panel of their
    // own, so they must NOT get the dark text rules; these three put the body
    // straight onto the ground, so they must. The other branches (poster,
    // cinematic, …) pin their own colours and are left alone.
    const DARK_BODY_LAYOUTS = new Set<string>(['stack', 'split', 'billboard'])
    const onDarkBody =
        (isDarkBg || FORCE_DARK_LAYOUTS.has(pageLayout)) && DARK_BODY_LAYOUTS.has(pageLayout)

    /** Does the page have a dark ground anywhere? Separate from onDarkBody,
     *  which asks the narrower question of whether the BODY sits on it. */
    const pageHasDarkGround = isDarkBg || FORCE_DARK_LAYOUTS.has(pageLayout)

    /**
     * Perceived lightness of a hex colour, 0–1.
     *
     * Needed because several layouts deliberately have TWO grounds — a dark
     * poster hero and a light panel for long copy ([data-hh-surface="light"]) —
     * while the organizer gets ONE text colour. Black made the hero title
     * disappear; white made the description disappear. No single value can
     * satisfy both, so the pick is applied to the surface it actually suits and
     * the opposite surface falls back to a readable default.
     */
    const luminance = (hex: string): number => {
        const h = hex.replace('#', '')
        const full = h.length === 3 ? h.split('').map(c => c + c).join('') : h
        if (full.length !== 6) return 0.5
        const [r, g, b] = [0, 2, 4].map(i => parseInt(full.slice(i, i + 2), 16) / 255)
        const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
        return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
    }
    const textIsLight = textColor ? luminance(textColor) > 0.4 : null
    const headingIsLight = headingColor ? luminance(headingColor) > 0.4 : null

    // A text colour set only as `color` on the root reaches nothing: every element
    // carrying a Tailwind colour class (text-foreground, text-muted-foreground, …)
    // beats an INHERITED value no matter the specificity. So map the pick onto the
    // design TOKENS those classes paint from — then the whole page follows.
    const textHsl = textColor ? hexToHsl(textColor) : null
    /** Recessive companion for --muted-foreground: pushes lightness toward mid so
     *  secondary text still reads as secondary, whichever way the pick leans. */
    const softenHsl = (hsl: string) => {
        const m = /^([\d.]+) ([\d.]+)% ([\d.]+)%$/.exec(hsl)
        if (!m) return hsl
        const l = parseFloat(m[3])
        return `${m[1]} ${m[2]}% ${(l > 50 ? Math.max(0, l - 24) : Math.min(100, l + 24)).toFixed(1)}%`
    }

    /**
     * The organizer's colour picks, routed per surface.
     *
     * One picker, two grounds: a pick that reads on the dark hero is invisible
     * on the light copy panel and vice versa — which is exactly what an
     * organizer hits when black kills the title and white kills the
     * description. So the pick lands on the ground whose lightness it suits,
     * and the other ground keeps a readable default. A page with no dark ground
     * has only one surface, so the pick simply applies everywhere.
     */
    const organizerColorCss = (() => {
        const SAFE_ON_DARK = '#f1f5f9'
        const SAFE_ON_LIGHT = 'hsl(var(--foreground))'
        const parts: string[] = []

        if (textColor) {
            const base = (!pageHasDarkGround || textIsLight) ? 'var(--hh-text)' : SAFE_ON_DARK
            const onLight = textIsLight ? SAFE_ON_LIGHT : 'var(--hh-text)'
            const soft = (c: string) =>
                c.startsWith('hsl(') ? 'hsl(var(--muted-foreground))' : `color-mix(in srgb,${c} 70%,transparent)`
            parts.push(
                `[data-hh-event]{color:${base}}`,
                `[data-hh-event] .text-foreground{color:${base}}`,
                `[data-hh-event] .text-muted-foreground{color:${soft(base)}}`,
                // The light copy panel is its own surface and wins on specificity.
                `[data-hh-event] [data-hh-surface="light"],[data-hh-event] [data-hh-surface="light"] .text-foreground{color:${onLight}}`,
                `[data-hh-event] [data-hh-surface="light"] .text-muted-foreground{color:${soft(onLight)}}`,
            )
        }

        if (headingColor) {
            const base = (!pageHasDarkGround || headingIsLight) ? 'var(--hh-heading)' : '#ffffff'
            const onLight = headingIsLight ? SAFE_ON_LIGHT : 'var(--hh-heading)'
            const h = (scope: string) =>
                ['h1', 'h2', 'h3', 'h4'].map(t => `${scope} ${t}`).join(',')
            parts.push(
                `${h('[data-hh-event]')}{color:${base}!important}`,
                `${h('[data-hh-event] [data-hh-surface="light"]')}{color:${onLight}!important}`,
            )
        }

        return parts.join('')
    })()

    const panelIsLight = contentPanel === 'light' || (contentPanel === 'auto' && !pageHasDarkGround)

    /** Markup for whichever panel we landed on. `data-hh-surface` is what the
     *  colour rules key off, so the attribute and the paint must always agree. */
    const panelProps = panelIsLight
        ? {
            'data-hh-surface': 'light' as const,
            className: 'relative z-20 bg-background text-foreground rounded-t-3xl shadow-2xl',
        }
        : {
            'data-hh-surface': 'dark' as const,
            className: 'relative z-20 rounded-t-3xl shadow-2xl bg-black/45 supports-[backdrop-filter]:bg-black/30 backdrop-blur-2xl border-t border-white/10',
        }

    /**
     * A dark panel cannot rely on the page-level dark rules: those are emitted
     * only for layouts whose whole body sits on the ground (onDarkBody), and
     * the layouts that HAVE this panel are precisely the ones excluded from
     * that. So the dark panel carries its own legibility rules.
     */
    const panelCss = panelIsLight ? '' : `
[data-hh-event] [data-hh-surface="dark"]{color:#f1f5f9}
[data-hh-event] [data-hh-surface="dark"] .text-foreground{color:rgba(248,250,252,0.92)}
[data-hh-event] [data-hh-surface="dark"] .text-muted-foreground{color:rgba(203,213,225,0.78)}
[data-hh-event] [data-hh-surface="dark"] [class*=prose] p,[data-hh-event] [data-hh-surface="dark"] [class*=prose] li{color:rgba(226,232,240,0.9)}
[data-hh-event] [data-hh-surface="dark"] [class*=prose] h1,[data-hh-event] [data-hh-surface="dark"] [class*=prose] h2,[data-hh-event] [data-hh-surface="dark"] [class*=prose] h3,[data-hh-event] [data-hh-surface="dark"] [class*=prose] h4,[data-hh-event] [data-hh-surface="dark"] [class*=prose] strong{color:#f8fafc}
[data-hh-event] [data-hh-surface="dark"] [data-hh-card]{background:rgba(255,255,255,0.07);backdrop-filter:blur(18px);-webkit-backdrop-filter:blur(18px);border:1px solid rgba(255,255,255,0.14);color:#f1f5f9}
[data-hh-event] [data-hh-surface="dark"] .divide-y>*,[data-hh-event] [data-hh-surface="dark"] .border-b,[data-hh-event] [data-hh-surface="dark"] .border-t{border-color:rgba(255,255,255,0.12)}
/* Buttons and inputs paint their own light surface, so they keep real
   foreground ink — the invisible +/- icons all over again otherwise. */
[data-hh-event] [data-hh-surface="dark"] .bg-background,[data-hh-event] [data-hh-surface="dark"] input,[data-hh-event] [data-hh-surface="dark"] textarea,[data-hh-event] [data-hh-surface="dark"] select{color:hsl(var(--foreground))}
`

    const fontStyle = {
        ...themeStyle,
        '--font-heading': headingFont.css,
        '--font-body': bodyFont.css,
        '--hh-accent': event.theme_color || '#4E47DC',
        ...(textColor    ? { '--hh-text':    textColor }    : {}),
        ...(headingColor ? { '--hh-heading': headingColor } : {}),
        ...(textHsl ? {
            '--foreground': textHsl,
            '--card-foreground': textHsl,
            '--popover-foreground': textHsl,
            '--muted-foreground': softenHsl(textHsl),
        } : {}),
    } as React.CSSProperties

    // Fetch anonymised recent registrations for social proof ticker
    const recentNames: string[] = []
    if (showSocialProof) {
        try {
            const adminForProof = createAdminClient()
            const { data: regs } = await adminForProof
                .from('event_registrations')
                .select('guest_name, user_id, users!event_registrations_user_id_fkey(display_name)')
                .eq('event_id', event.id)
                .in('status', ['approved', 'auto_approved'])
                .order('created_at', { ascending: false })
                .limit(12)
            if (regs) {
                for (const reg of regs) {
                    const full: string =
                        reg.guest_name ||
                        (reg as any).users?.display_name ||
                        'Someone'
                    const parts = full.trim().split(' ')
                    const anonymised =
                        parts.length > 1
                            ? `${parts[0]} ${parts[parts.length - 1][0]}.`
                            : parts[0]
                    recentNames.push(anonymised)
                }
            }
        } catch {
            // non-fatal
        }
    }

    const { objectPosition, transform } = parseVideoFraming(rawVideoPosition)

    // --- Section Components ---

    const HeroSection = () => {
        const youtubeEmbed = event.video_url ? getYouTubeEmbedUrl(event.video_url) : null

        // When a visual bg style is chosen, the hero becomes an immersive header with
        // the event title + countdown overlaid. Video/image takes a back seat.
        if (bgStyle !== 'default') {
            return (
                <div className="relative w-full h-[65vh] min-h-[520px] overflow-hidden">
                    <EventPageBackground
                        bgStyle={bgStyle}
                        themeColor={event.theme_color || '#6366f1'}
                        coverImageUrl={event.cover_image_url || undefined}
                        bgImageUrl={bgImageUrl}
                        videoUrl={!youtubeEmbed ? (event.video_url || undefined) : undefined}
                        videoPosition={rawVideoPosition}
                    />
                    {/* Dark vignette at bottom so content reads cleanly below */}
                    <div className="absolute inset-0 bg-gradient-to-b from-transparent via-transparent to-background/80 pointer-events-none z-10" />
                    {/* Centered overlay content */}
                    <div className="absolute inset-0 flex flex-col items-center justify-center gap-5 text-center px-4 z-20">
                        <div className="flex gap-2 justify-center">
                            <span data-hh-badge className="bg-white/15 backdrop-blur-sm border border-white/25 text-white text-xs font-bold uppercase tracking-widest px-3 py-1 rounded-full">
                                {event.event_type || 'Event'}
                            </span>
                            {event.is_featured && (
                                <span data-hh-badge className="bg-yellow-400/90 text-yellow-900 text-xs font-bold uppercase tracking-widest px-3 py-1 rounded-full">
                                    Featured
                                </span>
                            )}
                        </div>
                        <h1 data-hh-title className="text-4xl md:text-6xl lg:text-7xl font-black text-white drop-shadow-2xl leading-[1.05] tracking-tight max-w-3xl">
                            {event.title}
                        </h1>
                        <div className="flex items-center gap-3 text-white/75 text-sm font-medium flex-wrap justify-center">
                            <span className="inline-flex items-center gap-1.5"><Calendar className="h-4 w-4" />{whenFull}</span>
                            {event.venue_name && (
                                <>
                                    <span className="w-1 h-1 rounded-full bg-white/40" />
                                    <span className="inline-flex items-center gap-1.5"><MapPin className="h-4 w-4" />{event.venue_name}</span>
                                </>
                            )}
                        </div>
                        {showCountdown && (
                            <EventCountdown targetDate={event.start_datetime} label={countdownLabel} />
                        )}
                        {showSocialProof && recentNames.length > 0 && (
                            <SocialProofTicker names={recentNames} />
                        )}
                    </div>
                </div>
            )
        }

        return (
            <div className="relative w-full h-[50vh] min-h-[400px] overflow-hidden bg-muted group">
                {youtubeEmbed ? (
                    <iframe
                        src={youtubeEmbed}
                        className="w-full h-full object-cover pointer-events-none origin-center"
                        style={{ objectPosition, transform }}
                        allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                        allowFullScreen
                        title="Hero Video"
                    />
                ) : event.video_url ? (
                    <video
                        src={event.video_url}
                        poster={event.cover_image_url}
                        className="w-full h-full object-cover origin-center"
                        style={{ objectPosition, transform }}
                        autoPlay
                        loop
                        muted
                        playsInline
                    />
                ) : event.cover_image_url ? (
                    <>
                        <Image
                            // Styling hook: lets a skin frame the poster (border,
                            // hard shadow, object-fit: contain to stop a portrait
                            // poster being cropped). [data-hh-event] img hits every
                            // image on the page including avatars, which is why a
                            // poster-specific hook is needed.
                            data-hh-poster
                            src={event.cover_image_url}
                            alt={event.title}
                            fill
                            sizes="100vw"
                            className="object-cover"
                            priority
                        />
                        <div className="absolute inset-0 bg-gradient-to-t from-background via-background/40 to-transparent" />
                    </>
                ) : (
                    <div className="w-full h-full bg-gradient-to-br from-primary/20 to-secondary/20 flex items-center justify-center">
                        <h1 className="text-4xl font-bold opacity-20">{event.title}</h1>
                    </div>
                )}
                {/* Countdown + social proof on default hero too, if enabled */}
                {(showCountdown || (showSocialProof && recentNames.length > 0)) && (
                    <div className="absolute bottom-8 left-0 right-0 flex flex-col items-center gap-3 z-10">
                        {showSocialProof && recentNames.length > 0 && (
                            <SocialProofTicker names={recentNames} />
                        )}
                        {showCountdown && (
                            <EventCountdown targetDate={event.start_datetime} label={countdownLabel} />
                        )}
                    </div>
                )}
            </div>
        )
    }



    const TitleSection = () => (
        <div className="space-y-4 py-8">
            <div className="flex gap-2 mb-2">
                <Badge data-hh-badge variant="secondary" className="bg-background/80 backdrop-blur-sm text-foreground border shadow-xs">
                    {event.event_type ? event.event_type.toUpperCase() : 'EVENT'}
                </Badge>
                {event.is_featured && <Badge data-hh-badge className="bg-yellow-500 text-white hover:bg-yellow-600">Featured</Badge>}
                {event.status === 'hidden' && (
                    <Badge variant="outline" className="border-purple-300 text-purple-600 bg-purple-50/80 backdrop-blur-sm">
                        🔒 Unlisted Event
                    </Badge>
                )}
            </div>
            <h1 className="text-4xl md:text-5xl font-extrabold tracking-tight leading-tight text-foreground drop-shadow-xs">
                {event.title}
            </h1>
        </div>
    )

    // Tinted and outlined, not white-with-a-shadow. On the light content panel a
    // `bg-card border-none shadow-xl` card is white on white — the shadow alone
    // does not separate it, which is how this read on the Inglisheros page. The
    // dark-background rule on [data-hh-card] has higher specificity than these
    // utilities, so glass-on-dark is unchanged.
    //
    // Rows stack rather than sitting side by side: this card now shares a row
    // with the About copy, and two columns inside a half-width column is too
    // cramped for a venue address.
    /** `wide` runs when/where as a two-up strip instead of a stacked column —
     *  used when the card sits at full page width rather than beside the copy. */
    const DetailsSection = ({ wide = false }: { wide?: boolean }) => (
        <Card
            data-hh-card
            className={`p-0 overflow-hidden border border-border/70 bg-muted/40 shadow-none ${
                wide ? 'mt-2 mb-0' : 'my-8'
            }`}
        >
            <div className={`grid grid-cols-1 divide-y ${
                wide ? 'sm:grid-cols-2 sm:divide-y-0 sm:divide-x' : ''
            }`}>
                <div className="p-6 flex items-start gap-4 hover:bg-muted/30 transition-colors">
                    <div className="p-3 bg-primary/10 rounded-2xl text-primary">
                        <Calendar className="h-6 w-6" />
                    </div>
                    <div>
                        <p className="font-semibold text-lg">
                            {whenLong}
                            {showDays && (
                                <span className="ml-2 align-middle inline-flex items-center rounded-full bg-primary/10 text-primary px-2 py-0.5 text-xs font-semibold">
                                    {dayCount} days
                                </span>
                            )}
                        </p>
                        <p className="text-muted-foreground">
                            {isMultiDay ? `Starts ${formatEventTime(event.start_datetime)}` : formatEventTime(event.start_datetime)}
                        </p>
                        <AddToCalendarButton
                            title={event.title}
                            startDatetime={event.start_datetime}
                            endDatetime={event.end_datetime}
                            location={event.is_online
                                ? 'Online event'
                                : event.venue_name ? `${event.venue_name}, ${event.address || ''} ${event.city || ''}`.trim() : event.city}
                            description={event.description}
                            eventId={event.id}
                        />
                    </div>
                </div>
                <div className="p-6 flex items-start gap-4 hover:bg-muted/30 transition-colors">
                    <div className="p-3 bg-primary/10 rounded-2xl text-primary">
                        {event.is_online ? <Globe className="h-6 w-6" /> : <MapPin className="h-6 w-6" />}
                    </div>
                    <div>
                        {event.is_online ? (
                            /* No address, no map link — an online event has neither, and
                               a Get Directions link to `null,null` is worse than nothing.
                               The joining link lives on the ticket, not here: this page is
                               public, so printing it would hand the room to anyone. */
                            <>
                                <p className="font-semibold text-lg">Online event</p>
                                {viewerHasTicket && viewerTicketToken ? (
                                    <a
                                        href={`/t/${viewerTicketToken}`}
                                        className="text-sm text-primary font-medium hover:underline mt-1 inline-block"
                                    >
                                        Open your ticket for the joining link
                                    </a>
                                ) : (
                                    <p className="text-muted-foreground text-sm mt-1">
                                        Joining details are sent to attendees.
                                    </p>
                                )}
                            </>
                        ) : venueVisible ? (
                            <>
                                <p className="font-semibold text-lg line-clamp-1">{event.venue_name}</p>
                                <p className="text-muted-foreground line-clamp-2">{event.address}, {event.city}</p>
                                <a
                                    href={`https://maps.google.com/?q=${event.latitude},${event.longitude}`}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="text-xs text-primary font-medium hover:underline mt-2 inline-block"
                                >
                                    Get Directions
                                </a>
                            </>
                        ) : (
                            <>
                                <p className="font-semibold text-lg">{event.city}</p>
                                <p className="text-muted-foreground text-sm mt-1 italic">📍 Venue revealed after registration</p>
                            </>
                        )}
                    </div>
                </div>
            </div>
        </Card>
    )

    /** `tight` trims the section's own padding for a short description, which
     *  otherwise sits in a box several times its own height. */
    const AboutSection = ({ tight = false }: { tight?: boolean }) => (
        <div className={`prose dark:prose-invert max-w-none ${tight ? 'pt-2 pb-1' : 'py-8'}`}>
            <h2 data-hh-section-title className={`text-2xl font-bold ${tight ? 'mb-2' : 'mb-4'}`}>About this Event</h2>
            {event.description_html ? (
                <div
                    dangerouslySetInnerHTML={{ __html: sanitize(event.description_html) }}
                    className="description-html"
                />
            ) : (
                <p className="whitespace-pre-wrap text-lg leading-relaxed text-muted-foreground">
                    {event.description || "No description provided."}
                </p>
            )}
        </div>
    )

    const OrganizerSection = () => (
        <div data-hh-card className="flex items-center gap-4 py-6 px-5 rounded-2xl border border-border/50 my-8">
            <div className="w-16 h-16 rounded-full bg-muted overflow-hidden shrink-0 border-2 border-background shadow-md">
                {event.organizer?.profile_photo_url ? (
                    <img src={event.organizer.profile_photo_url} alt="" className="w-full h-full object-cover" />
                ) : (
                    <div className="w-full h-full bg-primary/20 flex items-center justify-center text-primary font-bold">
                        {event.organizer?.business_name?.charAt(0)}
                    </div>
                )}
            </div>
            <div className="flex-1">
                <p className="text-sm text-muted-foreground mb-1">Organized by</p>
                <h3 className="text-xl font-bold flex items-center gap-2">
                    {event.organizer?.business_name}
                    {event.organizer?.verified && (
                        <ShieldCheck className="h-5 w-5 text-blue-500 fill-blue-500/10" />
                    )}
                </h3>
                {event.organizer?.slug && (
                    <a href={orgHref} className="text-sm text-primary hover:underline">
                        View Profile
                    </a>
                )}
                {/* The organizer's own number, shown only when they've opted in via
                    Settings → Contact Details. This slot used to print a single
                    hard-coded number on every event page, for every organizer. */}
                {event.organizer?.contact_number && event.organizer?.branding?.contact_display?.phone === true && (
                    <p className="text-sm text-muted-foreground flex items-center gap-1 mt-1">
                        <Phone className="h-3 w-3" />
                        <a href={`tel:${event.organizer.contact_number.replace(/[^\d+]/g, '')}`} className="hover:underline">
                            {event.organizer.contact_number}
                        </a>
                    </p>
                )}
            </div>
        </div>
    )

    const GallerySection = () => {
        const galleryImages = [
            ...(event.cover_image_url ? [event.cover_image_url] : []),
            ...(event.images || [])
        ]

        if (galleryImages.length === 0) return null
        return (
            <div className="py-8 border-t border-border/50">
                <EventGallery images={galleryImages} title={event.title} aspectRatio={3 / 4} />
            </div>
        )
    }

    const TicketsSection = () => {
        // Invite-only gate: invited-but-unresponded (or previously declined) sees
        // Accept/Decline before any registration/ticket UI. Accepted + public fall
        // through to the normal content below; 'uninvited' gets a request-to-join
        // notice prepended to the same flow (backend routes them to pending).
        if (event.invite_only && (inviteState === 'pending' || inviteState === 'declined') && inviteTokenForResponse) {
            return (
                <Card data-hh-card className="my-8 border-2 border-primary/10 shadow-lg overflow-hidden" id="tickets">
                    <div className="p-6 md:p-8">
                        <EventInviteResponse
                            token={inviteTokenForResponse}
                            organizerName={event.organizer?.business_name || 'the organizer'}
                            inviteeName={inviteeName}
                            initialStatus={inviteState === 'declined' ? 'declined' : 'invited'}
                        />
                    </div>
                </Card>
            )
        }
        return (
        <Card data-hh-card className="my-8 border-2 border-primary/10 shadow-lg overflow-hidden" id="tickets">
            <div className="bg-primary/5 p-6 border-b border-primary/10 flex flex-col md:flex-row justify-between items-center gap-4">
                <div className="flex items-center gap-3">
                    <div className={`p-2 rounded-lg ${event.is_external ? 'bg-blue-600 text-white' : 'bg-primary text-primary-foreground'}`}>
                        <Ticket className="h-6 w-6" />
                    </div>
                    <div>
                        <h2 data-hh-section-title className="text-2xl font-bold">
                            {event.is_external
                                ? `Get Tickets${event.external_provider_name ? ` on ${event.external_provider_name}` : ''}`
                                : ctaLabel}
                        </h2>
                        <p className="text-muted-foreground text-sm">
                            {event.is_external
                                ? 'Tickets sold by external provider'
                                : rsvpMode
                                    ? (isSoldOut ? 'This event is full' : 'Free event — reserve your spot')
                                    : (isSoldOut ? 'Tickets are no longer available' : 'Secure your spot now')}
                        </p>
                    </div>
                </div>
                {!rsvpMode && (
                    <div className="text-right">
                        <span className="block text-sm text-muted-foreground uppercase tracking-wider font-semibold">
                            {event.is_external ? 'From' : 'Starting at'}
                        </span>
                        <span className="text-3xl font-extrabold text-primary">
                            {startingPrice === 0 ? 'Free' : `₱${startingPrice.toLocaleString()}`}
                        </span>
                    </div>
                )}
            </div>
            <div className="p-8">
                {event.invite_only && inviteState === 'uninvited' && (
                    <div className="mb-6 rounded-xl border border-primary/20 bg-primary/5 p-4 flex items-start gap-3">
                        <ShieldCheck className="h-5 w-5 text-primary shrink-0 mt-0.5" />
                        <div>
                            <p className="text-sm font-semibold">This is a private event</p>
                            <p className="text-sm text-muted-foreground">
                                You&apos;re not on the guest list yet. You can request to join below —
                                the organizer will review and approve your request.
                            </p>
                        </div>
                    </div>
                )}
                {event.is_external ? (
                    <>
                        <a
                            href={externalRedirectUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="block"
                        >
                            <button className="w-full h-14 text-lg font-bold rounded-lg bg-blue-600 hover:bg-blue-700 text-white transition-colors flex items-center justify-center gap-2 shadow-md">
                                Get Tickets{event.external_provider_name ? ` on ${event.external_provider_name}` : ''}
                                <ExternalLink className="h-5 w-5" />
                            </button>
                        </a>
                        <p className="text-center text-xs text-muted-foreground mt-4">
                            You will be redirected to {event.external_provider_name || 'the ticketing provider'} to complete your purchase.
                        </p>
                    </>
                ) : ticketingBlocked ? (
                    <div className="flex flex-col items-center text-center gap-4 py-4">
                        {isSubscriberOnly && !isActiveSubscriber ? (
                            <>
                                <p className="font-semibold">Members only event</p>
                                <p className="text-sm text-muted-foreground">
                                    This event is exclusive to subscribers of {event.organizer?.business_name}.
                                </p>
                                {event.organizer?.slug && (
                                    <Link href={`/${event.organizer.slug}/membership`} className="inline-flex items-center gap-1.5 text-sm font-medium text-primary hover:underline">
                                        View membership options →
                                    </Link>
                                )}
                            </>
                        ) : inEarlyAccessWindow && !isActiveSubscriber ? (
                            <>
                                <p className="font-semibold">Early access for subscribers</p>
                                <p className="text-sm text-muted-foreground">
                                    Subscribers of {event.organizer?.business_name} get early access.
                                    Public sale opens{' '}
                                    <span className="font-medium text-foreground">
                                        {publicSaleOpen ? formatInManila(publicSaleOpen.toISOString(), { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : ''}
                                    </span>.
                                </p>
                                {event.organizer?.slug && (
                                    <Link href={`/${event.organizer.slug}/membership`} className="inline-flex items-center gap-1.5 text-sm font-medium text-primary hover:underline">
                                        Become a member for early access →
                                    </Link>
                                )}
                            </>
                        ) : null}
                    </div>
                ) : renderMixed ? (
                    /* Mixed event. GA tiers go through the existing registration
                       gate (questions, approval, invite-only and subscriber
                       pricing all intact); seat-mapped tiers go through the
                       existing picker. One order per tier -- unified mixed-cart
                       checkout is a separate project.

                       Only tiers get_event_tier_modes calls 'ga' are handed to
                       the quantity gate. That is the whole safety property here:
                       a seated tier in a quantity surface is the oversell and
                       ghost-ticket case the single-mode branch below exists to
                       prevent, and it stays prevented. */
                    <>
                        <MixedTicketPanel
                            seatedTiers={seatedTiersOnSale.map((t: any) => ({
                                id: t.id, name: t.name, price: t.price,
                            }))}
                            gaSlot={gaGroupOpen ? (
                                <RegistrationGate
                                    eventId={event.id}
                                    eventTitle={event.title}
                                    ticketPrice={event.ticket_price}
                                    minTickets={event.min_tickets_per_purchase}
                                    maxTickets={event.max_tickets_per_purchase}
                                    isSoldOut={false}
                                    tiers={gaTiersOnSale}
                                    presaleState={presaleState}
                                    presaleOpensAt={event.presale_starts_at ?? null}
                                    onPresaleList={onPresaleList}
                                    presaleListClosed={presaleListClosed}
                                    presaleToken={sp.pt ?? null}
                                    fullWidth
                                    subscriberDiscount={subscriberDiscount}
                                    questions={(event.registration_questions || []) as QuestionForForm[]}
                                    requireApproval={event.require_approval}
                                    inviteOnly={event.invite_only}
                                    themeColor={event.theme_color}
                                    dark={isDarkBg}
                                    pageTheme={pageTheme}
                                    initialApprovedRegistrationId={approvedRegistrationId}
                                    hasTicket={viewerHasTicket}
                                    ticketToken={viewerTicketToken}
                                    /* A mixed event sells paid reserved seats, so
                                       the one-tap RSVP path never applies. */
                                    rsvpMode={false}
                                    ctaLabel={customCtaLabel || undefined}
                                    tierDisplay={event.layout_config?.tiers}
                                    formLayout={event.layout_config?.registration?.layout}
                                    flowOrder={event.layout_config?.registration?.order}
                                />
                            ) : undefined}
                            seatSlot={seatedGroupOpen ? (
                                <SeatPickerLauncher
                                    eventId={event.id}
                                    fullWidth
                                    maxPerOrder={event.max_seats_per_order ?? undefined}
                                    legendTierIds={seatedTiersOnSale.map((t: any) => t.id)}
                                    nights={seatNights}
                                />
                            ) : undefined}
                        />
                        {!isLoggedIn && (
                            <LoginNudge
                                label="Have a HangHut account? Sign in for faster checkout"
                                className="mt-4"
                            />
                        )}
                        <p className="text-center text-xs text-muted-foreground mt-4 flex items-center justify-center gap-1">
                            <ShieldCheck className="h-3 w-3" /> Secure checkout powered by Xendit
                        </p>
                    </>
                ) : hasSeatMap ? (
                    /* Reserved-seating event: seat selection is the ONLY checkout path.
                       Quantity-based "Get Tickets" is intentionally disabled here — it would
                       sell against the same tier capacity without claiming a seat (oversell)
                       and issue tickets with no seat assignment (ghost tickets). */
                    <>
                        {isSoldOut ? (
                            <div className="text-center py-4 text-muted-foreground font-medium">
                                Tickets are no longer available
                            </div>
                        ) : presaleBlocked ? (
                            /* ⚠ THE MAP MUST NOT OPEN HERE.
                               Every tap on a seat map takes a real hold. A buyer
                               who cannot buy during a shut presale could still
                               lock seats for the whole hold window, in front of
                               the people who can — so the presale card replaces
                               the picker rather than sitting above it.
                               The organizer action refuses seated presales
                               outright for this same reason; this is the second
                               line, for a date set by any other route.
                               RegistrationGate is reused rather than a second
                               copy of the card: it owns the Pre-register modal
                               and the id-remembering a returning buyer needs. */
                            <RegistrationGate
                                eventId={event.id}
                                eventTitle={event.title}
                                ticketPrice={event.ticket_price}
                                isSoldOut={false}
                                tiers={event.ticket_tiers}
                                fullWidth
                                questions={(event.registration_questions || []) as QuestionForForm[]}
                                requireApproval={event.require_approval}
                                inviteOnly={event.invite_only}
                                themeColor={event.theme_color}
                                dark={isDarkBg}
                                pageTheme={pageTheme}
                                initialApprovedRegistrationId={approvedRegistrationId}
                                hasTicket={viewerHasTicket}
                                ticketToken={viewerTicketToken}
                                formLayout={event.layout_config?.registration?.layout}
                                presaleState={presaleState}
                                presaleOpensAt={event.presale_starts_at ?? null}
                                onPresaleList={onPresaleList}
                                presaleListClosed={presaleListClosed}
                                presaleToken={sp.pt ?? null}
                                /* If the card lets this buyer in on the device (an
                                   earlier pre-registration the server could not
                                   see), it opens the seat map, never a quantity
                                   checkout that would bounce straight back here. */
                                seatSlot={<SeatPickerLauncher eventId={event.id} fullWidth maxPerOrder={event.max_seats_per_order ?? undefined} nights={seatNights} />}
                            />
                        ) : (
                            <SeatPickerLauncher eventId={event.id} fullWidth maxPerOrder={event.max_seats_per_order ?? undefined} nights={seatNights} />
                        )}
                        {!isLoggedIn && (
                            <LoginNudge
                                label="Have a HangHut account? Sign in for faster checkout"
                                className="mt-4"
                            />
                        )}
                        <p className="text-center text-xs text-muted-foreground mt-4 flex items-center justify-center gap-1">
                            <ShieldCheck className="h-3 w-3" /> Secure checkout powered by Xendit
                        </p>
                        <p className="text-center text-xs text-muted-foreground mt-2 flex items-center justify-center gap-1">
                            <Phone className="h-3 w-3" /> Need help? Contact us at{' '}
                            <a href="tel:+639618478642" className="text-primary hover:underline font-medium">+63 961 847 8642</a>
                        </p>
                    </>
                ) : (
                    <>
                        <RegistrationGate
                            eventId={event.id}
                            eventTitle={event.title}
                            ticketPrice={event.ticket_price}
                            minTickets={event.min_tickets_per_purchase}
                            maxTickets={event.max_tickets_per_purchase}
                            isSoldOut={isSoldOut}
                            tiers={event.ticket_tiers}
                            presaleState={presaleState}
                            presaleOpensAt={event.presale_starts_at ?? null}
                            onPresaleList={onPresaleList}
                            presaleListClosed={presaleListClosed}
                            presaleToken={sp.pt ?? null}
                            fullWidth
                            subscriberDiscount={subscriberDiscount}
                            questions={(event.registration_questions || []) as QuestionForForm[]}
                            requireApproval={event.require_approval}
                            inviteOnly={event.invite_only}
                            themeColor={event.theme_color}
                            dark={isDarkBg}
                            pageTheme={pageTheme}
                            initialApprovedRegistrationId={approvedRegistrationId}
                            hasTicket={viewerHasTicket}
                            ticketToken={viewerTicketToken}
                            rsvpMode={rsvpMode}
                            rsvpLabel={rsvpLabel}
                            ctaLabel={customCtaLabel || undefined}
                            tierDisplay={event.layout_config?.tiers}
                            formLayout={event.layout_config?.registration?.layout}
                            flowOrder={event.layout_config?.registration?.order}
                        />
                        {!isLoggedIn && (
                            <LoginNudge
                                label="Have a HangHut account? Sign in for faster checkout"
                                className="mt-4"
                            />
                        )}
                        <p className="text-center text-xs text-muted-foreground mt-4 flex items-center justify-center gap-1">
                            <ShieldCheck className="h-3 w-3" /> Secure checkout powered by Xendit
                        </p>
                        <p className="text-center text-xs text-muted-foreground mt-2 flex items-center justify-center gap-1">
                            <Phone className="h-3 w-3" /> Need help? Contact us at{' '}
                            <a href="tel:+639618478642" className="text-primary hover:underline font-medium">+63 961 847 8642</a>
                        </p>
                    </>
                )}
            </div>
        </Card>
        )
    }

    // ── Rich content sections (lineup / schedule / FAQ / sponsors) ──
    // Content lives in layout_config.sections (jsonb); each section renders
    // only when the organizer has added entries.
    const sectionsContent = event.layout_config?.sections || {}

    const LineupSection = () => {
        const lineup: Array<{ name: string; role?: string; photo_url?: string }> = sectionsContent.lineup || []
        if (lineup.length === 0) return null
        return (
            <div className="py-8">
                <h2 data-hh-section-title className="text-2xl font-bold mb-6">Lineup</h2>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-4">
                    {lineup.map((artist, i) => (
                        <div data-hh-card key={`${artist.name}-${i}`} className="rounded-2xl border border-border/50 overflow-hidden text-center bg-card/50">
                            {artist.photo_url ? (
                                // eslint-disable-next-line @next/next/no-img-element
                                <img src={artist.photo_url} alt={artist.name} className="w-full aspect-square object-cover" />
                            ) : (
                                <div className="w-full aspect-square bg-primary/10 flex items-center justify-center text-4xl font-bold text-primary">
                                    {artist.name.charAt(0)}
                                </div>
                            )}
                            <div className="p-3">
                                <p className="font-bold leading-tight">{artist.name}</p>
                                {artist.role && <p className="text-xs text-muted-foreground mt-0.5">{artist.role}</p>}
                            </div>
                        </div>
                    ))}
                </div>
            </div>
        )
    }

    const ScheduleSection = () => {
        const schedule: Array<{ time: string; title: string; description?: string }> = sectionsContent.schedule || []
        if (schedule.length === 0) return null
        return (
            <div className="py-8">
                <h2 data-hh-section-title className="text-2xl font-bold mb-6">Schedule</h2>
                <div className="relative pl-6 space-y-6 before:absolute before:left-[5px] before:top-1 before:bottom-1 before:w-px before:bg-primary/30">
                    {schedule.map((item, i) => (
                        <div key={i} className="relative">
                            <span className="absolute -left-6 top-1.5 w-[11px] h-[11px] rounded-full bg-primary ring-4 ring-primary/15" />
                            <p className="text-sm font-semibold text-primary tabular-nums">{item.time}</p>
                            <p className="font-bold text-lg leading-snug">{item.title}</p>
                            {item.description && <p className="text-sm text-muted-foreground mt-0.5">{item.description}</p>}
                        </div>
                    ))}
                </div>
            </div>
        )
    }

    const FaqSection = () => {
        const faq: Array<{ q: string; a: string }> = sectionsContent.faq || []
        if (faq.length === 0) return null
        return (
            <div className="py-8">
                <h2 data-hh-section-title className="text-2xl font-bold mb-6">FAQ</h2>
                <div className="space-y-3">
                    {faq.map((item, i) => (
                        // Native details/summary — accordion with zero JS
                        <details data-hh-card key={i} className="group rounded-2xl border border-border/50 px-5 py-4 bg-card/50">
                            <summary className="font-semibold cursor-pointer list-none flex items-center justify-between gap-3 select-none">
                                {item.q}
                                <span className="text-primary transition-transform group-open:rotate-45 shrink-0 text-xl leading-none">+</span>
                            </summary>
                            <p className="text-sm text-muted-foreground mt-3 whitespace-pre-wrap">{item.a}</p>
                        </details>
                    ))}
                </div>
            </div>
        )
    }

    const SponsorsSection = () => {
        const sponsors: Array<{ name: string; logo_url?: string; url?: string }> = sectionsContent.sponsors || []
        if (sponsors.length === 0) return null
        return (
            <div className="py-8">
                <h2 data-hh-section-title className="text-2xl font-bold mb-6">Sponsors & Partners</h2>
                {/* Logos were h-10/12 (40–48px) at 70% opacity and read as
                    specks on the page; organizers asked for them bigger.
                    Full opacity too: sponsors paid to be seen. */}
                <div className="flex flex-wrap items-center gap-x-10 gap-y-8">
                    {sponsors.map((s, i) => {
                        const inner = s.logo_url ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img src={s.logo_url} alt={s.name} title={s.name} className="h-16 md:h-24 w-auto max-w-[200px] md:max-w-[260px] object-contain transition-transform hover:scale-105" />
                        ) : (
                            <span className="font-bold text-xl md:text-2xl text-muted-foreground hover:text-foreground transition-colors">{s.name}</span>
                        )
                        return s.url ? (
                            <a key={i} href={s.url} target="_blank" rel="noopener noreferrer">{inner}</a>
                        ) : (
                            <span key={i}>{inner}</span>
                        )
                    })}
                </div>
            </div>
        )
    }

    // Read-only pricing table for the page body — a scannable "menu" of every
    // tier (name · what's included · availability · price). Purpose-built for
    // events with many tiers, where the buy box would be a wall of cards. It
    // does NOT sell — the Ticket Selector remains the single checkout path. Opt-in:
    // only renders when the organizer adds 'pricing' to their section order.
    const PricingSection = () => {
        const cfg = event.layout_config?.tiers || {}
        const showRemaining: boolean = cfg.show_remaining ?? false
        const showSoldOut: boolean = cfg.show_sold_out ?? true
        const soldOutOf = (t: any) => Number(t.quantity_sold) >= Number(t.quantity_total)
        let list = (event.ticket_tiers || []).filter((t: any) => isTierOnSale(t))
        if (!showSoldOut) list = list.filter((t: any) => !soldOutOf(t))
        list = list.sort((a: any, b: any) => (a.sort_order || 0) - (b.sort_order || 0) || a.price - b.price)
        if (list.length === 0) return null
        const money = (n: number) => (Number(n) === 0 ? 'Free' : `₱${Number(n).toLocaleString()}`)
        return (
            <div className="py-8">
                <h2 data-hh-section-title className="text-2xl font-bold mb-6">Ticket Options</h2>
                <div data-hh-card className="overflow-hidden rounded-2xl border border-border/50 bg-card/50 divide-y divide-border/50">
                    {list.map((tier: any) => {
                        const tSoldOut = soldOutOf(tier)
                        const accent = tier.accent_color as string | undefined
                        const remaining = Math.max(Number(tier.quantity_total) - Number(tier.quantity_sold), 0)
                        const perks: string[] = Array.isArray(tier.perks) ? tier.perks : []
                        return (
                            <div key={tier.id} className={`flex flex-col sm:flex-row sm:items-start gap-2 sm:gap-6 p-4 sm:p-5 ${tSoldOut ? 'opacity-55' : ''}`}>
                                <div className="flex-1 min-w-0">
                                    <div className="flex items-center gap-2 flex-wrap">
                                        {accent && <span className="h-2.5 w-2.5 rounded-full shrink-0" style={{ backgroundColor: accent }} />}
                                        <span className="font-bold text-lg">{tier.name}</span>
                                        {/* Mixed events only: say which ticket types
                                            come with an assigned seat, so this table
                                            never reads as "all general admission". */}
                                        {tierModes && isMapOwned(tierModes.get(tier.id)) && (
                                            <span className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold text-muted-foreground">
                                                <Armchair className="h-2.5 w-2.5" /> Assigned seat
                                            </span>
                                        )}
                                        {tier.highlight && (
                                            <span className="inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-semibold text-white" style={{ backgroundColor: accent || 'var(--primary, #6366f1)' }}>
                                                {tier.badge_label || 'Featured'}
                                            </span>
                                        )}
                                        {!tier.highlight && tier.badge_label && (
                                            <span className="inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-semibold" style={accent ? { borderColor: accent, color: accent } : undefined}>
                                                {tier.badge_label}
                                            </span>
                                        )}
                                    </div>
                                    {tier.description && <p className="mt-1 text-sm text-muted-foreground">{tier.description}</p>}
                                    {perks.length > 0 && (
                                        <ul className="mt-2 grid gap-1 sm:grid-cols-2">
                                            {perks.map((perk, i) => (
                                                <li key={i} className="flex items-start gap-1.5 text-sm text-muted-foreground">
                                                    <span className="mt-1 h-1 w-1 rounded-full bg-current shrink-0" />{perk}
                                                </li>
                                            ))}
                                        </ul>
                                    )}
                                </div>
                                <div className="flex items-center justify-between sm:flex-col sm:items-end sm:text-right shrink-0">
                                    <span className="text-xl font-extrabold">{money(tier.price)}</span>
                                    {tSoldOut ? (
                                        <span className="text-xs font-semibold text-destructive">Sold out</span>
                                    ) : showRemaining && remaining <= 20 ? (
                                        <span className="text-xs font-medium text-amber-600">Only {remaining} left</span>
                                    ) : null}
                                </div>
                            </div>
                        )
                    })}
                </div>
                {showTickets && (
                    <a href="#tickets" className="mt-4 inline-flex items-center gap-1.5 text-sm font-semibold text-primary hover:underline">
                        Choose your tickets ↓
                    </a>
                )}
            </div>
        )
    }

    // Body sections that scroll-reveal (fade + lift into view once). Hero,
    // title, details and the ticket box are excluded — they're above the fold
    // or the primary CTA, where an entrance animation would just add latency.
    const REVEAL_SECTIONS = new Set(['about', 'lineup', 'schedule', 'faq', 'sponsors', 'pricing', 'gallery', 'organizer'])

    const renderSection = (sectionId: string, opts?: { wide?: boolean; tight?: boolean }) => {
        if (hiddenSections.has(sectionId)) return null

        const el = (() => {
            switch (sectionId) {
                case 'hero': return <HeroSection key="hero" />
                case 'title': return <TitleSection key="title" />
                case 'details': return <DetailsSection key="details" wide={opts?.wide} />
                case 'about': return <AboutSection key="about" tight={opts?.tight} />
                case 'lineup': return <LineupSection key="lineup" />
                case 'schedule': return <ScheduleSection key="schedule" />
                case 'faq': return <FaqSection key="faq" />
                case 'sponsors': return <SponsorsSection key="sponsors" />
                case 'pricing': return <PricingSection key="pricing" />
                case 'organizer': return <OrganizerSection key="organizer" />
                case 'gallery': return <GallerySection key="gallery" />
                // Only render when there is something to sell — an ordered-but-empty
                // merch slot would otherwise leave a blank block on the page.
                case 'merch': return event.organizer?.id && eventMerch.length > 0
                    ? <MerchSection key="merch" organizerId={event.organizer.id} eventId={event.id} products={eventMerch} />
                    : null
                case 'tickets': return <TicketsSection key="tickets" />
                // 'location' (Map & Directions) removed — the Details card already
                // covers venue + Get Directions; old saved orders fall through to null
                default: return null
            }
        })()

        if (el && REVEAL_SECTIONS.has(sectionId)) {
            return <Reveal key={sectionId}>{el}</Reveal>
        }
        return el
    }

    // Buyer-facing merch for this event + the organizer's storefront-wide items.
    const eventMerch = event.organizer?.id ? await getPublicMerch(event.organizer.id, event.id) : []

    // Separate special sections. Merch is now a FIRST-CLASS orderable section — it used
    // to be stripped out of layoutOrder and force-appended, which meant organizers could
    // neither move nor hide it. It only falls back to being appended for layouts saved
    // before merch became arrangeable, so those pages render exactly as they do today.
    const mainContentOrder = [
        ...layoutOrder.filter((id: string) => id !== 'hero' && id !== 'tickets'),
        ...(eventMerch.length > 0 && !layoutOrder.includes('merch') ? ['merch'] : []),
    ]
    /**
     * The body sections, minus the headline every layout below already draws
     * itself. mainContentOrder still contains 'title', so a layout that renders
     * its own <h1> and then maps this list printed the event name twice — the
     * second copy landing at the top of the copy panel, under the first.
     * `minimal` is the one layout that draws no headline of its own, so it maps
     * mainContentOrder directly and keeps the title section.
     */
    const bodyOrder = mainContentOrder.filter(id => id !== 'title')

    /**
     * How much copy the About section actually has, in plain text.
     *
     * Drives whether About and Details are worth pairing into a two-column
     * band. The threshold is deliberately generous: roughly three lines at the
     * column width this layout uses. Short of that the heading plus its
     * sentence sit in a half-empty column beside a far taller card, and the
     * page reads as broken rather than as briefly described.
     *
     * HTML is stripped rather than measured, so markup weight never counts as
     * content -- a single `<p>` wrapper should not promote a six-word
     * description into a two-column layout.
     */
    const aboutPlainText = (
        event.description_html
            ? String(event.description_html).replace(/<[^>]*>/g, ' ')
            : (event.description || '')
    ).replace(/\s+/g, ' ').trim()
    const aboutIsShort = aboutPlainText.length < 280

    const showHero = !hiddenSections.has('hero')
    const showTickets = !hiddenSections.has('tickets')

    // Shared <head>-ish injection every layout branch renders once, in a fixed
    // order: webfonts → theme paint → layout bones → custom skin → live-preview
    // bridge. Centralised so a branch can never silently miss one (the custom-CSS
    // "nothing happens on save" bug was exactly that — one branch missing a tag).
    const PageHead = () => (
        <>
            {googleFontUrls.map(url => (
                <link key={url} rel="stylesheet" href={url} data-hh-preview-font={isPreview && customOnlyFontUrls.has(url) ? 'true' : undefined} />
            ))}
            {/* Heading font on every heading in the new layouts — the theme BASE only
                applies it for non-classic themes, so classic would otherwise fall back.
                Keyed on [data-hh-event] (every layout root carries it); the old
                [data-hh-layout] key silently matched nothing on poster/minimal, so
                their heading font + colour picks never applied. Heading colour is
                !important because headings often carry their own text-* class, which
                an explicit organizer override should still win against. */}
            <style>{`[data-hh-event] h1,[data-hh-event] h2,[data-hh-event] h3,[data-hh-event] h4{font-family:var(--font-heading)}`}</style>
            {/* Legibility on a dark ground. The shared body sections are written
                for a light page — TitleSection's h1 is `text-foreground`, the
                details card is `bg-muted/40`, About is prose — so without these
                they render slate-on-black and simply cannot be read. This block
                used to live ONLY in the default layout's head, which is why every
                branch below (stack/split/marquee/billboard/stub/…) lost it.
                Split in two: the TEXT rules stand down when the organizer picked a
                text colour (they'd otherwise outrank it), while the structural
                glass/border/header rules always apply. */}
            {onDarkBody && (
                <style>{`${!textColor ? `
[data-hh-event]{color:#f1f5f9}
[data-hh-event] .text-foreground,[data-hh-event] .text-muted-foreground{color:rgba(248,250,252,0.9)}
[data-hh-event] [class*=prose] p,[data-hh-event] [class*=prose] li{color:rgba(226,232,240,0.9)}
[data-hh-event] [class*=prose] h1,[data-hh-event] [class*=prose] h2,[data-hh-event] [class*=prose] h3,[data-hh-event] [class*=prose] h4,[data-hh-event] [class*=prose] strong,[data-hh-event] [class*=prose] blockquote{color:#f8fafc}
[data-hh-event] [data-hh-card] p,[data-hh-event] [data-hh-card] span{color:rgba(248,250,252,0.85)}
[data-hh-event] [data-hh-card] .text-muted-foreground{color:rgba(203,213,225,0.8)}
/* …but NOT on anything that paints its own light surface. The outline button
   is .bg-background with no text colour of its own, so it inherits: without
   this, the quantity +/- icons turn white on a white circle and vanish. */
[data-hh-event] .bg-background,[data-hh-event] .bg-card:not([data-hh-card]),[data-hh-event] .bg-popover,[data-hh-event] input,[data-hh-event] textarea,[data-hh-event] select{color:hsl(var(--foreground))}
` : ''}
[data-hh-event] .border-border\/50{border-color:rgba(255,255,255,0.12)}
[data-hh-event] .divide-x>*,[data-hh-event] .divide-y>*{border-color:rgba(255,255,255,0.1)}
[data-hh-event] [data-hh-card]{background:rgba(255,255,255,0.08);backdrop-filter:blur(20px);-webkit-backdrop-filter:blur(20px);border:1px solid rgba(255,255,255,0.15)${textColor ? '' : ';color:#f1f5f9'}}
/* The long-copy panel is a LIGHT surface sitting on a dark page. Every
   rule above would repaint its text for the dark ground, i.e. white on
   white, so it opts out as a block — including the glass treatment,
   which is meaningless over an opaque light panel. */
[data-hh-event] [data-hh-surface="light"],[data-hh-event] [data-hh-surface="light"] .text-foreground{color:hsl(var(--foreground))}
[data-hh-event] [data-hh-surface="light"] .text-muted-foreground{color:hsl(var(--muted-foreground))}
[data-hh-event] [data-hh-surface="light"] [class*=prose] p,[data-hh-event] [data-hh-surface="light"] [class*=prose] li,[data-hh-event] [data-hh-surface="light"] [class*=prose] h1,[data-hh-event] [data-hh-surface="light"] [class*=prose] h2,[data-hh-event] [data-hh-surface="light"] [class*=prose] h3,[data-hh-event] [data-hh-surface="light"] [class*=prose] h4,[data-hh-event] [data-hh-surface="light"] [class*=prose] strong{color:hsl(var(--foreground))}
[data-hh-event] [data-hh-surface="light"] [data-hh-card]{background:hsl(var(--muted)/0.4);backdrop-filter:none;-webkit-backdrop-filter:none;border:1px solid hsl(var(--border));color:hsl(var(--foreground))}
[data-hh-event] [data-hh-surface="light"] [data-hh-card] p,[data-hh-event] [data-hh-surface="light"] [data-hh-card] span{color:inherit}
`}</style>
            )}
            {panelCss && <style>{panelCss}</style>}
            {(themeCss || isPreview) && <style id="hh-event-theme">{themeCss}</style>}
            {layoutCss && <style>{layoutCss}</style>}
            {/* Organizer colour picks land AFTER the layout bones: cinematic (and the
                dark-bg block) pin .text-foreground/.text-muted-foreground to fixed
                slate values, which would otherwise outrank an explicit pick. Custom
                CSS still ships last so it remains the final escape hatch. */}
            {(textColor || headingColor) && <style>{organizerColorCss}</style>}
            {(customCss || isPreview) && <style id="hh-event-custom-css" dangerouslySetInnerHTML={{ __html: customCss }} />}
            {isPreview && <StorefrontPreviewBridge />}
        </>
    )

    // Shared organizer header used by the new layout branches.
    const OrganizerHeaderLink = ({ dark }: { dark?: boolean }) =>
        event.organizer ? (
            <a
                href={orgHref}
                className={cn('flex items-center gap-3 font-bold transition-opacity hover:opacity-80', dark ? 'text-white/85' : 'text-foreground')}
            >
                {event.organizer.profile_photo_url ? (
                    <div className={cn('relative w-8 h-8 rounded-full overflow-hidden border', dark ? 'border-white/30' : 'border-border')}>
                        <Image src={event.organizer.profile_photo_url} alt={event.organizer.business_name} fill className="object-cover" />
                    </div>
                ) : (
                    <div className="w-8 h-8 rounded-full bg-primary/80 flex items-center justify-center text-primary-foreground font-bold text-sm">
                        {event.organizer.business_name.charAt(0)}
                    </div>
                )}
                <span className="truncate max-w-[200px] text-sm">{event.organizer.business_name}</span>
            </a>
        ) : (
            <Link href="/" className="font-black text-lg">HANGHUT</Link>
        )

    const formattedDate = whenFull

    // ─── BROADSIDE LAYOUT ─ brutalist gig poster ─────────────────────────────
    if (pageLayout === 'broadside') {
        return (
            <div data-hh-event data-hh-theme={pageTheme} data-hh-layout="broadside" className="min-h-screen bg-background pb-24" style={{ ...fontStyle, fontFamily: 'var(--font-body)' }}>
                <PageHead />
                <header className="border-b-2 border-foreground">
                    <div className="container mx-auto px-4 flex h-14 items-center justify-between">
                        <OrganizerHeaderLink />
                        <ShareButton title={event.title} description={event.description} eventId={event.id} />
                    </div>
                </header>

                {/* Poster hero: image band, then giant title + bordered meta strip */}
                <section className="container mx-auto px-4">
                    {showHero && event.cover_image_url && (
                        <div className="relative w-full h-[38vh] min-h-[240px] overflow-hidden border-b-2 border-foreground">
                            <Image src={event.cover_image_url} alt={event.title} fill priority sizes="100vw" className="object-cover" />
                        </div>
                    )}
                    <div className="flex flex-wrap gap-2 pt-6">
                        <span data-hh-badge className="border-2 border-foreground text-foreground text-[11px] font-black uppercase tracking-[0.14em] px-3 py-1">
                            {event.event_type || 'Event'}
                        </span>
                        {event.is_featured && (
                            <span data-hh-badge className="bg-foreground text-background text-[11px] font-black uppercase tracking-[0.14em] px-3 py-1">Featured</span>
                        )}
                    </div>
                    <h1
                        data-hh-title
                        className="font-black uppercase tracking-[-0.03em] leading-[0.86] mt-3"
                        style={{ fontSize: 'clamp(3rem, 11vw, 9rem)', fontFamily: 'var(--font-heading)' }}
                    >
                        {event.title}
                    </h1>
                    {/* Mono metadata strip */}
                    <div className="grid grid-cols-2 md:grid-cols-4 border-t-2 border-b-2 border-foreground mt-6 font-mono text-xs uppercase tracking-wider">
                        <div className="p-3 border-r-2 border-foreground">
                            <div className="opacity-50">Date</div>
                            <div className="font-bold normal-case tracking-normal font-sans">{isMultiDay ? whenCompact : formatInManila(event.start_datetime, { weekday: 'short', month: 'short', day: 'numeric' })}</div>
                        </div>
                        <div className="p-3 md:border-r-2 border-foreground">
                            <div className="opacity-50">Time</div>
                            <div className="font-bold normal-case tracking-normal font-sans">{formatEventTime(event.start_datetime)}</div>
                        </div>
                        <div className="p-3 border-r-2 border-t-2 md:border-t-0 border-foreground">
                            <div className="opacity-50">Venue</div>
                            <div className="font-bold normal-case tracking-normal font-sans truncate">{event.is_online ? 'Online event' : venueVisible ? (event.venue_name || event.city) : event.city}</div>
                        </div>
                        <div className="p-3 border-t-2 md:border-t-0 border-foreground">
                            <div className="opacity-50">From</div>
                            <div className="font-bold normal-case tracking-normal font-sans">{startingPrice === 0 ? 'Free' : `₱${startingPrice.toLocaleString()}`}</div>
                        </div>
                    </div>
                    {showCountdown && (
                        <div className="mt-6"><EventCountdown targetDate={event.start_datetime} label={countdownLabel} tone="light" /></div>
                    )}
                    {showSocialProof && recentNames.length > 0 && (
                        <div className="mt-4"><SocialProofTicker names={recentNames} tone="light" /></div>
                    )}
                </section>

                <main className="container mx-auto px-4 max-w-3xl">
                    {bodyOrder.map(sectionId => (
                        <div key={sectionId}>{renderSection(sectionId)}</div>
                    ))}
                    {showTickets && <TicketsSection />}
                </main>

                <MobileTicketButton showTickets={showTickets} isSoldOut={isSoldOut} isExternal={event.is_external} externalUrl={externalRedirectUrl} eventId={event.id} label={rsvpMode ? rsvpLabel : (customCtaLabel || undefined)} />
            </div>
        )
    }

    // ─── EDITORIAL LAYOUT ─ asymmetric magazine spread ───────────────────────
    if (pageLayout === 'editorial') {
        return (
            <div data-hh-event data-hh-theme={pageTheme} data-hh-layout="editorial" className="min-h-screen bg-background pb-24" style={{ ...fontStyle, fontFamily: 'var(--font-body)' }}>
                <PageHead />
                <header className="border-b border-border">
                    <div className="container mx-auto px-4 flex h-16 items-center justify-between">
                        <OrganizerHeaderLink />
                        <ShareButton title={event.title} description={event.description} eventId={event.id} />
                    </div>
                </header>

                {/* Two-column spread: story left, tall poster column right */}
                <section className="container mx-auto px-4 pt-10 md:pt-16">
                    <div className="grid md:grid-cols-[1.1fr_0.9fr] gap-8 lg:gap-14 items-start">
                        <div className="min-w-0">
                            <div className="flex items-center gap-3 text-[11px] uppercase tracking-[0.2em] text-muted-foreground border-b border-foreground/80 pb-3 mb-6">
                                <span>{event.organizer?.business_name || 'HangHut'}</span>
                                <span className="ml-auto">{formatInManila(event.start_datetime, { month: 'long', year: 'numeric' })}</span>
                            </div>
                            <div className="flex flex-wrap gap-2 mb-4">
                                <Badge data-hh-badge variant="secondary">{event.event_type || 'Event'}</Badge>
                                {event.is_featured && <Badge data-hh-badge className="bg-yellow-500 text-white">Featured</Badge>}
                            </div>
                            <h1 data-hh-title className="font-bold leading-[1.02] tracking-[-0.01em]" style={{ fontSize: 'clamp(2.6rem, 6vw, 5rem)', fontFamily: 'var(--font-heading)' }}>
                                {event.title}
                            </h1>
                            <div className="flex items-center gap-3 text-muted-foreground text-sm mt-6 flex-wrap">
                                <span className="inline-flex items-center gap-1.5"><Calendar className="h-4 w-4" />{formattedDate}</span>
                                {event.venue_name && venueVisible && (
                                    <><span className="w-1 h-1 rounded-full bg-muted-foreground/40" /><span className="inline-flex items-center gap-1.5"><MapPin className="h-4 w-4" />{event.venue_name}</span></>
                                )}
                            </div>
                            {showCountdown && <div className="mt-6"><EventCountdown targetDate={event.start_datetime} label={countdownLabel} tone="light" /></div>}
                        </div>
                        {showHero && (
                            <div className="relative w-full aspect-[3/4] overflow-hidden bg-muted md:sticky md:top-6">
                                {event.cover_image_url ? (
                                    <Image src={event.cover_image_url} alt={event.title} fill priority sizes="(max-width:768px) 100vw, 40vw" className="object-cover" />
                                ) : (
                                    <div className="absolute inset-0 bg-gradient-to-br from-primary/20 to-secondary/20" />
                                )}
                            </div>
                        )}
                    </div>
                    {showSocialProof && recentNames.length > 0 && <div className="mt-8"><SocialProofTicker names={recentNames} tone="light" /></div>}
                </section>

                <main className="container mx-auto px-4 max-w-3xl mt-4">
                    {bodyOrder.map(sectionId => (
                        <div key={sectionId}>{renderSection(sectionId)}</div>
                    ))}
                    {showTickets && <TicketsSection />}
                </main>

                <MobileTicketButton showTickets={showTickets} isSoldOut={isSoldOut} isExternal={event.is_external} externalUrl={externalRedirectUrl} eventId={event.id} label={rsvpMode ? rsvpLabel : (customCtaLabel || undefined)} />
            </div>
        )
    }

    // ─── CINEMATIC LAYOUT ─ immersive full-bleed poster + glass content ──────
    if (pageLayout === 'cinematic') {
        return (
            <div data-hh-event data-hh-theme={pageTheme} data-hh-layout="cinematic" className={cn("min-h-screen bg-black", !textColor && "text-white")} style={{ ...fontStyle, fontFamily: 'var(--font-body)' }}>
                <PageHead />
                {/* Fixed full-bleed poster background */}
                {bgStyle !== 'default' ? (
                    <EventPageBackground bgStyle={bgStyle} themeColor={event.theme_color || '#6366f1'} coverImageUrl={event.cover_image_url || undefined} bgImageUrl={bgImageUrl} videoUrl={event.video_url ? (getYouTubeEmbedUrl(event.video_url) ? undefined : event.video_url) : undefined} videoPosition={rawVideoPosition} className="fixed inset-0 z-0" />
                ) : event.cover_image_url ? (
                    <div className="fixed inset-0 z-0">
                        <Image src={event.cover_image_url} alt="" fill priority sizes="100vw" className="object-cover" />
                        <div className="absolute inset-0 bg-gradient-to-t from-black via-black/55 to-black/25" />
                    </div>
                ) : (
                    <div className="fixed inset-0 z-0 bg-gradient-to-br from-zinc-950 via-zinc-900 to-black" />
                )}

                <header className="fixed top-0 left-0 right-0 z-50 flex items-center justify-between px-6 py-4">
                    <OrganizerHeaderLink dark />
                    <ShareButton title={event.title} description={event.description} eventId={event.id} dark />
                </header>

                {/* Hero: content floats bottom-left over the poster */}
                <section className="relative z-10 min-h-screen flex flex-col justify-end px-6 md:px-10 pb-16 pt-24 max-w-4xl">
                    <div className="flex flex-wrap gap-2 mb-5">
                        <span data-hh-badge className="bg-white/12 backdrop-blur-sm border border-white/25 text-white text-[11px] font-bold uppercase tracking-[0.2em] px-3 py-1.5 rounded-full">{event.event_type || 'Event'}</span>
                        {event.is_featured && <span data-hh-badge className="bg-yellow-400/90 text-yellow-900 text-[11px] font-bold uppercase tracking-[0.2em] px-3 py-1.5 rounded-full">⭐ Featured</span>}
                    </div>
                    <h1 data-hh-title className="font-black text-white drop-shadow-2xl leading-[0.95] tracking-[-0.02em]" style={{ fontSize: 'clamp(2.6rem, 8vw, 7rem)', fontFamily: 'var(--font-heading)' }}>
                        {event.title}
                    </h1>
                    <div className="flex items-center gap-4 text-white/80 text-sm mt-6 flex-wrap">
                        <span className="inline-flex items-center gap-1.5"><Calendar className="h-4 w-4" />{formattedDate}</span>
                        {event.venue_name && venueVisible && <span className="inline-flex items-center gap-1.5"><MapPin className="h-4 w-4" />{event.venue_name}</span>}
                    </div>
                    {showCountdown && <div className="mt-6"><EventCountdown targetDate={event.start_datetime} label={countdownLabel} /></div>}
                    {showSocialProof && recentNames.length > 0 && <div className="mt-4"><SocialProofTicker names={recentNames} /></div>}
                    <div className="absolute bottom-6 left-1/2 -translate-x-1/2 flex flex-col items-center gap-1 text-white/40 text-xs animate-bounce">
                        <span>Scroll</span><span>↓</span>
                    </div>
                </section>

                {/* Content floats over the still-fixed poster */}
                <div className="relative z-20 px-4 md:px-6 pb-24 max-w-3xl mx-auto">
                    {bodyOrder.map(sectionId => (
                        <div key={sectionId}>{renderSection(sectionId)}</div>
                    ))}
                    {showTickets && <TicketsSection />}
                </div>

                <MobileTicketButton showTickets={showTickets} isSoldOut={isSoldOut} isExternal={event.is_external} externalUrl={externalRedirectUrl} eventId={event.id} label={rsvpMode ? rsvpLabel : (customCtaLabel || undefined)} />
            </div>
        )
    }

    // ─── BOUTIQUE LAYOUT ─ centered invitation, all air ──────────────────────
    if (pageLayout === 'boutique') {
        return (
            <div data-hh-event data-hh-theme={pageTheme} data-hh-layout="boutique" className="min-h-screen bg-background pb-24" style={{ ...fontStyle, fontFamily: 'var(--font-body)' }}>
                <PageHead />
                <header className="border-b border-border/60">
                    <div className="container mx-auto px-4 flex h-16 items-center justify-center">
                        <OrganizerHeaderLink />
                    </div>
                </header>

                <main className="container mx-auto px-4 max-w-2xl">
                    {/* Centered invitation hero */}
                    {showHero && (
                        <div className="text-center pt-16 pb-4">
                            <p className="font-mono text-[11px] uppercase tracking-[0.32em] text-muted-foreground">You&apos;re invited</p>
                            {event.cover_image_url ? (
                                <div className="relative w-24 h-24 rounded-full overflow-hidden mx-auto my-8 shadow-lg">
                                    <Image src={event.cover_image_url} alt={event.title} fill sizes="96px" className="object-cover" />
                                </div>
                            ) : <div className="h-8" />}
                            <h1 data-hh-title className="font-medium leading-[1.1] tracking-[0.005em] max-w-xl mx-auto" style={{ fontSize: 'clamp(2.2rem, 5vw, 3.6rem)', fontFamily: 'var(--font-heading)' }}>
                                {event.title}
                            </h1>
                            <div className="w-10 h-px bg-border mx-auto my-7" />
                            <div className="text-muted-foreground leading-loose" style={{ fontFamily: 'var(--font-heading)' }}>
                                <p>{whenLong}</p>
                                <p>{formatEventTime(event.start_datetime)}</p>
                                {event.is_online
                                    ? <p>Online event</p>
                                    : venueVisible && event.venue_name && <p>{event.venue_name}{event.city ? ` · ${event.city}` : ''}</p>}
                            </div>
                            {showCountdown && <div className="mt-8 flex justify-center"><EventCountdown targetDate={event.start_datetime} label={countdownLabel} tone="light" /></div>}
                            {showSocialProof && recentNames.length > 0 && <div className="mt-6 flex justify-center"><SocialProofTicker names={recentNames} tone="light" /></div>}
                        </div>
                    )}

                    {bodyOrder.map(sectionId => (
                        <div key={sectionId}>{renderSection(sectionId)}</div>
                    ))}
                    {showTickets && <TicketsSection />}
                </main>

                <MobileTicketButton showTickets={showTickets} isSoldOut={isSoldOut} isExternal={event.is_external} externalUrl={externalRedirectUrl} eventId={event.id} label={rsvpMode ? rsvpLabel : (customCtaLabel || undefined)} />
            </div>
        )
    }

    // ─── POSTER LAYOUT ───────────────────────────────────────────────────────
    if (pageLayout === 'poster') {
        const formattedPosterDate = whenFull
        // The poster hero paints its own ground, so it cannot assume white chrome.
        // 'default' means a cover photo under a black/65 scrim (or a dark gradient
        // when there is no cover) — always dark. Every other style defers to
        // DARK_BG_STYLES, which deliberately excludes 'paper' and the other light
        // grounds. Getting this wrong is what put white text on cream.
        const posterOnDark = bgStyle === 'default' || isDarkBg
        const pc = posterOnDark
            ? {
                soft: 'text-white/70', dot: 'bg-white/35', cue: 'text-white/40',
                hdr: 'text-white/80 hover:text-white', ring: 'border-white/30',
                avatar: 'bg-white/20', wordmark: 'bg-white/15 text-white',
                chip: 'bg-white/15 border-white/25 text-white', title: 'text-white',
            }
            : {
                soft: 'text-muted-foreground', dot: 'bg-foreground/30', cue: 'text-muted-foreground',
                hdr: 'text-foreground/75 hover:text-foreground', ring: 'border-foreground/20',
                avatar: 'bg-foreground/10', wordmark: 'bg-foreground/10 text-foreground',
                chip: 'bg-foreground/[0.07] border-foreground/20 text-foreground', title: 'text-foreground',
            }
        return (
            <div data-hh-event data-hh-theme={pageTheme} data-hh-layout="poster" className={cn("min-h-screen", posterOnDark ? "bg-black" : "bg-background", !textColor && (posterOnDark ? "text-white" : "text-foreground"))} style={{ ...fontStyle, fontFamily: 'var(--font-body)' }}>
                <PageHead />
                {/* Fixed background effect */}
                {bgStyle !== 'default' ? (
                    <EventPageBackground
                        bgStyle={bgStyle}
                        themeColor={event.theme_color || '#6366f1'}
                        coverImageUrl={event.cover_image_url || undefined}
                        bgImageUrl={bgImageUrl}
                        videoUrl={event.video_url ? (getYouTubeEmbedUrl(event.video_url) ? undefined : event.video_url) : undefined}
                        videoPosition={rawVideoPosition}
                        className="fixed inset-0 z-0"
                    />
                ) : event.cover_image_url ? (
                    <div className="fixed inset-0 z-0">
                        <Image src={event.cover_image_url} alt="" fill priority sizes="100vw" className="object-cover" />
                        <div className="absolute inset-0 bg-black/65" />
                    </div>
                ) : (
                    <div className="fixed inset-0 z-0 bg-gradient-to-br from-zinc-950 via-zinc-900 to-black" />
                )}

                {/* Transparent sticky header */}
                <header className="fixed top-0 left-0 right-0 z-50 flex items-center justify-between px-6 py-4">
                    {event.organizer ? (
                        <a
                            href={orgHref}
                            className={cn("flex items-center gap-3 font-bold transition-colors", pc.hdr)}
                        >
                            {event.organizer.profile_photo_url ? (
                                <div className={cn("relative w-9 h-9 rounded-full overflow-hidden border", pc.ring)}>
                                    <Image src={event.organizer.profile_photo_url} alt={event.organizer.business_name} fill className="object-cover" />
                                </div>
                            ) : (
                                <div className={cn("w-9 h-9 rounded-full flex items-center justify-center font-bold text-sm", pc.avatar)}>
                                    {event.organizer.business_name.charAt(0)}
                                </div>
                            )}
                            <span className="text-sm">{event.organizer.business_name}</span>
                        </a>
                    ) : (
                        <Link href="/" className={cn("backdrop-blur-sm px-3 py-1 rounded-md font-black text-sm", pc.wordmark)}>
                            HANGHUT
                        </Link>
                    )}
                    <ShareButton title={event.title} description={event.description} eventId={event.id} dark={posterOnDark} />
                </header>

                {/* Full-viewport poster hero */}
                <section className="relative z-10 min-h-screen flex flex-col items-center justify-center text-center px-4 pt-24 pb-16 gap-6">
                    {/* Badges */}
                    <div className="flex gap-2 justify-center">
                        <span data-hh-badge className={cn("backdrop-blur-sm border text-xs font-bold uppercase tracking-[0.15em] px-4 py-1.5 rounded-full", pc.chip)}>
                            {event.event_type || 'Event'}
                        </span>
                        {event.is_featured && (
                            <span data-hh-badge className="bg-yellow-400/90 text-yellow-900 text-xs font-bold uppercase tracking-[0.15em] px-4 py-1.5 rounded-full">
                                ⭐ Featured
                            </span>
                        )}
                    </div>

                    {/* Giant title */}
                    <h1
                        data-hh-title
                        className={cn("font-black drop-shadow-2xl leading-[0.95] tracking-[-0.03em]", pc.title)}
                        style={{ fontSize: 'clamp(2.8rem, 9vw, 8.5rem)', fontFamily: 'var(--font-heading)' }}
                    >
                        {event.title}
                    </h1>

                    {/* Date + venue */}
                    <div className={cn("flex items-center gap-3 text-sm font-medium flex-wrap justify-center", pc.soft)}>
                        <span className="inline-flex items-center gap-1.5"><Calendar className="h-4 w-4" />{formattedPosterDate}</span>
                        {event.venue_name && (
                            <>
                                <span className={cn("w-1 h-1 rounded-full", pc.dot)} />
                                <span className="inline-flex items-center gap-1.5"><MapPin className="h-4 w-4" />{event.venue_name}</span>
                            </>
                        )}
                    </div>

                    {/* Countdown */}
                    {showCountdown && (
                        <EventCountdown targetDate={event.start_datetime} label={countdownLabel} tone={posterOnDark ? 'dark' : 'light'} />
                    )}

                    {/* Social proof */}
                    {showSocialProof && recentNames.length > 0 && (
                        <SocialProofTicker names={recentNames} tone={posterOnDark ? 'dark' : 'light'} />
                    )}

                    {/* Ticket CTA */}
                    {showTickets && (
                        <div className="mt-2">
                            <TicketsSection />
                        </div>
                    )}

                    {/* Scroll cue */}
                    <div className={cn("absolute bottom-8 flex flex-col items-center gap-1 text-xs animate-bounce", pc.cue)}>
                        <span>Scroll</span>
                        <span>↓</span>
                    </div>
                </section>

                {/* Content section slides up over the fixed bg.
                    text-foreground is REQUIRED, not cosmetic: the layout root sets
                    `text-white` for the dark hero, and colour inherits straight into
                    this light panel. Anything inside without its own colour class —
                    the organizer name, section headings — rendered white on white.
                    <Card> was immune (it carries text-card-foreground), which is why
                    the tickets box looked fine while the organizer block vanished. */}
                <div {...panelProps}>
                    <div className="container mx-auto px-4 py-16 max-w-3xl">
                        {bodyOrder.map(sectionId => (
                            <div key={sectionId}>{renderSection(sectionId)}</div>
                        ))}
                    </div>
                </div>

                <MobileTicketButton
                    showTickets={showTickets}
                    isSoldOut={isSoldOut}
                    isExternal={event.is_external}
                    externalUrl={externalRedirectUrl}
                    eventId={event.id}
                    label={rsvpMode ? rsvpLabel : (customCtaLabel || undefined)}
                />
            </div>
        )
    }

    // ─── POSTER-FIRST LAYOUTS (stack / split / marquee / stub) ───────────────
    // Every one of these keeps the real cover image on screen. The older
    // art-directed layouts (broadside/editorial/cinematic/boutique) fill their
    // artwork slot with a gradient, which is why they read as coloured
    // rectangles; these don't repeat that.
    if (pageLayout === 'stack' || pageLayout === 'split' || pageLayout === 'marquee' || pageLayout === 'stub' || pageLayout === 'billboard') {
        const FixedBg = () =>
            bgStyle !== 'default' ? (
                <EventPageBackground
                    bgStyle={bgStyle}
                    themeColor={event.theme_color || '#6366f1'}
                    coverImageUrl={event.cover_image_url || undefined}
                    bgImageUrl={bgImageUrl}
                    videoUrl={event.video_url ? (getYouTubeEmbedUrl(event.video_url) ? undefined : event.video_url) : undefined}
                        videoPosition={rawVideoPosition}
                    className="fixed inset-0 z-0"
                />
            ) : null

        // Marquee is a poster-hall look, so it commits to a dark ground the way
        // `poster` and `cinematic` already do. The rest follow the chosen ground.
        const forceDark = FORCE_DARK_LAYOUTS.has(pageLayout)
        const onDark = forceDark || isDarkBg

        const Header = () => (
            <header className={cn(
                'relative z-30 w-full',
                onDark ? 'text-white' : 'border-b bg-background/80 backdrop-blur supports-[backdrop-filter]:bg-background/60',
                pageLayout === 'marquee' ? '' : 'sticky top-0',
            )}>
                <div className="container mx-auto px-4 flex h-16 items-center justify-between">
                    {event.organizer ? (
                        <a href={orgHref} className="flex items-center gap-3 font-bold hover:opacity-80 transition-opacity">
                            {event.organizer.profile_photo_url ? (
                                <div className={cn('relative w-8 h-8 rounded-full overflow-hidden border', onDark ? 'border-white/30' : 'border-border')}>
                                    <Image src={event.organizer.profile_photo_url} alt={event.organizer.business_name} fill className="object-cover" />
                                </div>
                            ) : (
                                <div className={cn('w-8 h-8 rounded-full flex items-center justify-center font-bold text-sm', onDark ? 'bg-white/20 text-white' : 'bg-primary text-primary-foreground')}>
                                    {event.organizer.business_name.charAt(0)}
                                </div>
                            )}
                            <span className="truncate max-w-[180px] text-base">{event.organizer.business_name}</span>
                        </a>
                    ) : (
                        <Link href="/" className="font-bold text-xl">HANGHUT</Link>
                    )}
                    <ShareButton title={event.title} description={event.description} eventId={event.id} dark={onDark} />
                </div>
            </header>
        )

        const TitleBlock = ({ size = 'lg' }: { size?: 'lg' | 'xl' }) => (
            <div className="space-y-3">
                <div className="flex gap-2 flex-wrap">
                    <Badge data-hh-badge variant="secondary">{event.event_type || 'Event'}</Badge>
                    {event.is_featured && <Badge data-hh-badge className="bg-yellow-500 text-white">Featured</Badge>}
                </div>
                <h1
                    data-hh-title
                    className={cn('font-black leading-[1.05] tracking-tight', size === 'xl' ? 'text-4xl md:text-6xl' : 'text-3xl md:text-4xl')}
                    style={{ fontFamily: 'var(--font-heading)' }}
                >
                    {event.title}
                </h1>
                <div className={cn('flex items-center gap-2 text-sm pt-1 flex-wrap', onDark ? 'text-white/70' : 'text-muted-foreground')}>
                    <span className="inline-flex items-center gap-1.5"><Calendar className="h-4 w-4" />{whenFull}</span>
                    {event.venue_name && (
                        <>
                            <span>·</span>
                            <span className="inline-flex items-center gap-1.5"><MapPin className="h-4 w-4" />{event.venue_name}</span>
                        </>
                    )}
                </div>
            </div>
        )

        const Extras = () => (
            <>
                {showCountdown && <EventCountdown targetDate={event.start_datetime} label={countdownLabel} tone={onDark ? "dark" : "light"} />}
                {showSocialProof && recentNames.length > 0 && <SocialProofTicker names={recentNames} tone={onDark ? "dark" : "light"} />}
            </>
        )

        // `omit` exists because a branch that writes its own headline would
        // otherwise print the title twice: mainContentOrder still contains
        // 'title', and the shared TitleSection renders it again.
        const Sections = ({ omit }: { omit?: string[] } = {}) => (
            <>
                {mainContentOrder
                    .filter(sectionId => !omit?.includes(sectionId))
                    .map(sectionId => (
                        <div key={sectionId}>{renderSection(sectionId)}</div>
                    ))}
            </>
        )

        const StickyBuyBar = () => (
            <MobileTicketButton
                showTickets={showTickets}
                isSoldOut={isSoldOut}
                isExternal={event.is_external}
                externalUrl={externalRedirectUrl}
                eventId={event.id}
                label={rsvpMode ? rsvpLabel : (customCtaLabel || undefined)}
            />
        )

        const rootCls = cn(
            'min-h-screen pb-24 relative',
            forceDark ? 'bg-black' : !isDarkBg && 'bg-background',
            onDark && !textColor && 'text-white',
        )

        // ── STACK: one column, poster at full width, buy bar pinned. Phone-first.
        if (pageLayout === 'stack') {
            return (
                <div data-hh-event data-hh-theme={pageTheme} data-hh-layout="stack" className={rootCls} style={{ ...fontStyle, fontFamily: 'var(--font-body)' }}>
                    <EventViewTracker eventId={event.id} />
                    <PageHead />
                    <FixedBg />
                    <div className="relative z-10">
                        <Header />
                        {event.cover_image_url && (
                            <div className="relative w-full aspect-[4/3] sm:aspect-[16/9] max-h-[68vh] overflow-hidden">
                                <Image src={event.cover_image_url} alt={event.title} fill priority sizes="100vw" className="object-cover" />
                            </div>
                        )}
                        <main className="container mx-auto px-4 max-w-2xl py-8 space-y-8">
                            <TitleBlock />
                            <Extras />
                            {showTickets && <TicketsSection />}
                            <Sections omit={['title']} />
                        </main>
                    </div>
                    <StickyBuyBar />
                </div>
            )
        }

        // ── SPLIT: poster held on one side while the details scroll past it.
        if (pageLayout === 'split') {
            return (
                <div data-hh-event data-hh-theme={pageTheme} data-hh-layout="split" className={rootCls} style={{ ...fontStyle, fontFamily: 'var(--font-body)' }}>
                    <EventViewTracker eventId={event.id} />
                    <PageHead />
                    <FixedBg />
                    <div className="relative z-10 lg:flex lg:items-start">
                        {/* Poster pane — sticky on desktop, plain banner on mobile.
                            `object-cover` in this fixed box CROPPED the artwork: a
                            portrait gig poster in a full-height pane lost both edges,
                            which is the "the poster isn't shown properly" complaint
                            this layout was picked to answer. Same treatment as the
                            default and billboard layouts now — the poster is shown
                            whole over a blurred copy of itself, so no aspect ratio
                            ever cuts it. */}
                        <div className="lg:w-[46%] lg:sticky lg:top-0 lg:h-screen shrink-0">
                            {event.cover_image_url ? (
                                <div className="relative w-full aspect-[4/5] sm:aspect-[4/3] lg:aspect-auto lg:h-full overflow-hidden bg-black">
                                    <Image
                                        src={event.cover_image_url}
                                        alt=""
                                        aria-hidden
                                        fill
                                        sizes="(max-width:1024px) 100vw, 46vw"
                                        className="object-cover scale-110 blur-2xl brightness-[0.45] saturate-150"
                                    />
                                    <Image
                                        src={event.cover_image_url}
                                        alt={event.title}
                                        fill
                                        priority
                                        sizes="(max-width:1024px) 100vw, 46vw"
                                        className="object-contain"
                                    />
                                </div>
                            ) : (
                                <div className="w-full aspect-[4/3] lg:h-full bg-gradient-to-br from-zinc-800 to-black" />
                            )}
                        </div>
                        {/* Content pane */}
                        <div className="lg:w-[54%] min-w-0">
                            <Header />
                            <main className="px-4 lg:px-12 py-10 lg:py-16 max-w-2xl space-y-8">
                                <TitleBlock />
                                <Extras />
                                {showTickets && <TicketsSection />}
                                <Sections omit={['title']} />
                            </main>
                        </div>
                    </div>
                    <StickyBuyBar />
                </div>
            )
        }

        // ── MARQUEE: the name at billboard scale, artwork inset beside it.
        if (pageLayout === 'marquee') {
            return (
                <div data-hh-event data-hh-theme={pageTheme} data-hh-layout="marquee" className={rootCls} style={{ ...fontStyle, fontFamily: 'var(--font-body)' }}>
                    <EventViewTracker eventId={event.id} />
                    <PageHead />
                    <FixedBg />
                    <div className="relative z-10">
                        <Header />
                        <section className="container mx-auto px-4 pt-8 pb-14 max-w-6xl">
                            <p className="text-xs sm:text-sm uppercase tracking-[0.25em] text-white/55 font-medium">
                                {whenCompact}{event.venue_name ? ` — ${event.venue_name}` : ''}
                            </p>
                            <h1
                                data-hh-title
                                className="font-black uppercase tracking-[-0.04em] leading-[0.82] mt-4 break-words"
                                style={{ fontSize: 'clamp(2.75rem, 12vw, 10rem)', fontFamily: 'var(--font-heading)' }}
                            >
                                {event.title}
                            </h1>
                            <div className="mt-10 grid gap-8 md:grid-cols-[1fr_minmax(0,22rem)] md:items-end">
                                <div className="space-y-6 order-2 md:order-1">
                                    <Extras />
                                    {showTickets && <TicketsSection />}
                                </div>
                                {event.cover_image_url && (
                                    <div className="relative w-full aspect-square overflow-hidden rounded-sm order-1 md:order-2">
                                        <Image src={event.cover_image_url} alt={event.title} fill priority sizes="(max-width:768px) 100vw, 22rem" className="object-cover" />
                                    </div>
                                )}
                            </div>
                        </section>
                        {/* Content drops onto a light panel so long copy stays readable */}
                        <div {...panelProps}>
                            <div className="container mx-auto px-4 py-16 max-w-3xl">
                                <Sections omit={['title']} />
                            </div>
                        </div>
                    </div>
                    <StickyBuyBar />
                </div>
            )
        }

        // ── BILLBOARD: the poster across the top, then copy beside a pinned
        //    ticket rail. The counterpart to the default rather than a repeat of
        //    it: DEFAULT stands the poster UP in a 3:4 frame beside the tickets,
        //    which suits portrait artwork; BILLBOARD lays it out wide and full
        //    width, which suits landscape artwork like Comedy Manila's Mad House
        //    poster. Both show the cover whole over a blurred echo of itself, so
        //    either choice is about emphasis, never about what gets cropped.
        if (pageLayout === 'billboard') {
            return (
                <div data-hh-event data-hh-theme={pageTheme} data-hh-layout="billboard" className={rootCls} style={{ ...fontStyle, fontFamily: 'var(--font-body)' }}>
                    <EventViewTracker eventId={event.id} />
                    <PageHead />
                    <FixedBg />
                    <div className="relative z-10">
                        <Header />

                        {event.cover_image_url && (
                            <section className="container mx-auto px-4 pt-2 pb-8 max-w-5xl">
                                <div className="relative w-full aspect-[4/3] max-h-[72vh] overflow-hidden rounded-2xl shadow-2xl ring-1 ring-white/10">
                                    <Image
                                        src={event.cover_image_url}
                                        alt=""
                                        aria-hidden
                                        fill
                                        sizes="100vw"
                                        className="object-cover scale-110 blur-2xl brightness-[0.5] saturate-150"
                                    />
                                    <Image
                                        src={event.cover_image_url}
                                        alt={event.title}
                                        fill
                                        priority
                                        sizes="(max-width: 1024px) 100vw, 64rem"
                                        className="object-contain"
                                    />
                                </div>
                            </section>
                        )}

                        <section className="container mx-auto px-4 pb-24 max-w-5xl">
                            <div className="grid gap-8 lg:gap-12 lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)] items-start">
                                <div className="min-w-0 space-y-6">
                                    {event.organizer && (
                                        <a
                                            href={orgHref}
                                            className="block text-[11px] font-semibold uppercase tracking-[0.2em] text-white/55 hover:text-white/80 transition-colors"
                                        >
                                            {event.organizer.business_name} presents
                                        </a>
                                    )}

                                    <h1
                                        data-hh-title
                                        className="font-black uppercase leading-[0.95] tracking-tight text-3xl sm:text-5xl lg:text-6xl break-words"
                                        style={{ fontFamily: 'var(--font-heading)' }}
                                    >
                                        {event.title}
                                    </h1>

                                    <div className="flex flex-wrap items-start gap-x-8 gap-y-4 text-sm">
                                        <span className="inline-flex items-start gap-2.5">
                                            <Calendar className="h-4 w-4 mt-0.5 shrink-0 opacity-60" />
                                            <span>
                                                <span className="block font-medium">{whenFull}</span>
                                                <span className="block opacity-60">{formatEventTime(event.start_datetime)}</span>
                                            </span>
                                        </span>
                                        {event.venue_name && (
                                            <span className="inline-flex items-start gap-2.5">
                                                <MapPin className="h-4 w-4 mt-0.5 shrink-0 opacity-60" />
                                                <span>
                                                    <span className="block font-medium">{event.venue_name}</span>
                                                    {event.address && <span className="block opacity-60">{event.address}</span>}
                                                </span>
                                            </span>
                                        )}
                                        <Badge data-hh-badge variant="secondary" className="shrink-0">
                                            {event.event_type || 'Event'}
                                        </Badge>
                                    </div>

                                    <Extras />

                                    {/* One panel holds the whole body, so the copy reads as a
                                        single block against the poster rather than as loose
                                        sections floating on the background. */}
                                    <div className="rounded-2xl border border-white/10 bg-white/[0.04] p-5 sm:p-7 space-y-8">
                                        <Sections omit={['title']} />
                                    </div>
                                </div>

                                {/* Pinned: on this layout the body is long, and the buy
                                    panel is the one thing that must never scroll away. */}
                                {showTickets && (
                                    <div className="lg:sticky lg:top-24">
                                        <TicketsSection />
                                    </div>
                                )}
                            </div>
                        </section>
                    </div>
                    <StickyBuyBar />
                </div>
            )
        }

        // ── STUB: the page shaped like the thing it sells.
        return (
            <div data-hh-event data-hh-theme={pageTheme} data-hh-layout="stub" className={rootCls} style={{ ...fontStyle, fontFamily: 'var(--font-body)' }}>
                <EventViewTracker eventId={event.id} />
                <PageHead />
                <FixedBg />
                <div className="relative z-10">
                    <Header />
                    <main className="container mx-auto px-4 py-10 max-w-3xl">
                        <div className="bg-card text-card-foreground rounded-2xl overflow-hidden shadow-2xl border">
                            {event.cover_image_url && (
                                <div className="relative w-full aspect-[16/9] overflow-hidden">
                                    <Image src={event.cover_image_url} alt={event.title} fill priority sizes="(max-width:768px) 100vw, 48rem" className="object-cover" />
                                </div>
                            )}
                            <div className="p-6 sm:p-8 space-y-6">
                                <TitleBlock />
                                <Extras />
                            </div>

                            {/* Perforation — the tear line between ticket and stub */}
                            <div className="relative" aria-hidden="true">
                                <div className="border-t-2 border-dashed border-border mx-6" />
                                <span className="absolute left-1/2 -translate-x-1/2 -translate-y-1/2 top-0 bg-card px-3 text-[10px] font-bold uppercase tracking-[0.3em] text-muted-foreground">
                                    Admit One
                                </span>
                            </div>

                            {showTickets && (
                                <div className="p-6 sm:p-8 bg-muted/40">
                                    <TicketsSection />
                                </div>
                            )}
                        </div>

                        <div className="mt-12">
                            <Sections omit={['title']} />
                        </div>
                    </main>
                </div>
                <StickyBuyBar />
            </div>
        )
    }

    // ─── MINIMAL LAYOUT ──────────────────────────────────────────────────────
    if (pageLayout === 'minimal') {
        return (
            <div data-hh-event data-hh-theme={pageTheme} data-hh-layout="minimal" className="min-h-screen bg-background pb-20" style={{ ...fontStyle, fontFamily: 'var(--font-body)' }}>
                <PageHead />
                <header className="sticky top-0 z-50 w-full border-b bg-background/80 backdrop-blur-sm supports-[backdrop-filter]:bg-background/60">
                    <div className="container mx-auto px-4 flex h-16 items-center justify-between">
                        {event.organizer ? (
                            <a href={orgHref} className="flex items-center gap-3 font-bold text-xl hover:opacity-80 transition-opacity">
                                {event.organizer.profile_photo_url ? (
                                    <div className="relative w-8 h-8 rounded-full overflow-hidden border border-border">
                                        <Image src={event.organizer.profile_photo_url} alt={event.organizer.business_name} fill className="object-cover" />
                                    </div>
                                ) : (
                                    <div className="w-8 h-8 rounded-full bg-primary flex items-center justify-center text-primary-foreground font-bold text-sm">
                                        {event.organizer.business_name.charAt(0)}
                                    </div>
                                )}
                                <span className="truncate max-w-[180px] text-base">{event.organizer.business_name}</span>
                            </a>
                        ) : (
                            <Link href="/" className="font-bold text-xl">HANGHUT</Link>
                        )}
                        <ShareButton title={event.title} description={event.description} eventId={event.id} />
                    </div>
                </header>

                <main className="container mx-auto px-4 py-16 max-w-2xl">
                    {/* Compact title block */}
                    <div className="space-y-3 mb-10">
                        <div className="flex gap-2">
                            <Badge data-hh-badge variant="secondary">{event.event_type || 'Event'}</Badge>
                            {event.is_featured && <Badge data-hh-badge className="bg-yellow-500 text-white">Featured</Badge>}
                        </div>
                        <h1 className="text-4xl md:text-5xl font-black leading-tight tracking-tight">{event.title}</h1>
                        <div className="flex items-center gap-2 text-muted-foreground text-sm pt-1 flex-wrap">
                            <span className="inline-flex items-center gap-1.5"><Calendar className="h-4 w-4" />{whenFull}</span>
                            {event.venue_name && (
                                <>
                                    <span>·</span>
                                    <span className="inline-flex items-center gap-1.5"><MapPin className="h-4 w-4" />{event.venue_name}</span>
                                </>
                            )}
                        </div>
                    </div>

                    {/* Countdown if enabled */}
                    {showCountdown && (
                        <div className="mb-10 p-6 bg-muted rounded-2xl flex flex-col items-center">
                            <EventCountdown targetDate={event.start_datetime} label={countdownLabel} tone="light" />
                        </div>
                    )}

                    {/* Cover image (small, optional) */}
                    {event.cover_image_url && (
                        <div className="mb-10 rounded-2xl overflow-hidden aspect-video">
                            <Image src={event.cover_image_url} alt={event.title} width={672} height={378} className="w-full h-full object-cover" />
                        </div>
                    )}

                    {/* Content sections inline */}
                    {mainContentOrder.map(sectionId => (
                        <div key={sectionId}>{renderSection(sectionId)}</div>
                    ))}

                    {/* Tickets full width */}
                    {showTickets && <TicketsSection />}
                </main>

                <MobileTicketButton
                    showTickets={showTickets}
                    isSoldOut={isSoldOut}
                    isExternal={event.is_external}
                    externalUrl={externalRedirectUrl}
                    eventId={event.id}
                    label={rsvpMode ? rsvpLabel : (customCtaLabel || undefined)}
                />
            </div>
        )
    }

    // ─── DEFAULT LAYOUT ──────────────────────────────────────────────────────
    return (
        <div
            data-hh-event
            data-hh-theme={pageTheme}
            className="min-h-screen bg-background pb-20 relative"
            style={{ ...fontStyle, fontFamily: 'var(--font-body)' }}
        >
            {/* Bounced off an un-buyable ticket. Above everything because the
                buyer arrived here mid-purchase and needs to know why the page
                changed under them before they start looking around. */}
            {tierBounce && (
                <div className="border-b border-amber-200 bg-amber-50 px-4 py-3 dark:border-amber-900/40 dark:bg-amber-950/30">
                    <div className="mx-auto flex max-w-5xl items-start gap-3">
                        <AlertCircle className="mt-0.5 h-5 w-5 shrink-0 text-amber-600 dark:text-amber-500" />
                        <div>
                            <p className="text-sm font-semibold text-amber-900 dark:text-amber-200">
                                {tierBounce.title}
                            </p>
                            <p className="text-sm text-amber-800/90 dark:text-amber-200/80">
                                {tierBounce.body}
                            </p>
                        </div>
                    </div>
                </div>
            )}

            {/* Analytics: log a page view (once per session per event) */}
            <EventViewTracker eventId={event.id} />
            {/* Attribution: unconditionally (re-)capture channel/ref on every visit,
                so an influencer /r/<code> ?ref link stamps even for returning viewers
                that EventViewTracker's session-dedup would otherwise skip. */}
            <CaptureAttribution surface="event" />
            {/* SEO: Event structured data for rich search results (skipped for private/unlisted) */}
            {!(event.status === 'hidden' || event.is_subscriber_only || event.invite_only) && (
                <script
                    type="application/ld+json"
                    dangerouslySetInnerHTML={{
                        __html: JSON.stringify({
                            '@context': 'https://schema.org',
                            '@type': 'Event',
                            name: event.title,
                            startDate: event.start_datetime,
                            ...(event.end_datetime ? { endDate: event.end_datetime } : {}),
                            eventStatus: 'https://schema.org/EventScheduled',
                            eventAttendanceMode: 'https://schema.org/OfflineEventAttendanceMode',
                            ...(event.cover_image_url ? { image: [event.cover_image_url] } : {}),
                            description:
                                (event.description || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 500) ||
                                `Get tickets for ${event.title} on HangHut.`,
                            ...(event.venue_name || event.address
                                ? {
                                      location: {
                                          '@type': 'Place',
                                          name: event.venue_name || event.address,
                                          address: {
                                              '@type': 'PostalAddress',
                                              ...(event.address ? { streetAddress: event.address } : {}),
                                              ...(event.city ? { addressLocality: event.city } : {}),
                                              addressCountry: 'PH',
                                          },
                                      },
                                  }
                                : {}),
                            ...(event.organizer?.business_name
                                ? {
                                      organizer: {
                                          '@type': 'Organization',
                                          name: event.organizer.business_name,
                                          ...(event.organizer.slug ? { url: orgHref } : {}),
                                      },
                                  }
                                : {}),
                            offers: {
                                '@type': 'Offer',
                                url: absoluteUrl(eventHref(event as any)),
                                price: (() => {
                                    const tiers = (event.ticket_tiers || []).filter((t: any) => isTierOnSale(t))
                                    const prices = tiers.length
                                        ? tiers.map((t: any) => Number(t.price) || 0)
                                        : [Number(event.ticket_price) || 0]
                                    return Math.min(...prices)
                                })(),
                                priceCurrency: 'PHP',
                                availability: 'https://schema.org/InStock',
                            },
                        }),
                    }}
                />
            )}
            {/* Google Fonts */}
            {googleFontUrls.map(url => (
                <link key={url} rel="stylesheet" href={url} data-hh-preview-font={isPreview && customOnlyFontUrls.has(url) ? 'true' : undefined} />
            ))}
            {/* Apply heading font to all headings within this page. The dark-bg block
                is split in two: the TEXT rules stand down when the organizer picked a
                text colour (they'd otherwise outrank it), while the structural glass/
                border/header rules always apply — a dark background still needs them. */}
            <style>{`[data-hh-event] h1,[data-hh-event] h2,[data-hh-event] h3,[data-hh-event] h4{font-family:var(--font-heading)}${isDarkBg && !textColor ? `
[data-hh-event]{color:#f1f5f9}
[data-hh-event] .text-foreground,[data-hh-event] .text-muted-foreground{color:rgba(248,250,252,0.9)}
[data-hh-event] [class*=prose] p,[data-hh-event] [class*=prose] li{color:rgba(226,232,240,0.9)}
[data-hh-event] [class*=prose] h1,[data-hh-event] [class*=prose] h2,[data-hh-event] [class*=prose] h3,[data-hh-event] [class*=prose] h4,[data-hh-event] [class*=prose] strong,[data-hh-event] [class*=prose] blockquote{color:#f8fafc}
[data-hh-event] [data-hh-card] p,[data-hh-event] [data-hh-card] span{color:rgba(248,250,252,0.85)}
[data-hh-event] [data-hh-card] .text-muted-foreground{color:rgba(203,213,225,0.8)}
/* …but NOT on anything that paints its own light surface. The outline button
   is .bg-background with no text colour of its own, so it inherits: without
   this, the quantity +/- icons turn white on a white circle and vanish. */
[data-hh-event] .bg-background,[data-hh-event] .bg-card:not([data-hh-card]),[data-hh-event] .bg-popover,[data-hh-event] input,[data-hh-event] textarea,[data-hh-event] select{color:hsl(var(--foreground))}
` : ''}${isDarkBg ? `
[data-hh-event] .border-border\/50{border-color:rgba(255,255,255,0.12)}
[data-hh-event] .divide-x>*,[data-hh-event] .divide-y>*{border-color:rgba(255,255,255,0.1)}
[data-hh-event] [data-hh-card]{background:rgba(255,255,255,0.08);backdrop-filter:blur(20px);-webkit-backdrop-filter:blur(20px);border:1px solid rgba(255,255,255,0.15)${textColor ? '' : ';color:#f1f5f9'}}
/* The long-copy panel is a LIGHT surface sitting on a dark page. Every
   rule above would repaint its text for the dark ground, i.e. white on
   white, so it opts out as a block — including the glass treatment,
   which is meaningless over an opaque light panel. */
[data-hh-event] [data-hh-surface="light"],[data-hh-event] [data-hh-surface="light"] .text-foreground{color:hsl(var(--foreground))}
[data-hh-event] [data-hh-surface="light"] .text-muted-foreground{color:hsl(var(--muted-foreground))}
[data-hh-event] [data-hh-surface="light"] [class*=prose] p,[data-hh-event] [data-hh-surface="light"] [class*=prose] li,[data-hh-event] [data-hh-surface="light"] [class*=prose] h1,[data-hh-event] [data-hh-surface="light"] [class*=prose] h2,[data-hh-event] [data-hh-surface="light"] [class*=prose] h3,[data-hh-event] [data-hh-surface="light"] [class*=prose] h4,[data-hh-event] [data-hh-surface="light"] [class*=prose] strong{color:hsl(var(--foreground))}
[data-hh-event] [data-hh-surface="light"] [data-hh-card]{background:hsl(var(--muted)/0.4);backdrop-filter:none;-webkit-backdrop-filter:none;border:1px solid hsl(var(--border));color:hsl(var(--foreground))}
[data-hh-event] [data-hh-surface="light"] [data-hh-card] p,[data-hh-event] [data-hh-surface="light"] [data-hh-card] span{color:inherit}
[data-hh-event] header{background:rgba(0,0,0,0.45)!important;border-color:rgba(255,255,255,0.1)!important;backdrop-filter:blur(20px)!important;color:#fff}
[data-hh-event] header a,[data-hh-event] header span{color:#fff!important}
` : ''}`}</style>
            {panelCss && <style>{panelCss}</style>}
            {/* Art-directed theme CSS — after the base styles so theme rules win ties */}
            {(themeCss || isPreview) && <style id="hh-event-theme">{themeCss}</style>}
            {/* Organizer colour picks last (before custom CSS) so they outrank the
                theme + dark-bg rules that pin .text-foreground/.text-muted-foreground. */}
            {(textColor || headingColor) && <style>{organizerColorCss}</style>}
            {(customCss || isPreview) && <style id="hh-event-custom-css" dangerouslySetInnerHTML={{ __html: customCss }} />}
            {isPreview && <StorefrontPreviewBridge />}

            {/* Full-page background — fixed so it covers the entire scroll */}
            {bgStyle !== 'default' && (
                <EventPageBackground
                    bgStyle={bgStyle}
                    themeColor={event.theme_color || '#6366f1'}
                    coverImageUrl={event.cover_image_url || undefined}
                    bgImageUrl={bgImageUrl}
                    videoUrl={event.video_url ? (getYouTubeEmbedUrl(event.video_url) ? undefined : event.video_url) : undefined}
                        videoPosition={rawVideoPosition}
                    className="fixed inset-0 z-0"
                />
            )}
            {/* Navbar */}
            <header className="sticky top-0 z-50 w-full border-b bg-background/80 backdrop-blur-sm supports-[backdrop-filter]:bg-background/60 relative z-50">
                <div className="container mx-auto px-4 flex h-16 items-center justify-between">
                    {event.organizer ? (
                        <a href={orgHref} className="flex items-center gap-3 font-bold text-xl hover:opacity-80 transition-opacity">
                            {event.organizer.profile_photo_url ? (
                                <div className="relative w-10 h-10 rounded-full overflow-hidden border border-border">
                                    <Image
                                        src={event.organizer.profile_photo_url}
                                        alt={event.organizer.business_name}
                                        fill
                                        className="object-cover"
                                    />
                                </div>
                            ) : (
                                <div className="w-10 h-10 rounded-full bg-primary flex items-center justify-center text-primary-foreground font-bold text-lg">
                                    {event.organizer.business_name.charAt(0)}
                                </div>
                            )}
                            <span className="truncate max-w-[200px]">{event.organizer.business_name}</span>
                        </a>
                    ) : (
                        <Link href="/" className="flex items-center gap-2 font-bold text-xl">
                            <div className="bg-primary px-3 py-1 rounded-md text-primary-foreground transform -rotate-2 text-lg">
                                HANGHUT
                            </div>
                        </Link>
                    )}
                </div>
            </header>

            <main className="relative z-10">
                {/* ── POSTER-FIRST HERO ─────────────────────────────────────────
                    The poster IS the design. This used to run the cover through
                    HeroSection: a 65vh full-bleed band with object-cover, or — when
                    the organizer picked a cover-* background — the poster as
                    wallpaper with the title written on top of it.

                    Either way a portrait poster survived only as a horizontal slice
                    through its middle. On "GB LABRADOR AND THE INGLISHEROS" that cut
                    the Comedy Manila lockup off the top and "OCT 15 — MONARCH MANILA
                    · DOORS 7:00 PM" off the bottom: the parts a designer was paid to
                    put there, which the organizer then had to retype as page fields.

                    So the cover is shown WHOLE, at whatever aspect ratio it actually
                    has, with a blurred copy of itself filling the remainder. Portrait
                    posters nearly fill the frame; square and landscape covers letterbox
                    into their own colours instead of being cropped. Nothing is cut. */}
                <section className="container mx-auto px-4 pt-6 lg:pt-10 pb-12 max-w-7xl">
                    {/* items-stretch on lg, not items-start.
                        The right column's height is driven by the ticket panel, which
                        on a mixed GA + reserved-seating event is tall. With items-start
                        the poster kept its own 3:4 height and left several hundred
                        pixels of bare background beneath it — the single biggest piece
                        of dead space on the page.

                        Stretching the poster to the row height hands that area to the
                        blurred echo below, which already exists for exactly this job:
                        filling whatever the poster's own ratio does not cover. The gap
                        becomes part of the artwork instead of a hole, and nothing is
                        cropped. */}
                    <div className="grid gap-8 lg:gap-14 lg:grid-cols-[minmax(0,5fr)_minmax(0,6fr)] items-start lg:items-stretch">

                        {showHero && event.cover_image_url && (
                            <div className="relative w-full mx-auto max-w-md lg:max-w-none overflow-hidden rounded-2xl shadow-2xl ring-1 ring-black/10 dark:ring-white/10">
                                {/* Spacer, not a box: it carries the 3:4 ratio so the
                                    poster keeps its natural height as a FLOOR. Putting
                                    the ratio on the container instead would let a short
                                    right column squash the poster on simple events —
                                    stretch sets height, and an explicit height beats an
                                    aspect ratio. This way the column can only ever grow
                                    to meet a tall ticket panel, never shrink below the
                                    poster's own proportions. */}
                                <div className="aspect-[3/4] max-h-[78vh] lg:max-h-none" aria-hidden />
                                {/* Blurred, darkened echo of the poster — only ever
                                    visible where the poster's own ratio leaves a gap. */}
                                <Image
                                    src={event.cover_image_url}
                                    alt=""
                                    aria-hidden
                                    fill
                                    sizes="(max-width: 1024px) 90vw, 45vw"
                                    className="object-cover scale-110 blur-2xl brightness-[0.55] saturate-150"
                                />
                                <Image
                                    src={event.cover_image_url}
                                    alt={event.title}
                                    fill
                                    priority
                                    sizes="(max-width: 1024px) 90vw, 45vw"
                                    className="object-contain"
                                />
                            </div>
                        )}

                        <div className="min-w-0 space-y-6">
                            {event.organizer && (
                                <a
                                    href={orgHref}
                                    className="inline-flex items-center gap-3 hover:opacity-80 transition-opacity"
                                >
                                    {event.organizer.profile_photo_url ? (
                                        <div className="relative w-9 h-9 rounded-full overflow-hidden border border-border/60 shrink-0">
                                            <Image src={event.organizer.profile_photo_url} alt={event.organizer.business_name} fill className="object-cover" />
                                        </div>
                                    ) : (
                                        <div className="w-9 h-9 rounded-full bg-primary text-primary-foreground flex items-center justify-center font-bold shrink-0">
                                            {event.organizer.business_name.charAt(0)}
                                        </div>
                                    )}
                                    <span className="leading-tight">
                                        <span className="block font-semibold">{event.organizer.business_name}</span>
                                        <span className="block text-xs text-muted-foreground">presents</span>
                                    </span>
                                </a>
                            )}

                            <div className="flex flex-wrap gap-2">
                                <span data-hh-badge className="bg-foreground/10 text-xs font-bold uppercase tracking-widest px-3 py-1 rounded-full">
                                    {event.event_type || 'Event'}
                                </span>
                                {event.is_featured && (
                                    <span data-hh-badge className="bg-yellow-400/90 text-yellow-900 text-xs font-bold uppercase tracking-widest px-3 py-1 rounded-full">
                                        Featured
                                    </span>
                                )}
                            </div>

                            {/* Sized against the column, not the viewport: a 12vw title
                                next to a poster collides with it on wide screens. */}
                            <h1
                                data-hh-title
                                className="font-black leading-[0.95] tracking-tight text-4xl sm:text-5xl lg:text-6xl break-words"
                                style={{ fontFamily: 'var(--font-heading)' }}
                            >
                                {event.title}
                            </h1>

                            <div className="flex flex-col sm:flex-row sm:flex-wrap gap-x-8 gap-y-3 text-sm">
                                <span className="inline-flex items-start gap-2.5">
                                    <Calendar className="h-4 w-4 mt-0.5 shrink-0 text-muted-foreground" />
                                    <span className="font-medium">{whenFull}</span>
                                </span>
                                {event.venue_name && (
                                    <span className="inline-flex items-start gap-2.5">
                                        <MapPin className="h-4 w-4 mt-0.5 shrink-0 text-muted-foreground" />
                                        <span>
                                            <span className="block font-medium">{event.venue_name}</span>
                                            {event.address && <span className="block text-muted-foreground">{event.address}</span>}
                                        </span>
                                    </span>
                                )}
                            </div>

                            {showCountdown && (
                                <EventCountdown targetDate={event.start_datetime} label={countdownLabel} tone="light" />
                            )}
                            {showSocialProof && recentNames.length > 0 && (
                                <SocialProofTicker names={recentNames} tone="light" />
                            )}

                            {/* Tickets sit WITH the poster rather than in a sidebar
                                beside the body copy: deciding to buy happens here. */}
                            {showTickets && <TicketsSection />}

                            <div className="pt-1">
                                <ShareButton title={event.title} description={event.description} eventId={event.id} dark={isDarkBg} />
                            </div>
                        </div>
                    </div>
                </section>

                {/* Long copy drops onto its own panel so it stays readable over a
                    cover background, the way the marquee layout already does. */}
                <div {...panelProps}>
                    <div className="container mx-auto px-4 py-12 lg:py-16 max-w-5xl space-y-10">
                        {/* About and Details read as one band: copy on the left, the
                            when/where card on the right. Paired only when BOTH are
                            visible, and emitted at whichever comes first in the
                            organizer's own section order, so a custom order is still
                            honoured rather than silently rewritten. */}
                        {(() => {
                            const pair = mainContentOrder.includes('about') && mainContentOrder.includes('details')
                            const anchor = pair
                                ? (mainContentOrder.indexOf('about') < mainContentOrder.indexOf('details') ? 'about' : 'details')
                                : null
                            return bodyOrder.map(sectionId => {
                                if (pair && (sectionId === 'about' || sectionId === 'details') && sectionId !== anchor) {
                                    return null
                                }
                                if (pair && sectionId === anchor) {
                                    // A two-column band balances only when the copy is
                                    // long enough to stand beside the card. With a
                                    // one-line description the heading and its sentence
                                    // float in a half-empty column next to a much taller
                                    // card, which reads as a layout fault rather than a
                                    // short description. Below the threshold we stack
                                    // instead and run when/where as a full-width strip.
                                    if (aboutIsShort) {
                                        // Stacked, but still in the organizer's own
                                        // order — the band above is a presentation
                                        // choice, not a licence to reorder their page.
                                        return (
                                            <div key="about-details">
                                                {anchor === 'about' ? (
                                                    <>
                                                        {renderSection('about', { tight: true })}
                                                        {renderSection('details', { wide: true })}
                                                    </>
                                                ) : (
                                                    <>
                                                        {renderSection('details', { wide: true })}
                                                        {renderSection('about', { tight: true })}
                                                    </>
                                                )}
                                            </div>
                                        )
                                    }
                                    return (
                                        <div key="about-details" className="grid gap-8 lg:grid-cols-[1.15fr_1fr] items-start">
                                            <div>{renderSection('about')}</div>
                                            <div>{renderSection('details')}</div>
                                        </div>
                                    )
                                }
                                return <div key={sectionId}>{renderSection(sectionId)}</div>
                            })
                        })()}
                    </div>
                </div>
            </main>

            {/* Mobile Sticky Footer Action */}
            <MobileTicketButton
                showTickets={showTickets}
                isSoldOut={isSoldOut}
                isExternal={event.is_external}
                externalUrl={externalRedirectUrl}
                eventId={event.id}
            />
        </div>
    )
}
