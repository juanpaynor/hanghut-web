"use client"

import { useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Button } from '@/components/ui/button'
import { EventStoryFrames } from '@/components/organizer/event-story-frames'
import { EventForm } from '@/components/organizer/event-form'
import { TicketTiersManager } from '@/components/organizer/ticket-tiers-manager'
import { GuestListPanel } from '@/components/organizer/guest-list-panel'
import { AttendeeManager } from '@/components/organizer/attendee-manager'
import { MissingDetailsPanel } from '@/components/organizer/missing-details-panel'
import { PromoCodeManager } from '@/components/organizer/promo-code-manager'
import { PresaleManager } from '@/components/organizer/presale-manager'
import { CheckInStats } from '@/components/organizer/check-in-stats'
import { EventDashboardOverview } from '@/components/organizer/event-dashboard-overview'
import { StatusLinksManager } from '@/components/organizer/status-links-manager'
import type { StatusLink } from '@/lib/organizer/status-link-actions'
import { StorefrontCustomizationForm } from '@/components/organizer/storefront-customization-form'
import { SeatMapTab } from '@/components/organizer/seat-map-tab'
import { AnalyticsTabLazy } from '@/components/organizer/analytics-tab-lazy'
import { EventShareTab } from '@/components/organizer/event-share-tab'
import { EventFeedbackTab } from '@/components/organizer/event-feedback-tab'
import { EventDistributionTab } from '@/components/organizer/event-distribution-tab'
import { AlertTriangle, FileText, Ticket, Users, LayoutDashboard, Palette, Armchair, ExternalLink, ClipboardList, UserCheck, Mail, BarChart2, Share2, Star, Printer } from 'lucide-react'
import { EventInvitesManager } from '@/components/organizer/event-invites-manager'
import { Attendee } from '@/lib/organizer/attendee-actions'
import { PromoCode } from '@/lib/organizer/promo-actions'
import { RegistrationQuestionsManager, RegistrationQuestion } from '@/components/organizer/registration-questions-manager'
import { RegistrationsManager } from '@/components/organizer/registrations-manager'
import { RegistrationsPage, AnswerStats } from '@/lib/organizer/registration-management-actions'
import { type SubscriptionTierBasic, type ExistingDiscount } from '@/components/organizer/subscriber-discounts-section'
import { formatInManila } from '@/lib/datetime'
import type { EventEarnings } from '@/lib/organizer/event-earnings'

interface EventDashboardTabsProps {
    /** Paper tickets are switched on for this event (distribution_events row). */
    distributionEnabled?: boolean
    partnerId: string
    commissionRate: number
    event: any
    eventId: string
    tiers: any[]
    initialAttendees: Attendee[]
    /** Unpaginated attendee count — drives the pager. NOT initialAttendees.length. */
    initialAttendeeTotal: number
    /** Pre-registrants cleared to buy, and (approval events only) still unreviewed. */
    presaleCleared: number
    presalePending: number
    /** Guest-list size on an invite-only event; null when the event is not invite-only. */
    inviteCount?: number | null
    /** {on_list, bought, tickets_left, capped} from presale_conversion. */
    presaleConversion: { on_list: number; bought: number; tickets_left: number; capped: boolean } | null
    /** The presale emails with defaults filled in, and where a test send goes. */
    presaleEmailCopy: { reminder: { subject: string; html: string }; announcement: { subject: string; html: string }; customised: boolean } | null
    organizerEmail: string
    promoCodes: PromoCode[]
    stats: {
        totalRevenue: number
        ticketsSold: number
        totalCapacity: number
        checkedInCount: number
        refundedAmount?: number
        /** Net of platform + gateway fees. See lib/organizer/event-earnings. */
        earnings?: EventEarnings
    }
    passFixedToCustomer: boolean
    passPercentageToCustomer: boolean
    fixedFeePerTicket: number
    initialQuestions: RegistrationQuestion[]
    initialRegistrations: RegistrationsPage
    initialAnswerStats?: AnswerStats | null
    subscriptionTiers?: SubscriptionTierBasic[]
    existingDiscounts?: ExistingDiscount[]
    subscriptionsEnabled?: boolean
    merchEnabled?: boolean
    statusLinks?: StatusLink[]
    canCreateStatusLinks?: boolean
    baseUrl?: string
}

export function EventDashboardTabs({
    partnerId,
    commissionRate,
    event,
    eventId,
    tiers,
    initialAttendees,
    initialAttendeeTotal,
    presaleCleared,
    presalePending,
    inviteCount = null,
    presaleConversion,
    presaleEmailCopy,
    organizerEmail,
    promoCodes,
    stats,
    passFixedToCustomer,
    passPercentageToCustomer,
    fixedFeePerTicket,
    initialQuestions,
    initialRegistrations,
    initialAnswerStats = null,
    subscriptionTiers = [],
    existingDiscounts = [],
    subscriptionsEnabled = false,
    merchEnabled = false,
    statusLinks = [],
    canCreateStatusLinks = false,
    baseUrl = '',
    distributionEnabled = false,
}: EventDashboardTabsProps) {
    // Registrations exist for ANY event with questions (auto-approve just skips
    // the review step), not only approval-gated ones. Gating the tab on
    // require_approval hid every auto-approved answer from the organizer.
    //
    // Invite-only is an approval flow too: anyone not on the guest list lands in
    // 'pending' and waits for the organizer (submit_event_request). It used to
    // get the plain "Responses" list with no Pending queue, so on an event with
    // an empty guest list the people waiting had nowhere obvious to be approved.
    const approvalFlow = !!event.require_approval || !!event.invite_only
    const showRegistrations = approvalFlow || initialQuestions.length > 0 || initialRegistrations.counts.total > 0
    // Invite-only with nobody on the list = every single guest needs a manual
    // approval, which organizers do not expect (they switch it on meaning
    // "private"). Not shown once the event is over: nothing left to fix.
    const eventOver = event.start_datetime
        ? new Date(event.end_datetime ?? event.start_datetime).getTime() < Date.now() - 12 * 3600_000
        : false
    const emptyGuestList = !!event.invite_only && inviteCount === 0 && !eventOver
    // A mixed event sells part of its inventory off the seat map, so it needs
    // the Seat Map tab just as much as a fully assigned-seating one.
    const usesSeatMap = event.seating_type === 'assigned_seating' || event.seating_type === 'mixed'

    /**
     * ?tab= opens a specific tab.
     *
     * The tab was local state only, so nothing could link INTO it — which is
     * why the post-publish screen's "Embed widget" button had to send people
     * to a global page where they re-picked the event they had just made.
     *
     * Validated against the tabs this event actually renders: a stale or
     * hand-typed ?tab=seatmap on a general-admission event would otherwise
     * select a trigger that does not exist and show a blank page.
     */
    const searchParams = useSearchParams()
    const available = new Set([
        'overview', 'analytics', 'attendees', 'tickets', 'edit', 'design', 'share', 'questions',
        ...(showRegistrations ? ['registrations'] : []),
        ...(event.invite_only ? ['invites'] : []),
        ...(usesSeatMap ? ['seatmap'] : []),
        // External events sell elsewhere, so there is nobody of ours to ask.
        ...(!event.is_external ? ['feedback'] : []),
        ...(distributionEnabled ? ['distribution'] : []),
    ])
    const requested = searchParams.get('tab')
    const [activeTab, setActiveTab] = useState(
        requested && available.has(requested) ? requested : 'overview',
    )

    return (
        <Tabs value={activeTab} onValueChange={setActiveTab} className="w-full">
            {emptyGuestList && (
                <div
                    role="status"
                    className="mb-4 flex flex-col gap-3 rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 sm:flex-row sm:items-start"
                >
                    <AlertTriangle className="h-5 w-5 shrink-0 text-amber-600 dark:text-amber-400" />
                    <div className="min-w-0 flex-1">
                        <p className="font-semibold text-amber-950 dark:text-amber-100">
                            Nobody gets in until you add guests
                        </p>
                        <p className="mt-1 text-sm text-amber-900/90 dark:text-amber-100/80">
                            This event is invite-only, but your guest list is empty. So everyone who asks to come
                            has to wait for you to approve them, one by one.
                            {presalePending > 0 && (
                                <>
                                    {' '}
                                    <strong>
                                        {presalePending === 1
                                            ? '1 person is waiting right now.'
                                            : `${presalePending} people are waiting right now.`}
                                    </strong>
                                </>
                            )}
                        </p>
                        <p className="mt-1 text-sm text-amber-900/90 dark:text-amber-100/80">
                            Just wanted the event private? Turn off invite-only in Edit Details and people can
                            RSVP straight away.
                        </p>
                        <div className="mt-3 flex flex-wrap gap-2">
                            {presalePending > 0 && (
                                <Button size="sm" onClick={() => setActiveTab('registrations')}>
                                    Review {presalePending === 1 ? 'request' : `${presalePending} requests`}
                                </Button>
                            )}
                            <Button
                                size="sm"
                                variant={presalePending > 0 ? 'outline' : 'default'}
                                onClick={() => setActiveTab('invites')}
                            >
                                Add guests
                            </Button>
                            <Button size="sm" variant="ghost" onClick={() => setActiveTab('edit')}>
                                Edit details
                            </Button>
                        </div>
                    </div>
                </div>
            )}
            <TabsList className="flex flex-wrap h-auto w-full max-w-5xl justify-start gap-1 bg-muted/50 p-1">
                <TabsTrigger value="overview" className="flex items-center gap-2">
                    <LayoutDashboard className="h-4 w-4" />
                    Overview
                </TabsTrigger>
                <TabsTrigger value="analytics" className="flex items-center gap-2">
                    <BarChart2 className="h-4 w-4" />
                    Analytics
                </TabsTrigger>
                <TabsTrigger value="attendees" className="flex items-center gap-2">
                    <Users className="h-4 w-4" />
                    Attendees
                </TabsTrigger>
                <TabsTrigger value="tickets" className="flex items-center gap-2">
                    <Ticket className="h-4 w-4" />
                    Tickets
                </TabsTrigger>
                <TabsTrigger value="edit" className="flex items-center gap-2">
                    <FileText className="h-4 w-4" />
                    Edit Details
                </TabsTrigger>
                <TabsTrigger value="design" className="flex items-center gap-2">
                    <Palette className="h-4 w-4" />
                    Design
                </TabsTrigger>
                <TabsTrigger value="share" className="flex items-center gap-2">
                    <Share2 className="h-4 w-4" />
                    Share
                </TabsTrigger>
                <TabsTrigger value="questions" className="flex items-center gap-2">
                    <ClipboardList className="h-4 w-4" />
                    Questions
                </TabsTrigger>
                {showRegistrations && (
                    <TabsTrigger value="registrations" className="flex items-center gap-2">
                        <UserCheck className="h-4 w-4" />
                        {approvalFlow ? 'Registrations' : 'Responses'}
                        {initialRegistrations.counts.pending > 0 && (
                            <span className="ml-1 bg-amber-500 text-white text-xs rounded-full h-4 w-4 flex items-center justify-center font-bold">
                                {initialRegistrations.counts.pending}
                            </span>
                        )}
                    </TabsTrigger>
                )}
                {event.invite_only && (
                    <TabsTrigger value="invites" className="flex items-center gap-2">
                        <Mail className="h-4 w-4" />
                        Invites
                    </TabsTrigger>
                )}
                {usesSeatMap && (
                    <TabsTrigger value="seatmap" className="flex items-center gap-2">
                        <Armchair className="h-4 w-4" />
                        Seat Map
                    </TabsTrigger>
                )}
                {!event.is_external && (
                    <TabsTrigger value="feedback" className="flex items-center gap-2">
                        <Star className="h-4 w-4" />
                        Feedback
                    </TabsTrigger>
                )}
                {distributionEnabled && (
                    <TabsTrigger value="distribution" className="flex items-center gap-2">
                        <Printer className="h-4 w-4" />
                        Paper tickets
                    </TabsTrigger>
                )}
            </TabsList>

            <TabsContent value="overview" className="mt-6 animate-in fade-in-50 duration-300 space-y-8">
                <EventDashboardOverview event={event} stats={stats} />
                {/* External events sell elsewhere, so there are no numbers of ours
                    worth sharing — the status page would read all zeroes. */}
                {!event.is_external && (
                    <StatusLinksManager
                        eventId={eventId}
                        baseUrl={baseUrl}
                        initialLinks={statusLinks}
                        canCreate={canCreateStatusLinks}
                    />
                )}
                {/* On the overview rather than under Share, because the frame is
                    something the organizer SETS UP once while preparing the event,
                    not something they hand out. Share is a drawer of links to copy;
                    the frame is configuration, and it was being missed in there.
                    Not gated on is_external: an external event still has attendees
                    at a venue, and the frame is what they post from it. */}
                <EventStoryFrames eventId={eventId} coverImageUrl={event.cover_image_url} />
            </TabsContent>

            <TabsContent value="analytics" className="mt-6 animate-in fade-in-50 duration-300">
                <AnalyticsTabLazy eventId={eventId} />
            </TabsContent>

            <TabsContent value="attendees" className="mt-6 animate-in fade-in-50 duration-300 space-y-8">
                {/* Above the list on purpose: an attendee with no details of their
                    own is indistinguishable from any other row in the table, and
                    on one event 55% of tickets were in that state. */}
                <MissingDetailsPanel eventId={eventId} publicBaseUrl={baseUrl || undefined} />
                <CheckInStats eventId={eventId} />
                {/* Above the ticket-level list on purpose: on an event with
                    multi-person tickets the per-TICKET list understates the room,
                    so the per-PERSON list is the one the door actually wants.
                    Renders nothing at all unless attendee names are collected. */}
                <GuestListPanel eventId={eventId} />
                <div className="border-t pt-8">
                    <h3 className="text-xl font-semibold mb-4">Attendee List</h3>
                    <AttendeeManager
                        publicBaseUrl={baseUrl || undefined}
                        eventId={eventId}
                        initialAttendees={initialAttendees}
                        initialTotal={initialAttendeeTotal}
                        eventTitle={event.title}
                        eventDate={formatInManila(event.start_datetime, {
                            year: 'numeric',
                            month: 'long',
                            day: 'numeric'
                        })}
                        eventVenue={event.venue_name || 'TBA'}
                    />
                </div>
            </TabsContent>

            <TabsContent value="tickets" className="mt-6 animate-in fade-in-50 duration-300 space-y-8">
                {event.is_external ? (
                    <div className="flex flex-col items-center justify-center py-16 text-center text-muted-foreground border-2 border-dashed rounded-xl">
                        <ExternalLink className="h-10 w-10 mb-3 opacity-40" />
                        <p className="font-semibold text-foreground">External Ticketing Event</p>
                        <p className="text-sm mt-1 max-w-sm">Ticket tiers and promo codes are managed by your external ticketing provider, not HangHut.</p>
                    </div>
                ) : (
                    <div className="grid gap-8">
                        {/* Above the tiers on purpose. The per-tier sale windows
                            below answer "when does THIS ticket type open"; this
                            answers "when does the event open, and to whom", which
                            is the question an organizer asks first. Putting them
                            on separate screens is how someone sets one and
                            wonders why the other still blocks them. */}
                        <PresaleManager
                            eventId={eventId}
                            presaleStartsAt={event?.presale_starts_at ?? null}
                            publicSaleStartsAt={event?.public_sale_starts_at ?? null}
                            registrationClosesAt={event?.presale_registration_closes_at ?? null}
                            clearedCount={presaleCleared}
                            pendingCount={presalePending}
                            /* The panel greys itself out; setPresaleWindow is the
                               authority and checks for a real event_seat_maps row,
                               so the two can disagree only in the harmless
                               direction (typed, then refused with a reason). */
                            hasSeatMap={usesSeatMap}
                            notifiedAt={event?.presale_notified_at ?? null}
                            conversion={presaleConversion}
                            emailCopy={presaleEmailCopy}
                            testTo={organizerEmail}
                        />
                        <div className="border-t pt-8">
                            <h3 className="text-xl font-semibold mb-4">Ticket Tiers</h3>
                            <TicketTiersManager
                                eventId={eventId}
                                tiers={tiers}
                                commissionRate={commissionRate}
                                passFixedToCustomer={passFixedToCustomer}
                                passPercentageToCustomer={passPercentageToCustomer}
                                fixedFeePerTicket={fixedFeePerTicket}
                                initialDisplay={event?.layout_config?.tiers}
                                eventQuestions={initialQuestions}
                            />
                        </div>
                        <div className="border-t pt-8">
                            <h3 className="text-xl font-semibold mb-4">Promo Codes</h3>
                            <PromoCodeManager eventId={eventId} initialCodes={promoCodes} tiers={tiers ?? []} />
                        </div>
                    </div>
                )}
            </TabsContent>

            <TabsContent value="edit" className="mt-6 animate-in fade-in-50 duration-300">
                <EventForm
                    partnerId={partnerId}
                    commissionRate={commissionRate}
                    initialData={event}
                    eventId={eventId}
                    passFixedToCustomer={passFixedToCustomer}
                    passPercentageToCustomer={passPercentageToCustomer}
                    fixedFeePerTicket={fixedFeePerTicket}
                    subscriptionTiers={subscriptionTiers}
                    existingDiscounts={existingDiscounts}
                    subscriptionsEnabled={subscriptionsEnabled}
                    publicBaseUrl={baseUrl || undefined}
                />
            </TabsContent>

            <TabsContent value="design" className="mt-6 animate-in fade-in-50 duration-300">
                <StorefrontCustomizationForm
                    eventId={eventId}
                    merchEnabled={merchEnabled}
                    initialData={event}
                />
            </TabsContent>

            <TabsContent value="share" className="mt-6 animate-in fade-in-50 duration-300">
                <EventShareTab
                    eventId={eventId}
                    eventTitle={event.title}
                    eventSlug={event.slug}
                    baseUrl={baseUrl || 'https://hanghut.com'}
                    eventStatus={event.status}
                />
            </TabsContent>

            {!event.is_external && (
                <TabsContent value="feedback" className="mt-6 animate-in fade-in-50 duration-300">
                    {/* Mounted only when opened, so it fetches nothing until then. */}
                    {activeTab === 'feedback' && <EventFeedbackTab eventId={event.id} eventTitle={event.title} />}
                </TabsContent>
            )}

            {distributionEnabled && (
                <TabsContent value="distribution" className="mt-6 animate-in fade-in-50 duration-300">
                    {activeTab === 'distribution' && <EventDistributionTab eventId={event.id} />}
                </TabsContent>
            )}

            <TabsContent value="questions" className="mt-6 animate-in fade-in-50 duration-300">
                <RegistrationQuestionsManager
                    eventId={eventId}
                    initialQuestions={initialQuestions}
                    tiers={tiers}
                    initialFormLayout={event?.layout_config?.registration?.layout}
                    initialAttendeeHeading={event?.layout_config?.registration?.attendee_heading}
                    initialGuestDetailsDueDays={event?.guest_details_due_days ?? null}
                    initialFlowOrder={event?.layout_config?.registration?.order}
                    // Free, approval and invite-only events cannot put the
                    // ticket first — see setRegistrationFlowOrder. Mirrored
                    // here only to hide the card; the gate and the server
                    // action each refuse on their own.
                    canOrderTicketFirst={
                        !event?.require_approval
                        && !event?.invite_only
                        && ((tiers ?? []).some((t: any) => Number(t?.price) > 0)
                            || Number(event?.ticket_price ?? 0) > 0)
                    }
                />
            </TabsContent>

            {showRegistrations && (
                <TabsContent value="registrations" className="mt-6 animate-in fade-in-50 duration-300">
                    <div className="mb-4">
                        <h3 className="text-xl font-semibold">{approvalFlow ? 'Registration Requests' : 'Registration Responses'}</h3>
                        <p className="text-sm text-muted-foreground mt-1">
                            {event.invite_only && !event.require_approval
                                ? 'People on your guest list get in automatically. Everyone else who asks to come waits here for you to approve or reject them.'
                                : event.require_approval
                                ? 'Review and approve or reject attendee registration requests.'
                                : 'Everything attendees answered when they registered. Export it as a CSV for your own lists.'}
                        </p>
                    </div>
                    <RegistrationsManager
                        eventId={eventId}
                        eventTitle={event.title}
                        initialPage={initialRegistrations}
                        initialStats={initialAnswerStats}
                        approvalMode={approvalFlow}
                        abandonUnpaidAfterHours={event.abandon_unpaid_after_hours ?? null}
                    />
                </TabsContent>
            )}

            {event.invite_only && (
                <TabsContent value="invites" className="mt-6 animate-in fade-in-50 duration-300">
                    <EventInvitesManager eventId={eventId} />
                </TabsContent>
            )}

            {usesSeatMap && (
                <TabsContent value="seatmap" className="mt-6 animate-in fade-in-50 duration-300">
                    <SeatMapTab
                        eventId={eventId}
                        event={event}
                    />
                </TabsContent>
            )}
        </Tabs >
    )
}
