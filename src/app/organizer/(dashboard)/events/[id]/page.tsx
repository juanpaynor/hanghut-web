import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getPresaleEmailCopy } from '@/lib/organizer/presale-announce-actions'
import { redirect, notFound } from 'next/navigation'
import Link from 'next/link'
import { UserCheck } from 'lucide-react'
import { EventDashboardTabs } from '@/components/organizer/event-dashboard-tabs'
import { resolvePlatformPct, resolveFixedFee } from '@/lib/payment/platform-fees'
import { getEventEarnings } from '@/lib/organizer/event-earnings'
import { getAuthUser, getPartner } from '@/lib/auth/cached'
import { partnerOrigin } from '@/lib/events/urls'

export const dynamic = 'force-dynamic'

interface EditEventPageProps {
    params: Promise<{
        id: string
    }>
}

export default async function EditEventPage({ params }: EditEventPageProps) {
    const { id } = await params

    // Cached — layout already resolved these
    const { user } = await getAuthUser()
    if (!user) {
        redirect('/organizer/login')
    }

    const partner = await getPartner(user.id)
    if (!partner) {
        redirect('/organizer')
    }

    const supabase = await createClient()

    // Fetch event (needed before parallel queries for the organizer_id check)
    const { data: event } = await supabase
        .from('events')
        .select('*')
        .eq('id', id)
        .eq('organizer_id', partner.id)
        .single()

    if (!event) {
        notFound()
    }

    // ─── PARALLEL: partner pricing + all event-dependent queries in ONE round-trip ─────
    // (partnerPricing was a separate await; folded in here. Analytics/customers/email
    // are no longer fetched here — they load lazily when the Analytics tab is opened.)
    const { getEventAttendees } = await import('@/lib/organizer/attendee-actions')
    const { getPromoCodes } = await import('@/lib/organizer/promo-actions')
    const { getRegistrationQuestions } = await import('@/lib/organizer/registration-actions')
    const { getEventRegistrations, getEventAnswerStats } = await import('@/lib/organizer/registration-management-actions')
    const { getStatusLinks } = await import('@/lib/organizer/status-link-actions')

    const [
        { data: partnerPricing },
        { data: rawTiers },
        { data: tierTickets },
        // `total` is the UNPAGINATED count. Without it the client seeded its total
        // from initialAttendees.length (one page = 20), so totalPages computed to 1
        // and the pager was hidden — stranding every attendee past the first page.
        { attendees, total: attendeeTotal },
        { data: promoCodes },
        { data: statsRows },
        registrationQuestions,
        initialRegistrations,
        initialAnswerStats,
        { data: rawSubscriptionTiers },
        { data: rawExistingDiscounts },
        { data: onlineAccess },
        statusLinksResult,
        earnings,
    ] = await Promise.all([
        // Partner pricing (fields not already on the cached partner)
        supabase
            .from('partners')
            .select('custom_percentage, pricing_model, pass_fixed_to_customer, pass_percentage_to_customer, fixed_fee_per_ticket')
            .eq('id', partner.id)
            .single(),

        // Ticket tiers
        supabase
            .from('ticket_tiers')
            .select('*')
            .eq('event_id', id)
            .order('sort_order', { ascending: true }),

        // Per-tier sold counts
        supabase
            .from('tickets')
            .select('tier_id')
            .eq('event_id', id)
            .not('status', 'in', '("available","refunded","reserved")'),

        // Attendees
        getEventAttendees(id),

        // Promo codes
        getPromoCodes(id),

        // Ticket stats (sold / checked-in / revenue / refunded) — one aggregate RPC
        // instead of fetching every ticket row (+ intent join) and summing in JS.
        supabase.rpc('get_event_ticket_stats', { p_event_id: id }),

        // Registration questions
        getRegistrationQuestions(id),

        // Registration requests
        getEventRegistrations(id),

        // Per-question answer analytics — whole-event aggregates from SQL, so
        // this is a few hundred bytes no matter how large the event gets.
        getEventAnswerStats(id),

        // Partner's subscription tiers (for subscriber discounts section)
        supabase
            .from('subscription_tiers')
            .select('id, name, price_monthly, is_active')
            .eq('partner_id', partner.id)
            .order('price_monthly', { ascending: true }),

        // Existing subscriber discounts for this event
        supabase
            .from('event_subscription_discounts')
            .select('subscription_tier_id, discount_type, discount_value, max_tickets')
            .eq('event_id', id),

        // The joining link for an online event. It is deliberately NOT a column on
        // `events` (that table is anon-readable), so the edit form has to be handed
        // it separately — otherwise editing an online event would show an empty
        // field and wipe the saved link on save.
        supabase
            .from('event_online_access')
            .select('join_url')
            .eq('event_id', id)
            .maybeSingle(),

        // Shared read-only status links. Cheap (one indexed read) and it keeps the
        // Overview tab a single server round trip rather than a client fetch.
        getStatusLinks(id),

        // Net of fees, from the same column the wallet pays out on. Here rather
        // than in the client so the overview stays one server round trip.
        getEventEarnings(id),
    ])

    // Pre-registration head count, for the presale panel on the Tickets tab.
    // Deliberately NOT folded into the Promise.all above: that array and its
    // destructuring have to stay index-aligned by hand, and getting that wrong
    // silently hands one query's result to another variable. Two head-only
    // counts cost nothing. `pending` is only ever non-zero when the event also
    // requires approval, and it is shown because an unreviewed pre-registrant
    // is a dead link at the exact moment they try to buy.
    // Guest-list size, only for invite-only events. Admin client because the
    // event_invites policy admits the partner OWNER only, so a team manager
    // would read 0 and be told their full guest list is empty. Ownership of
    // this event was already established by the organizer_id read above.
    // Paper tickets: only events on the pilot list get the tab. Admin client
    // because distribution_events has no grants for signed-in users (every read
    // goes through the dist_* functions, which check the role themselves).
    // Ownership of this event was already established above.
    const { data: distRow } = await createAdminClient()
        .from('distribution_events')
        .select('status')
        .eq('event_id', id)
        .maybeSingle()

    const inviteCountQuery = event.invite_only
        ? createAdminClient()
            .from('event_invites')
            .select('id', { count: 'exact', head: true })
            .eq('event_id', id)
        : Promise.resolve({ count: null as number | null })

    const [presaleCleared, presalePending, presaleConv, presaleCopy, inviteCountRes] = await Promise.all([
        supabase.from('event_registrations').select('id', { count: 'exact', head: true })
            .eq('event_id', id).in('status', ['approved', 'auto_approved']),
        supabase.from('event_registrations').select('id', { count: 'exact', head: true })
            .eq('event_id', id).eq('status', 'pending'),
        // How many of the list actually bought, and whether there are enough
        // tickets for them. Counts PEOPLE, not registration rows, so the
        // denominator is not inflated by anyone who registered twice.
        supabase.rpc('presale_conversion', { p_event_id: id }),
        // The two presale emails with the defaults already resolved, so the
        // editor opens on exactly what would be sent rather than empty boxes.
        getPresaleEmailCopy(id),
        inviteCountQuery,
    ])

    const stats = statsRows?.[0] ?? { sold_count: 0, checked_in_count: 0, gross_revenue: 0, refunded_amount: 0 }
    const ticketsSold = Number(stats.sold_count) || 0
    const checkedInCount = Number(stats.checked_in_count) || 0
    const totalRevenue = Number(stats.gross_revenue) || 0
    const refundedAmount = Number(stats.refunded_amount) || 0

    // ─── COMPUTE from parallel results ────────────────────────────────

    const tierCountMap = new Map<string, number>()
    tierTickets?.forEach((t: any) => {
        if (t.tier_id) {
            tierCountMap.set(t.tier_id, (tierCountMap.get(t.tier_id) || 0) + 1)
        }
    })

    const tiers = (rawTiers || []).map(tier => ({
        ...tier,
        quantity_sold: tierCountMap.get(tier.id) ?? tier.quantity_sold ?? 0
    }))

    const commissionRate = resolvePlatformPct(
        partnerPricing?.custom_percentage != null ? Number(partnerPricing.custom_percentage) : null
    ) / 100

    // The check-in desk is a FREE-event tool: it admits people by typed email,
    // which is not proof of a ticket. Ticketed events check in through the
    // scanner or the box office, so the link simply isn't offered for them.
    // Mirrors event_is_free() — kept in sync by both reading price > 0.
    const isFreeEvent =
        !tiers.some((t: { price: number | string | null }) => Number(t.price ?? 0) > 0) &&
        Number((event as { ticket_price?: number | string | null }).ticket_price ?? 0) === 0

    const statusLinks = statusLinksResult.links ?? []
    // Whether THIS viewer may mint a status link. Resolved server-side next to
    // the links themselves, because the create form used to render for every
    // viewer of this page and the database then refused scanners, finance seats
    // and platform admins with an unexplained "Could not create link".
    const canCreateStatusLinks = statusLinksResult.canCreate === true
    // Every public link on this page -- event link, QR, tagged links, status
    // pages -- is built from this. It used to be hardcoded to the platform
    // origin, so an organizer with a verified custom domain was handed
    // hanghut.com links by their own dashboard. partnerOrigin() prefers their
    // domain, then their subdomain, and only then ours.
    const baseUrl = partnerOrigin(partner)

    return (
        <div className="p-8 pb-20">
            <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
                <div>
                    <h1 className="text-3xl font-bold">{event.title}</h1>
                    <p className="text-muted-foreground">Manage your event, view stats, and edit details.</p>
                </div>

                {isFreeEvent && (
                    <Link
                        href={`/checkin/${event.id}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex shrink-0 items-center gap-2 rounded-lg border border-border bg-card px-4 py-2.5 text-sm font-medium transition-colors hover:bg-accent"
                    >
                        <UserCheck className="h-4 w-4" />
                        Open check-in desk
                    </Link>
                )}
            </div>

            <EventDashboardTabs
                statusLinks={statusLinks}
                canCreateStatusLinks={canCreateStatusLinks}
                baseUrl={baseUrl}
                distributionEnabled={!!distRow}
                partnerId={partner.id}
                commissionRate={commissionRate}
                event={{ ...event, online_url: onlineAccess?.join_url ?? null }}
                eventId={event.id}
                tiers={tiers || []}
                initialAttendees={attendees}
                initialAttendeeTotal={attendeeTotal}
                presaleCleared={presaleCleared.count ?? 0}
                presalePending={presalePending.count ?? 0}
                inviteCount={inviteCountRes.count ?? null}
                presaleConversion={(presaleConv.data as any) ?? null}
                presaleEmailCopy={'error' in presaleCopy ? null : presaleCopy}
                organizerEmail={user.email ?? ''}
                promoCodes={promoCodes || []}
                stats={{
                    totalRevenue,
                    refundedAmount,
                    ticketsSold: ticketsSold || 0,
                    totalCapacity: event.capacity || 0,
                    checkedInCount,
                    earnings,
                }}
                passFixedToCustomer={partnerPricing?.pass_fixed_to_customer ?? true}
                passPercentageToCustomer={partnerPricing?.pass_percentage_to_customer ?? false}
                fixedFeePerTicket={resolveFixedFee(
                    partnerPricing?.fixed_fee_per_ticket != null ? Number(partnerPricing.fixed_fee_per_ticket) : null
                )}
                initialQuestions={registrationQuestions}
                initialRegistrations={initialRegistrations}
                initialAnswerStats={initialAnswerStats}
                subscriptionTiers={rawSubscriptionTiers || []}
                existingDiscounts={rawExistingDiscounts || []}
                subscriptionsEnabled={(partner as any).subscriptions_enabled === true}
                merchEnabled={(partner as any).merch_enabled === true}
            />
        </div>
    )
}
