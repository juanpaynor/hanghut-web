import { formatEventDateTime } from '@/lib/datetime'

/**
 * Multi-night seated events: one seat map, sold separately for each night.
 *
 * A night is a row in event_occurrences. An event with NO rows there is a
 * single-night event and every seat path behaves exactly as it always has --
 * nothing in this file is consulted for it.
 *
 * Once an event has nights, the database REFUSES a seat hold without one
 * (require_night_for_seat, P0010). So the buyer must pick a night before the
 * map opens, and that night travels with every seat call and into checkout.
 */
export interface SeatNight {
    id: string
    startsAt: string
    endsAt: string | null
    /** "Saturday, January 23 · 7:00 PM", Manila time. */
    label: string
}

export interface EventNights {
    /** The event has nights at all -- even if none is on sale any more. */
    hasNights: boolean
    /** Nights a buyer can still pick, in date order. */
    onSale: SeatNight[]
}

export const NO_NIGHTS: EventNights = { hasNights: false, onSale: [] }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isNightId(v: unknown): v is string {
    return typeof v === 'string' && UUID.test(v)
}

/**
 * Same "is it over" rule create-purchase-intent uses (NIGHT_NOT_ON_SALE):
 * over at ends_at, or 6 hours after it starts when no end is set. Kept in step
 * so the picker never offers a night that checkout would then refuse.
 */
function nightIsOver(row: { starts_at: string; ends_at: string | null }, now: number): boolean {
    const end = row.ends_at
        ? new Date(row.ends_at).getTime()
        : new Date(row.starts_at).getTime() + 6 * 60 * 60 * 1000
    return end <= now
}

/**
 * Loads an event's nights. Takes any Supabase client: event_occurrences is
 * publicly readable for non-draft events.
 *
 * Fails CLOSED towards the old behaviour only when the read itself fails: a
 * query error returns NO_NIGHTS, and on a night event the database then
 * refuses the hold (P0010), which the picker reports. It never lets a seat be
 * sold without a night.
 */
export async function loadEventNights(client: any, eventId: string): Promise<EventNights> {
    const { data, error } = await client
        .from('event_occurrences')
        .select('id, starts_at, ends_at, status')
        .eq('event_id', eventId)
        .order('starts_at', { ascending: true })
    if (error || !Array.isArray(data) || data.length === 0) return NO_NIGHTS

    const now = Date.now()
    return {
        hasNights: true,
        onSale: data
            .filter((r: any) => r.status === 'scheduled' && !nightIsOver(r, now))
            .map((r: any) => ({ id: r.id, startsAt: r.starts_at, endsAt: r.ends_at ?? null, label: formatEventDateTime(r.starts_at) })),
    }
}
