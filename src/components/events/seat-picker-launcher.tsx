'use client'

import { useState, useEffect } from 'react'
import dynamic from 'next/dynamic'
import { Button } from '@/components/ui/button'
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog'
import { Armchair, CalendarDays, ChevronLeft, ChevronRight, Info, Loader2 } from 'lucide-react'
import { trackEventInteraction } from '@/lib/analytics/track-event'
import type { EventNights, SeatNight } from '@/lib/seat-map/nights'
import { formatInManila, formatEventTime } from '@/lib/datetime'

const SeatMapPicker = dynamic(
    () => import('@/components/events/seat-map-picker').then(m => m.SeatMapPicker),
    {
        ssr: false,
        loading: () => (
            <div className="flex items-center justify-center h-[420px]">
                <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
            </div>
        ),
    }
)

interface SeatPickerLauncherProps {
    eventId: string
    fullWidth?: boolean
    /** Event's max tickets per order — forwarded to the picker's selection cap. */
    maxPerOrder?: number
    /** Mixed events: restrict the map's price legend to the tiers it sells. */
    legendTierIds?: string[]
    /**
     * Multi-night events: the nights the map is sold for. The buyer picks one
     * BEFORE the map opens, because the same seat can be free on Saturday and
     * sold on Sunday. Omitted (every single-night event) = no night step, and
     * the picker gets no night -- exactly today's behaviour.
     */
    nights?: EventNights
}

/**
 * One night as a tear-off calendar leaf: month over a big day number, then the
 * weekday and the hours. Dates are the decision here, so the date is the
 * largest thing on the card -- the old one-line "Friday, December 11 at
 * 10:00 PM" made two nights look like two sentences to read.
 */
function NightCard({ night, onPick }: { night: SeatNight; onPick: () => void }) {
    const month = formatInManila(night.startsAt, { month: 'short' }).toUpperCase()
    const day = formatInManila(night.startsAt, { day: 'numeric' })
    const weekday = formatInManila(night.startsAt, { weekday: 'long' })
    const hours = night.endsAt
        ? `${formatEventTime(night.startsAt)} – ${formatEventTime(night.endsAt)}`
        : `Starts ${formatEventTime(night.startsAt)}`
    return (
        <button
            type="button"
            onClick={onPick}
            className="group flex w-full items-center gap-4 rounded-xl border bg-background p-3 pr-4 text-left shadow-xs transition-all hover:-translate-y-0.5 hover:border-primary hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary motion-reduce:transition-none motion-reduce:hover:translate-y-0"
        >
            <span className="flex w-16 shrink-0 flex-col overflow-hidden rounded-lg border text-center">
                <span className="bg-primary py-0.5 text-[11px] font-bold tracking-widest text-primary-foreground">{month}</span>
                <span className="py-1.5 text-2xl font-bold leading-none tabular-nums">{day}</span>
            </span>
            <span className="min-w-0 flex-1">
                <span className="block text-base font-semibold">{weekday}</span>
                <span className="block text-sm text-muted-foreground tabular-nums">{hours}</span>
            </span>
            <ChevronRight className="h-5 w-5 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-primary motion-reduce:transition-none" />
        </button>
    )
}

export function SeatPickerLauncher({ eventId, fullWidth = false, maxPerOrder, legendTierIds, nights }: SeatPickerLauncherProps) {
    const [open, setOpen] = useState(false)
    const multiNight = !!nights?.hasNights
    const onSaleNights = nights?.onSale ?? []
    // Only ever a night from onSaleNights. With exactly one left there is
    // nothing to choose, so it is picked for the buyer.
    const [nightId, setNightId] = useState<string | null>(
        onSaleNights.length === 1 ? onSaleNights[0].id : null
    )
    const night = onSaleNights.find(n => n.id === nightId) ?? null

    // Open straight away when the URL asks for it: checkout bounces back here
    // with ?error=select_seats when the seats are missing/expired, and the
    // "Change seats" link lands here too — making the buyer find the button
    // again is one more place to lose them.
    //
    // The param is a ONE-SHOT instruction, so it is consumed on arrival. Left in
    // place it becomes sticky: the URL sits in history, so pressing Back from
    // checkout re-opens the picker over a page the buyer was trying to return to,
    // and a refresh, a bookmark or a shared link does the same thing forever.
    // replaceState rewrites the current history entry rather than adding one, so
    // Back still goes where the buyer expects.
    useEffect(() => {
        try {
            const url = new URL(window.location.href)
            const q = url.searchParams
            if (q.get('seats') !== '1' && q.get('error') !== 'select_seats') return

            setOpen(true)

            q.delete('seats')
            q.delete('error')
            const rest = q.toString()
            window.history.replaceState(
                window.history.state,
                '',
                `${url.pathname}${rest ? `?${rest}` : ''}${url.hash}`,
            )
        } catch { /* noop */ }
    }, [])

    return (
        <>
            <Button
                data-hh-cta
                size="lg"
                className={`${fullWidth ? 'w-full' : 'w-full md:w-auto'} bg-primary text-primary-foreground hover:bg-primary/90 font-semibold`}
                onClick={() => { trackEventInteraction(eventId, 'pick_seats'); setOpen(true) }}
            >
                <Armchair className="h-5 w-5 mr-2" />
                Pick Your Seats
            </Button>

            <Dialog open={open} onOpenChange={setOpen}>
                {/* Fixed-height flex column: the header stays put and the picker
                    fills the rest, so its pinned selection bar / Continue button
                    is always visible without scrolling the dialog.

                    Phones get the whole screen — 100dvh, not 100vh, so iOS's
                    collapsing address bar can't crop the Continue button — with
                    no rounding, border or wide padding stealing space. From sm
                    up it becomes a floating panel again, and it is allowed to
                    grow to 1400px so a real venue map has room; max-w-4xl used
                    to cap it at 896px no matter how big the screen was. */}
                <DialogContent className="w-screen h-[100dvh] max-w-none rounded-none border-0 p-4 gap-3 flex flex-col overflow-hidden sm:w-[96vw] sm:h-[94vh] sm:max-w-[1400px] sm:rounded-lg sm:border sm:p-6">
                    <DialogHeader className="shrink-0 pr-10 text-left">
                        <DialogTitle>{multiNight && !night ? 'Choose Your Night' : 'Choose Your Seats'}</DialogTitle>
                        {multiNight && night && (
                            <div className="flex items-center gap-2 text-sm">
                                <CalendarDays className="h-4 w-4 text-muted-foreground" />
                                <span className="font-medium">{night.label}</span>
                                {onSaleNights.length > 1 && (
                                    <button
                                        type="button"
                                        className="ml-1 inline-flex items-center text-primary hover:underline"
                                        onClick={() => setNightId(null)}
                                    >
                                        <ChevronLeft className="h-3.5 w-3.5" />
                                        Change night
                                    </button>
                                )}
                            </div>
                        )}
                        {/* Kept for screen readers on phones, where the line is
                            not worth the vertical space the map needs. */}
                        <DialogDescription className="sr-only sm:not-sr-only">
                            {multiNight && !night
                                ? 'Each night has its own seats. Pick the night you are going to.'
                                : 'Tap a section and we\'ll find the best seats together — or pick your own.'}
                        </DialogDescription>
                    </DialogHeader>
                    {open && multiNight && !night && (
                        /* Night first. Nothing on the map is meaningful until we
                           know which night: a seat sold for Saturday is free for
                           Sunday. */
                        <div className="flex-1 min-h-0 overflow-y-auto">
                            {onSaleNights.length === 0 ? (
                                <p className="py-10 text-center text-muted-foreground">
                                    No nights are on sale right now.
                                </p>
                            ) : (
                                <div className="mx-auto w-full max-w-xl space-y-4 pt-2 sm:pt-6">
                                    <div className="grid gap-3">
                                        {onSaleNights.map(n => (
                                            <NightCard key={n.id} night={n} onPick={() => setNightId(n.id)} />
                                        ))}
                                    </div>
                                    {/* Said up front, because the door enforces it
                                        (require_right_night_at_door). Better a
                                        buyer reads it here than hears it there. */}
                                    <p className="flex items-start gap-2 rounded-lg bg-muted/60 px-3 py-2.5 text-xs text-muted-foreground">
                                        <Info className="mt-px h-3.5 w-3.5 shrink-0" />
                                        Your seats and tickets are only valid on the night you choose.
                                    </p>
                                </div>
                            )}
                        </div>
                    )}
                    {open && (!multiNight || night) && (
                        <div className="flex-1 min-h-0 flex flex-col min-w-0">
                            {/* key: a different night is a different map. Remounting
                                drops the old night's selection and status outright
                                (its holds are released by the picker's unmount),
                                rather than trusting every piece of state to
                                notice the night changed. */}
                            <SeatMapPicker
                                key={night?.id ?? 'single'}
                                eventId={eventId}
                                maxPerOrder={maxPerOrder}
                                legendTierIds={legendTierIds}
                                occurrenceId={night?.id}
                            />
                        </div>
                    )}
                </DialogContent>
            </Dialog>
        </>
    )
}
