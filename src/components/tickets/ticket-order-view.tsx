import { TicketQR } from '@/components/tickets/ticket-qr'
import { TicketPdfButton } from '@/components/tickets/ticket-pdf-button'
import { TicketBadges, type TicketBadge } from '@/components/tickets/ticket-badges'
import { TicketAppPromo } from '@/components/tickets/ticket-app-promo'
import { CalendarClock, MapPin, Ticket as TicketIcon, Armchair, CheckCircle2, ExternalLink, Globe, Video, Users } from 'lucide-react'
import { cn } from '@/lib/utils'
import { summariseAnswers } from '@/lib/tickets/answer-summary'
import { formatEventDateTimeWithEnd, formatEventDate, formatEventTime, formatInManila, isMultiDayEvent } from '@/lib/datetime'

// The rendering half of the hosted ticket page, split out so /t/[token] (ISR,
// the real buyer-facing page) and /t/[token]/preview (dynamic, organizer-only)
// render from ONE source and can never drift apart.
//
// The split exists because reading searchParams in a route opts it out of static
// rendering. Putting the preview override on the live page would have made all
// 563+ tickets hit the DB on every view, undoing the ISR the page was written
// for (see the cookieless-client note in page.tsx).

export type TicketTemplate = 'classic' | 'boarding' | 'minimal' | 'stub'
type TicketTheme = 'light' | 'dark'
type TicketBackground = 'default' | 'brand' | 'event'

interface SeatInfo { section?: string; row?: string; seat?: number; label?: string }
interface OrderTicket {
    id: string
    ticket_number: string | null
    qr_code: string | null
    status: string
    tier: string | null
    tier_sort: number | null
    seat_info: SeatInfo | null
    /** Answers the organizer marked "Show on ticket" (get_ticket_display_answers). */
    answers?: TicketAnswer[]
}
interface TicketAnswer { question_id: string; label: string; values: string[] }
interface TicketLink { label?: string; url?: string }
interface TicketBranding {
    colors?: { primary?: string; accent?: string }
    ticket?: {
        message?: string
        banner_url?: string
        template?: TicketTemplate
        theme?: TicketTheme
        background?: TicketBackground
        show_pdf?: boolean
        show_ticket_number?: boolean
        show_hint?: boolean
        footer?: string
        links?: TicketLink[]
    }
}
export interface TicketOrder {
    order_id: string
    buyer_name: string | null
    event: {
        id: string
        title: string
        venue_name: string | null
        start_datetime: string | null
        end_datetime: string | null
        cover_image_url: string | null
        /** Online events have no venue. */
        is_online?: boolean | null
        /** Released by get_ticket_order only to a COMPLETED order — never public. */
        online_url?: string | null
    }
    /**
     * Multi-night seated events: the ONE night this order is for. get_ticket_order
     * returns null for every other order (and older cached responses may omit
     * the key entirely), so both mean "use the event's own dates".
     */
    night?: { id: string; starts_at: string; ends_at: string | null; status: string } | null
    organizer: { name: string | null; logo_url: string | null; branding: TicketBranding | null }
    tickets: OrderTicket[]
    /**
     * Badges this buyer holds from THIS organizer. Served by get_ticket_order,
     * matched on lowercased email — so a guest who never made an account sees
     * them here, which for 91% of holders is the only place they ever could.
     */
    badges?: TicketBadge[]
}

// Same palette the builder/buyer map use, so a tier's color is stable everywhere.
const TIER_PALETTE = [
    '#f59e0b', '#6366f1', '#22c55e', '#ec4899',
    '#06b6d4', '#8b5cf6', '#f97316', '#14b8a6',
    '#f43f5e', '#3b82f6', '#84cc16', '#d946ef',
]
function tierColor(sort: number | null): string | null {
    if (sort == null) return null
    return TIER_PALETTE[((sort % TIER_PALETTE.length) + TIER_PALETTE.length) % TIER_PALETTE.length]
}

function statusBadge(status: string) {
    switch (status) {
        case 'used':
            return { label: 'Checked in', className: 'bg-slate-200 text-slate-700' }
        case 'cancelled':
        case 'refunded':
            return { label: 'Void', className: 'bg-red-100 text-red-700' }
        default:
            return { label: 'Valid', className: 'bg-green-100 text-green-700' }
    }
}

function seatLine(s: SeatInfo | null): string | null {
    if (!s) return null
    const parts: string[] = []
    if (s.section) parts.push(s.section)
    if (s.row) parts.push(`Row ${s.row}`)
    if (s.seat != null) parts.push(`Seat ${s.seat}`)
    if (parts.length === 0 && s.label) return s.label
    return parts.length ? parts.join(' · ') : null
}

function safeUrl(url: string): string {
    const u = url.trim()
    if (/^https?:\/\//i.test(u)) return u
    if (/^(mailto:|tel:)/i.test(u)) return u
    return `https://${u}`
}

/** Guests still to fill in their own details, for "fill in later" events. */
export interface GuestDetailsSummary { outstanding: number; total: number; url: string }

export function TicketOrderView({
    order,
    templateOverride,
    guestDetails,
}: {
    order: TicketOrder
    /** Preview-only override. Never read from or written to the database. */
    templateOverride?: TicketTemplate
    guestDetails?: GuestDetailsSummary | null
}) {
    const { event, organizer, tickets } = order
    const accent = organizer?.branding?.colors?.accent || organizer?.branding?.colors?.primary

    // ── Host ticket-page design ─────────────────────────────
    const design = organizer?.branding?.ticket || {}
    // templateOverride is preview-only and never persisted; with it unset this
    // resolves exactly as before, so live tickets render byte-identically.
    const template: TicketTemplate = templateOverride ?? design.template ?? 'classic'
    const theme: TicketTheme = design.theme ?? 'light'
    const background: TicketBackground = design.background ?? 'default'
    const showPdf = design.show_pdf !== false
    const showNumber = design.show_ticket_number !== false
    const showHint = design.show_hint !== false
    const footer = design.footer?.trim()
    const links = (design.links || []).filter((l): l is Required<TicketLink> => !!l?.label && !!l?.url)

    const ticketMessage = design.message?.trim()
    const bannerUrl = design.banner_url
    const headerImage = bannerUrl || event.cover_image_url
    const showBanner = template !== 'minimal' && !!headerImage
    const isDark = theme === 'dark'
    const isEventBg = background === 'event' && !!headerImage

    // Page background per host choice.
    //
    // 'event' paints a blurred copy of the image behind the page as a fixed layer,
    // so the wrapper itself must stay TRANSPARENT in that mode. It used to get
    // `bg-background` — an opaque fill painted directly over the backdrop layer —
    // so picking the event background rendered the image into the DOM and then
    // covered it completely. Falls back to the neutral wash when the event has no
    // image to show.
    const pageClass =
        background === 'default' ? 'bg-muted/30' :
        background === 'event' ? (isEventBg ? '' : 'bg-muted/30') : ''
    const pageStyle: React.CSSProperties | undefined =
        background === 'brand' && accent
            ? { background: `linear-gradient(180deg, ${accent}22, ${accent}0a)` }
            : background === 'brand'
                ? undefined
                : undefined

    // Pinned to Manila: this page renders on the server (UTC), My Tickets renders in
    // the browser. Without a fixed zone the same ticket showed two different dates.
    //
    // A TICKET MUST NEVER PRESENT ONE TIME AS "YOUR" TIME.
    //
    // This used to render `start_datetime` as a bare "Sunday, November 22 at 2:00 PM"
    // beside a calendar icon, which every buyer reads as the time THEY should turn
    // up. On an event selling two sessions as tiers -- THE GRAND YEAR-ENDER SHOWCASE
    // has "2:00PM SHOW" and "7:00PM SHOW" -- the start is the FIRST session, so the
    // 120 people holding the later tier were told, in the most prominent line on the
    // ticket, to arrive five hours early. They emailed support instead, which is the
    // only reason we found out.
    //
    // Until a tier can carry its own session time, the ticket states the DATE plainly
    // and the event's span as an explicitly LABELLED range. "Event runs 2:00 PM –
    // 10:00 PM" cannot be misread as a personal call time, and the admission itself
    // is the tier, already the most prominent thing on the card.
    //
    // Multi-day events keep the old formatter: it already renders a day range, so
    // there is no single time to be mistaken for a session.
    //
    // A multi-night order is for ONE night, and the door refuses it on any other
    // (require_right_night_at_door). So it shows that night's date and times,
    // never the whole run: "Jan 23 – 24" on a Saturday ticket invites a Sunday
    // arrival that will be turned away.
    const night = order.night ?? null
    const startIso = night ? night.starts_at : event.start_datetime
    const endIso = night ? night.ends_at : event.end_datetime
    const multiDay = isMultiDayEvent(startIso, endIso)
    const eventDate = startIso
        ? (multiDay
            ? formatEventDateTimeWithEnd(startIso, endIso)
            : formatEventDate(startIso))
        : null
    const eventWindow = !multiDay && startIso
        ? (endIso
            ? `${night ? 'Your night runs' : 'Event runs'} ${formatEventTime(startIso)} – ${formatEventTime(endIso)}`
            : `${night ? 'Your night starts' : 'Event starts'} ${formatEventTime(startIso)}`)
        : null

    // On EVERY card, not only the page header: the card is what gets screenshotted
    // and shown at the door, and the door refuses it on any other night.
    const nightTint = accent || '#4E47DC'
    const nightTag = night ? (
        <div
            className="flex w-fit max-w-full items-center gap-2 whitespace-nowrap rounded-lg px-3 py-1.5 text-sm font-bold"
            style={{ backgroundColor: `${nightTint}1F`, color: nightTint }}
        >
            <CalendarClock className="h-4 w-4 shrink-0" />
            <span className="text-[10px] font-semibold uppercase tracking-wider opacity-80">Valid for</span>
            <span className="tabular-nums">
                {formatInManila(night.starts_at, { weekday: 'short', day: 'numeric', month: 'short' })} · {formatEventTime(night.starts_at)}
            </span>
        </div>
    ) : null

    // ── Answers printed on the ticket ("Drink: Coke") ───────
    function AnswerLines({ answers, className }: { answers?: TicketAnswer[]; className?: string }) {
        if (!answers || answers.length === 0) return null
        return (
            <dl className={`w-full space-y-1 text-sm ${className ?? ''}`}>
                {answers.map((a) => (
                    <div key={a.question_id} className="flex items-baseline justify-between gap-3">
                        <dt className="shrink-0 text-xs text-muted-foreground">{a.label}</dt>
                        <dd className="min-w-0 text-right font-semibold break-words">{summariseAnswers(a.values)}</dd>
                    </div>
                ))}
            </dl>
        )
    }

    // ── Per-template ticket card ────────────────────────────
    function TicketCard({ t }: { t: OrderTicket }) {
        const badge = statusBadge(t.status)
        const seat = seatLine(t.seat_info)
        const isUsed = t.status === 'used'
        const tColor = tierColor(t.tier_sort)

        if (template === 'minimal') {
            return (
                <div className="overflow-hidden rounded-2xl border bg-background shadow-xs">
                    <div className="flex flex-col items-center gap-3 p-6">
                        <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide" style={tColor ? { color: tColor } : undefined}>
                            <TicketIcon className="h-3.5 w-3.5" /> {t.tier || 'General'}
                            <span className={`ml-1 rounded-full px-2 py-0.5 text-[10px] ${badge.className}`}>{badge.label}</span>
                        </div>
                        <div className={isUsed ? 'opacity-40 grayscale' : ''}>
                            <TicketQR value={t.qr_code || t.id} size={220} />
                        </div>
                        {nightTag}
                        {seat && (
                            <p className="flex items-center gap-1.5 text-sm font-semibold">
                                <Armchair className="h-4 w-4 text-muted-foreground" /> {seat}
                            </p>
                        )}
                        <AnswerLines answers={t.answers} className="max-w-xs border-t pt-3" />
                        {showNumber && t.ticket_number && (
                            <p className="font-mono text-xs text-muted-foreground">{t.ticket_number}</p>
                        )}
                        {isUsed && <p className="text-xs font-medium text-slate-500">Already checked in</p>}
                    </div>
                </div>
            )
        }

        if (template === 'boarding') {
            return (
                <div
                    className="flex items-stretch overflow-hidden rounded-2xl border bg-background shadow-xs"
                    style={tColor ? { borderLeft: `5px solid ${tColor}` } : undefined}
                >
                    {/* Info stub */}
                    <div className="flex flex-1 flex-col justify-between gap-2 p-4">
                        <div className="flex items-center justify-between gap-2">
                            <span className="flex items-center gap-1.5 text-sm font-semibold" style={tColor ? { color: tColor } : undefined}>
                                <TicketIcon className="h-4 w-4" /> {t.tier || 'General'}
                            </span>
                            <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${badge.className}`}>{badge.label}</span>
                        </div>
                        {nightTag}
                        {seat && (
                            <p className="flex items-center gap-1.5 text-sm font-semibold">
                                <Armchair className="h-4 w-4 text-muted-foreground" /> {seat}
                            </p>
                        )}
                        <AnswerLines answers={t.answers} />
                        {showNumber && t.ticket_number && (
                            <p className="font-mono text-[11px] text-muted-foreground">{t.ticket_number}</p>
                        )}
                        {isUsed && <p className="text-[11px] font-medium text-slate-500">Already checked in</p>}
                    </div>
                    {/* Perforation */}
                    <div className="relative flex items-center">
                        <div className="h-full border-l-2 border-dashed border-muted-foreground/30" />
                        <span className="absolute -top-2 -left-2 h-4 w-4 rounded-full bg-muted/60" />
                        <span className="absolute -bottom-2 -left-2 h-4 w-4 rounded-full bg-muted/60" />
                    </div>
                    {/* QR stub */}
                    <div className="flex flex-col items-center justify-center p-4">
                        <div className={isUsed ? 'opacity-40 grayscale' : ''}>
                            <TicketQR value={t.qr_code || t.id} size={124} />
                        </div>
                    </div>
                </div>
            )
        }

        if (template === 'stub') {
            // A self-contained concert stub. The other templates carry the event
            // title only in the page header, so a buyer who screenshots just the
            // card arrives at the door with a bare QR and no context — this one
            // repeats the event, date and venue inside the card so the screenshot
            // alone is enough. Tier colour drives the head band.
            const band = tColor || accent || '#4E47DC'
            return (
                <div className="overflow-hidden rounded-2xl border bg-background shadow-xs">
                    {/* Tier band */}
                    <div
                        className="flex items-center justify-between gap-3 px-5 py-3"
                        style={{ backgroundColor: band }}
                    >
                        <span className="flex min-w-0 items-center gap-2 text-white">
                            <TicketIcon className="h-4 w-4 shrink-0" />
                            <span className="truncate text-sm font-bold uppercase tracking-wider">
                                {t.tier || 'General'}
                            </span>
                        </span>
                        <span className="shrink-0 rounded-full bg-white/20 px-2.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-white">
                            {badge.label}
                        </span>
                    </div>

                    {/* Event context — what makes the stub stand alone */}
                    <div className="space-y-1 px-5 pt-4">
                        <p className="font-headline text-lg font-bold leading-tight">{event.title}</p>
                        {eventDate && (
                            <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
                                <CalendarClock className="mt-px h-3.5 w-3.5 shrink-0" />
                                <span>
                                    {eventDate}
                                    {eventWindow && (
                                        <span className="block opacity-80">{eventWindow}</span>
                                    )}
                                </span>
                            </p>
                        )}
                        {event.is_online ? (
                            <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
                                <Globe className="mt-px h-3.5 w-3.5 shrink-0" />
                                <span>Online event</span>
                            </p>
                        ) : event.venue_name && (
                            <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
                                <MapPin className="mt-px h-3.5 w-3.5 shrink-0" />
                                <span>{event.venue_name}</span>
                            </p>
                        )}
                    </div>

                    {/* Seat gets its own row — it is the thing staff ask for */}
                    {nightTag && <div className="mx-5 mt-4">{nightTag}</div>}
                    {seat && (
                        <div className="mx-5 mt-4 flex items-center gap-2 rounded-lg bg-muted/60 px-3 py-2">
                            <Armchair className="h-4 w-4 shrink-0 text-muted-foreground" />
                            <span className="text-sm font-semibold">{seat}</span>
                        </div>
                    )}
                    {t.answers && t.answers.length > 0 && (
                        <div className="mx-5 mt-3 rounded-lg bg-muted/60 px-3 py-2">
                            <AnswerLines answers={t.answers} />
                        </div>
                    )}

                    {/* Perforation */}
                    <div className="relative mt-5 flex items-center">
                        <span className="absolute -left-2 h-4 w-4 rounded-full bg-muted/60" />
                        <div className="w-full border-t-2 border-dashed border-muted-foreground/30" />
                        <span className="absolute -right-2 h-4 w-4 rounded-full bg-muted/60" />
                    </div>

                    {/* QR stub */}
                    <div className="flex flex-col items-center gap-2.5 px-5 pb-6 pt-5">
                        <div className={isUsed ? 'opacity-40 grayscale' : ''}>
                            <TicketQR value={t.qr_code || t.id} size={200} />
                        </div>
                        {showNumber && t.ticket_number && (
                            <p className="font-mono text-xs tracking-wide text-muted-foreground">
                                {t.ticket_number}
                            </p>
                        )}
                        {isUsed && (
                            <p className="text-xs font-medium text-slate-500">Already checked in</p>
                        )}
                    </div>
                </div>
            )
        }

        // classic (default)
        return (
            <div
                className="overflow-hidden rounded-2xl border bg-background shadow-xs"
                style={tColor ? { borderLeft: `4px solid ${tColor}` } : undefined}
            >
                <div className="flex items-center justify-between border-b px-5 py-3">
                    <span className="flex items-center gap-2 text-sm font-medium">
                        <TicketIcon className="h-4 w-4" style={tColor ? { color: tColor } : undefined} />
                        {t.tier || 'General'}
                    </span>
                    <span className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${badge.className}`}>
                        {badge.label}
                    </span>
                </div>
                <div className="flex flex-col items-center gap-3 p-5">
                    <div className={isUsed ? 'opacity-40 grayscale' : ''}>
                        <TicketQR value={t.qr_code || t.id} size={200} />
                    </div>
                    {nightTag}
                        {seat && (
                        <p className="flex items-center gap-1.5 text-sm font-semibold">
                            <Armchair className="h-4 w-4 text-muted-foreground" /> {seat}
                        </p>
                    )}
                    <AnswerLines answers={t.answers} className="max-w-xs border-t pt-3" />
                    {showNumber && t.ticket_number && (
                        <p className="font-mono text-xs text-muted-foreground">{t.ticket_number}</p>
                    )}
                    {isUsed && (
                        <p className="text-xs font-medium text-slate-500">Already checked in</p>
                    )}
                </div>
            </div>
        )
    }

    return (
        // text-foreground HERE, on the element that carries .dark: text colour is
        // inherited as a COMPUTED value from <body>, which resolved it with the
        // light palette. Without re-declaring it under .dark, every un-coloured
        // line on a dark ticket (event title, seat) stayed light-mode dark grey
        // on a dark card and read as faded.
        <div className={cn('relative min-h-screen py-8 px-4 text-foreground', isDark && 'dark', pageClass)} style={pageStyle}>
            {/* Blurred event image background */}
            {isEventBg && (
                <>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    {/* z-0 backdrop + z-10 content, rather than a negative z-index:
                        an ancestor's own background paints over -z-10 children. */}
                    <img src={headerImage!} alt="" aria-hidden className="fixed inset-0 z-0 h-full w-full object-cover" style={{ filter: 'blur(28px) brightness(0.55)', transform: 'scale(1.15)' }} />
                    <div aria-hidden className="fixed inset-0 z-0 bg-black/30" />
                </>
            )}

            <div className="relative z-10 mx-auto w-full max-w-md space-y-4">
                {/* Event header */}
                <div className="overflow-hidden rounded-2xl border bg-background shadow-xs">
                    {showBanner && (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={headerImage!} alt="" className="h-40 w-full object-cover" />
                    )}
                    <div className="space-y-2 p-5" style={accent ? { borderTop: `3px solid ${accent}` } : undefined}>
                        {/* Organizer logo + name */}
                        {(organizer?.logo_url || organizer?.name) && (
                            <div className="flex items-center gap-2 pb-1">
                                {organizer?.logo_url && (
                                    // eslint-disable-next-line @next/next/no-img-element
                                    <img src={organizer.logo_url} alt="" className="h-8 w-8 rounded-full border object-cover" />
                                )}
                                {organizer?.name && (
                                    <span className="text-xs font-medium text-muted-foreground">{organizer.name}</span>
                                )}
                            </div>
                        )}
                        <h1 className="text-xl font-bold tracking-tight">{event.title}</h1>
                        {eventDate && (
                            <p className="flex items-start gap-2 text-sm text-muted-foreground">
                                <CalendarClock className="mt-0.5 h-4 w-4 shrink-0" />
                                <span>
                                    {eventDate}
                                    {eventWindow && (
                                        <span className="block text-xs opacity-80">{eventWindow}</span>
                                    )}
                                </span>
                            </p>
                        )}
                        {event.is_online ? (
                            <p className="flex items-center gap-2 text-sm text-muted-foreground">
                                <Globe className="h-4 w-4 shrink-0" /> Online event
                            </p>
                        ) : event.venue_name && (
                            <p className="flex items-center gap-2 text-sm text-muted-foreground">
                                <MapPin className="h-4 w-4 shrink-0" /> {event.venue_name}
                            </p>
                        )}

                        {/* Whose tickets these are. Inside the card, not floating on the
                            page: the page background is the organizer's (often dark or
                            an image), and muted text on it was unreadable on most
                            designs. The card's own colours are always legible. */}
                        {tickets.length > 0 && (
                            <div className="mt-2 flex items-end justify-between gap-3 border-t pt-3">
                                <div className="min-w-0">
                                    <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                                        {order.buyer_name ? 'Ticket holder' : 'Your order'}
                                    </p>
                                    {order.buyer_name && (
                                        <p className="truncate text-lg font-bold leading-tight">{order.buyer_name}</p>
                                    )}
                                </div>
                                <span className="shrink-0 rounded-full bg-muted px-2.5 py-1 text-xs font-semibold tabular-nums">
                                    {tickets.length} ticket{tickets.length !== 1 ? 's' : ''}
                                </span>
                            </div>
                        )}

                        {/* The join link. Reaching this page means holding the order
                            token, so this is the one surface allowed to show it. A
                            refunded order gets null from the RPC and falls through
                            to the "not posted yet" line below. */}
                        {event.is_online && (
                            event.online_url ? (
                                <a
                                    href={event.online_url}
                                    target="_blank"
                                    rel="noreferrer noopener"
                                    className="mt-1 inline-flex items-center justify-center gap-2 rounded-lg bg-primary px-4 py-2.5 text-sm font-semibold text-primary-foreground transition-opacity hover:opacity-90"
                                >
                                    <Video className="h-4 w-4 shrink-0" />
                                    Join the event
                                </a>
                            ) : (
                                <p className="text-sm text-muted-foreground">
                                    The joining link hasn&apos;t been posted yet — check back here
                                    closer to the start time.
                                </p>
                            )
                        )}
                    </div>
                    {/* Organizer's custom note */}
                    {ticketMessage && (
                        <div
                            className="border-t px-5 py-3 text-sm"
                            style={accent ? { background: `${accent}12`, color: 'inherit' } : { background: 'rgba(99,102,241,0.06)' }}
                        >
                            {ticketMessage}
                        </div>
                    )}
                </div>

                {tickets.length === 0 ? (
                    <div className="rounded-2xl border bg-background p-8 text-center">
                        <CheckCircle2 className="mx-auto mb-3 h-8 w-8 text-muted-foreground/40" />
                        <p className="text-sm font-medium">Your tickets aren&apos;t ready yet</p>
                        <p className="mt-1 text-xs text-muted-foreground">
                            If you just paid, they&apos;ll appear here shortly. Refresh in a moment.
                        </p>
                    </div>
                ) : (
                    <>
                        {/* The buyer's way to hand each friend their own form (and
                            ticket). Only on events where guests fill in their own
                            details, and only while someone still has to. */}
                        {guestDetails && guestDetails.outstanding > 0 && (
                            <a
                                href={guestDetails.url}
                                className="flex items-start gap-3 rounded-2xl border-2 border-dashed bg-background p-4 transition-colors hover:border-foreground/30"
                            >
                                <Users className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" />
                                <span className="min-w-0">
                                    <span className="block text-sm font-semibold">
                                        {guestDetails.outstanding} of {guestDetails.total} guests still need to fill in their details
                                    </span>
                                    <span className="mt-0.5 block text-xs text-muted-foreground">
                                        Send each friend their own link. They fill in their details and get their ticket.
                                    </span>
                                    <span className="mt-2 inline-block text-xs font-semibold underline underline-offset-2">
                                        Send links to my guests
                                    </span>
                                </span>
                            </a>
                        )}
                        {tickets.map((t) => <TicketCard key={t.id} t={t} />)}

                        {/* Badges earned from this organizer. Placed after the
                            tickets — the ticket is why they opened the page; the
                            badge is the reward they did not know they had. */}
                        <TicketBadges
                            badges={order.badges ?? []}
                            organizerName={organizer?.name ?? null}
                            eventTitle={event.title}
                            accent={accent}
                        />

                        {/* Host links / call-to-action */}
                        {links.length > 0 && (
                            <div className="flex flex-wrap justify-center gap-2 pt-1">
                                {links.map((l, i) => (
                                    <a
                                        key={i}
                                        href={safeUrl(l.url)}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="inline-flex items-center gap-1.5 rounded-full border bg-background px-3.5 py-1.5 text-xs font-semibold shadow-xs transition-colors hover:bg-accent"
                                        style={accent ? { borderColor: `${accent}55` } : undefined}
                                    >
                                        {l.label}
                                        <ExternalLink className="h-3 w-3 opacity-50" />
                                    </a>
                                ))}
                            </div>
                        )}

                        {showPdf && (
                            <div className="flex justify-center pt-2">
                                <TicketPdfButton
                                    eventTitle={event.title}
                                    eventDate={[eventDate, eventWindow].filter(Boolean).join(' · ')}
                                    venue={event.venue_name}
                                    organizer={organizer?.name ?? null}
                                    tickets={tickets.map((t) => ({
                                        ticket_number: t.ticket_number,
                                        qr_code: t.qr_code || t.id,
                                        tier: t.tier,
                                        seat: seatLine(t.seat_info),
                                    }))}
                                />
                            </div>
                        )}

                        {/* Platform CTA, placed AFTER everything the organizer
                            controls (their note, their links, their PDF) and
                            before the fine print. The organizer's own words get
                            the buyer's attention first; this is the last
                            substantive block rather than an interruption. */}
                        <TicketAppPromo accent={accent} />

                        {footer ? (
                            <p className="px-1 text-center text-xs text-muted-foreground whitespace-pre-line">{footer}</p>
                        ) : showHint ? (
                            <p className="px-1 text-center text-xs text-muted-foreground">
                                Show this screen at the entrance. A screenshot works too.
                            </p>
                        ) : null}
                    </>
                )}
            </div>
        </div>
    )
}
