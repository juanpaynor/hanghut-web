import type { Viewport } from 'next'
import { notFound } from 'next/navigation'
import { unstable_noStore as noStore } from 'next/cache'
import { createClient as createSupabaseClient } from '@supabase/supabase-js'
import { TicketOrderView, type TicketOrder, type GuestDetailsSummary } from '@/components/tickets/ticket-order-view'

// Per-URL ISR: the page is keyed by an unguessable token and its content is
// effectively immutable (event, seat, QR payload). Cache it so on-sale spikes
// don't hammer the DB; live check-in status is owned by the gate scanner.
export const revalidate = 300

/**
 * Emits <meta name="color-scheme" content="only light">. Plain 'light' only
 * says the page SUPPORTS light; Android force-dark may still repaint it.
 *
 * Without it, Chrome and Samsung Internet on Android apply "force dark" to this
 * page — inverting the white ticket surfaces and lifting the QR's black modules
 * to grey. The QR component pins its own colours too, but declaring the scheme
 * at the page level stops the browser rewriting the whole ticket, not just the
 * code: the card, the seat, the ticket number and the event name all read as
 * designed. Scoped to this route, so nothing else in the app is affected.
 */
export const viewport: Viewport = { colorScheme: 'only light' }

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// Cookieless anon client — keeps this page statically cacheable (reading cookies
// would force dynamic rendering on every request).
function publicClient() {
    return createSupabaseClient(
        process.env.NEXT_PUBLIC_SUPABASE_URL!,
        process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
        { auth: { persistSession: false } }
    )
}

export default async function TicketPage({ params }: { params: Promise<{ token: string }> }) {
    const { token } = await params
    if (!UUID_RE.test(token)) notFound()

    const supabase = publicClient()
    const { data, error } = await supabase.rpc('get_ticket_order', { p_token: token })
    if (error || !data) notFound()

    // The success page links here the instant Xendit redirects, which can beat
    // the webhook that issues the tickets. Never let the "not ready yet" state
    // into the ISR cache, or "refresh in a moment" would serve it for 5 minutes.
    if (!Array.isArray((data as TicketOrder).tickets) || (data as TicketOrder).tickets.length === 0) noStore()

    // No templateOverride here — the buyer-facing page always renders the
    // organizer's saved design.
    // "Fill in later" events: how many of this buyer's guests still owe their
    // details. get_attendee_details is the same source the /d page and the
    // organizer's reminder list read. Never allowed to break the ticket page.
    let guestDetails: GuestDetailsSummary | null = null
    try {
        const { data: d } = await supabase.rpc('get_attendee_details', { p_order_token: token, p_sublink_token: null })
        const bundle = d as { found?: boolean; closed?: boolean; questions?: { answer_later?: boolean }[]; tickets?: { status?: { complete?: boolean } }[] } | null
        if (bundle?.found && !bundle.closed && (bundle.questions ?? []).some(q => q.answer_later)) {
            const all = bundle.tickets ?? []
            guestDetails = { outstanding: all.filter(s => !s.status?.complete).length, total: all.length, url: `/d/${token}` }
        }
    } catch { /* the tickets matter more than the banner */ }

    return <TicketOrderView order={data as TicketOrder} guestDetails={guestDetails} />
}
