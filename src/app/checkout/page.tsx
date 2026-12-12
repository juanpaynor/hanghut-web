import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getEventTierModes } from '@/lib/tickets/tier-modes'
import { redirect } from 'next/navigation'
import { CheckoutClient } from '@/components/checkout/checkout-client'
import { isTierOnSale, tierSaleState } from '@/lib/tickets/tier-availability'
import { loadEventNights, type SeatNight } from '@/lib/seat-map/nights'

export const dynamic = 'force-dynamic'

export default async function CheckoutPage({
    searchParams,
}: {
    searchParams: Promise<{ eventId: string; quantity: string; tierId?: string; seatIds?: string; together?: string; split?: string; occurrenceId?: string }>
}) {
    // 1. Validate params
    const { eventId, quantity, tierId, seatIds, together, split, occurrenceId } = await searchParams
    const qty = parseInt(quantity || '0')

    // Seat picker handoff: comma-separated seat UUIDs; count must match quantity
    const seatIdList = (seatIds || '').split(',').map(s => s.trim()).filter(Boolean)
    const selectedSeatIds = seatIdList.length === qty ? seatIdList : []

    if (!eventId || qty < 1) {
        redirect('/')
    }

    const supabase = await createClient()

    // Run event fetch, auth check, and subscriber discount check in parallel
    // `ticket_tiers (*)` and `registration_questions (*)` below are `*` on
    // purpose, not laziness. A named column list fails the ENTIRE query when one
    // of its columns does not exist, which couples this deploy to the migration:
    // ship the page first and CHECKOUT 500s FOR EVERY BUYER ON EVERY EVENT. With
    // `*` a column that has not landed yet simply arrives undefined, and every
    // consumer already treats that as the default. Both tables are a handful of
    // small rows per event, so the over-fetch costs nothing.
    //
    // NOTE: the comment lives out here because a /* */ inside the template
    // string is sent to PostgREST as part of the select and breaks the query.
    const [eventResult, userResult, subscriberDiscountResult] = await Promise.all([
        supabase
            .from('events')
            .select(`
                id,
                title,
                start_datetime,
                end_datetime,
                venue_name,
                ticket_price,
                cover_image_url,
                capacity,
                tickets_sold,
                theme_color,
                custom_tos,
                require_approval,
                invite_only,
                layout_config,
                organizer:partners (
                    id,
                    business_name,
                    pass_fixed_to_customer,
                    pass_percentage_to_customer,
                    fixed_fee_per_ticket,
                    pricing_model,
                    custom_percentage,
                    custom_tos
                ),
                ticket_tiers (*),
                event_terms_documents (
                    id,
                    title,
                    body,
                    is_required,
                    display_order
                ),
                registration_questions (*)
            `)
            .eq('id', eventId)
            .single(),
        supabase.auth.getUser(),
        supabase.rpc('get_subscriber_event_discount', { p_event_id: eventId }),
    ])

    const event = eventResult.data

    if (!event) {
        redirect('/')
    }

    // Reserved-seating guard, scoped to the TIER rather than the event.
    //
    // The original rule was "this event has a seat map, therefore every purchase
    // must claim seats". That was right while an event was all-or-nothing, and
    // it protects a real property: a tier whose seats exist must never be sold by
    // quantity alone, or it sells against tier capacity without claiming a seat
    // (oversell) and issues tickets with no seat (ghost tickets).
    //
    // It is wrong for a mixed event, where a standalone GA tier legitimately
    // arrives here with no seatIds — and it was already wrong for a GA ZONE (a
    // seatless section the picker sells by quantity), which has always been
    // bounced straight back to the picker it came from.
    //
    // So the question becomes per-tier, and it is the same question the money
    // path asks: only a tier that SEATS resolve to needs seat ids. 'ga' and
    // 'ga_zone' are both quantity-sold.
    const { data: seatMapRow } = await supabase
        .from('event_seat_maps')
        .select('id')
        .eq('event_id', eventId)
        .maybeSingle()

    if (seatMapRow) {
        // Fail CLOSED. No tier, or modes we could not resolve, keeps the old
        // behaviour of demanding seats. Guessing "general admission" here is the
        // one guess that sells a seated tier without a seat.
        const tierModes = tierId ? await getEventTierModes(eventId) : null
        const needsSeats = !tierId || !tierModes
            ? true
            : tierModes.get(tierId) === 'seated'

        if (needsSeats && selectedSeatIds.length !== qty) {
            redirect(`/events/${eventId}?error=select_seats`)
        }
    }

    // Multi-night seated events: which night these seats are for.
    //
    // Only seats carry a night. A GA ticket on a night event stays a plain
    // ticket (GA is not split per night), so the night is ignored without seats.
    //
    // Display only -- create-purchase-intent re-checks the night belongs to the
    // event and is still on sale (NIGHT_NOT_ON_SALE), and assign_seats_to_intent
    // re-checks every seat against that night. But a seated order on a night
    // event with NO valid night is sent back to choose one here, because the
    // database would refuse it at the very end (NIGHT_REQUIRED) after the buyer
    // had typed everything in.
    let night: SeatNight | null = null
    if (seatMapRow && selectedSeatIds.length > 0) {
        const nights = await loadEventNights(supabase, eventId)
        if (nights.hasNights) {
            night = nights.onSale.find(n => n.id === occurrenceId) ?? null
            if (!night) redirect(`/events/${eventId}?error=select_seats`)
        }
    }

    // Labels for the "Your seats" card. Display-only: the RPC re-verifies the
    // holds at intent time, so nothing here is trusted for anything but copy.
    let selectedSeats: { id: string; label: string; row: string; seat: number; section: string }[] = []
    if (selectedSeatIds.length > 0) {
        const { data: seatRows } = await createAdminClient()
            .from('seats')
            .select('id, label, row_label, seat_number, section:event_sections(label)')
            .in('id', selectedSeatIds)
        selectedSeats = (seatRows ?? []).map((r: any) => ({
            id: r.id, label: r.label, row: r.row_label, seat: r.seat_number,
            section: (Array.isArray(r.section) ? r.section[0] : r.section)?.label ?? '',
        })).sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }))
    }
    const seatArrangement = together
        ? { together, split: (split || '').split(',').map(n => parseInt(n)).filter(n => n > 0) }
        : null

    // Resolve custom TOS: event-level overrides organizer-level
    const org = Array.isArray(event.organizer) ? event.organizer[0] : event.organizer
    const customTos = event.custom_tos || org?.custom_tos || null
    // Additional, separately-accepted documents (waiver, privacy consent, …).
    // Event-level only: these are per-event agreements, so there is deliberately
    // no organizer-level fallback the way custom_tos has.
    const termsDocuments = [...((event as any).event_terms_documents || [])]
        .sort((a: any, b: any) => (a.display_order ?? 0) - (b.display_order ?? 0))
    const organizerName = org?.business_name || 'Organizer'

    // 3. Resolve Tier
    let tierToUse = null

    if (tierId) {
        tierToUse = event.ticket_tiers?.find((t: any) => t.id === tierId) || null
        // An un-buyable tier is still reachable directly — a stale tab, a
        // bookmarked checkout URL, the embed widget. create-purchase-intent
        // rejects it, but bounce here so the buyer reads the reason on the event
        // page instead of filling in a form that was always going to fail.
        //
        // Carries WHICH state, because the three are not interchangeable to the
        // person reading them: "come back Friday" and "you missed it" lead to
        // completely different next actions.
        const state = tierSaleState(tierToUse ?? {})
        if (tierToUse && state !== 'on_sale') {
            redirect(`/events/${eventId}?tier=${state}`)
        }
    }

    // Fallback: If no tierId specified, check if event has tiers and use the first one (General Admission usually)
    // Or if event has no tiers, use event-level data
    if (!tierToUse) {
        // If tiers exist, default to the cheapest active one? Or just the first one?
        const activeTiers = event.ticket_tiers?.filter((t: any) => isTierOnSale(t)) || []
        if (activeTiers.length > 0) {
            tierToUse = activeTiers[0]
        } else {
            // Backward compatibility for old events without tiers
            tierToUse = {
                id: null,
                name: 'General Admission',
                price: event.ticket_price,
                quantity_total: event.capacity,
                quantity_sold: event.tickets_sold
            }
        }
    }

    // 4. User State (already fetched in parallel above)
    const user = userResult.data?.user ?? null

    // 5a. Subscriber discount (only meaningful for logged-in users)
    const subscriberDiscount = user && subscriberDiscountResult.data?.has_discount
        ? subscriberDiscountResult.data
        : null

    // 5. Check Availability (use real-time count from tickets table using adminClient to bypass RLS)
    const adminClient = createAdminClient()
    let dbQuery = adminClient
        .from('tickets')
        .select('*', { count: 'exact', head: true })
        .eq('event_id', eventId)
        .not('status', 'in', '("available","refunded")')

    if (tierToUse?.id) {
        dbQuery = dbQuery.eq('tier_id', tierToUse.id)
    }

    const { count: realSoldTicketsCount } = await dbQuery
    const actualSold = realSoldTicketsCount || 0
    const availableTickets = tierToUse.quantity_total - actualSold

    if (availableTickets < qty) {
        redirect(`/events/${eventId}?error=sold_out`)
    }

    // If the buyer already has an approved registration for this event, surface it
    // so checkout skips re-registration (which would error "already registered")
    // and the question step. Covers returning approved users (new session/device).
    let approvedRegistrationId: string | null = null
    if (user && (event.require_approval || event.invite_only)) {
        const { data: reg } = await adminClient
            .from('event_registrations')
            .select('id')
            .eq('event_id', eventId)
            .eq('user_id', user.id)
            .in('status', ['approved', 'auto_approved'])
            .order('created_at', { ascending: false })
            .limit(1)
            .maybeSingle()
        approvedRegistrationId = reg?.id ?? null
    }

    return (
        <div className="min-h-screen bg-muted/30">
            <header className="bg-background border-b sticky top-0 z-10">
                <div className="container mx-auto px-4 py-4 flex items-center justify-between">
                    <h1 className="font-headline font-bold text-xl">
                        Checkout
                    </h1>
                    <div className="text-sm text-muted-foreground">
                        Secure Payment by Xendit
                    </div>
                </div>
            </header>

            <main className="container mx-auto px-4 py-8">
                <CheckoutClient
                    event={event}
                    quantity={qty}
                    user={user}
                    tier={tierToUse}
                    customTos={customTos}
                    termsDocuments={termsDocuments}
                    organizerName={organizerName}
                    registrationQuestions={(event.registration_questions || []).sort((a: any, b: any) => a.display_order - b.display_order)}
                    subscriberDiscount={subscriberDiscount}
                    selectedSeatIds={selectedSeatIds}
                    selectedSeats={selectedSeats}
                    seatArrangement={seatArrangement}
                    night={night}
                    approvedRegistrationId={approvedRegistrationId}
                    attendeeHeading={(event as any).layout_config?.registration?.attendee_heading ?? null}
                />
            </main>
        </div>
    )
}
