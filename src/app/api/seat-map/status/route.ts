import { NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { isNightId } from '@/lib/seat-map/nights'

/**
 * GET /api/seat-map/status?eventId=<uuid>
 *
 * The VOLATILE half — which seats are taken (booked/disabled/held) + per-section
 * remaining counts + the current geometry `version`. Tiny compared to the map.
 *
 * Micro-cached at the edge (a few seconds): during a flash on-sale thousands of
 * buyers poll this, and s-maxage collapses them into ~one origin query every few
 * seconds instead of thousands. `stale-while-revalidate` keeps it feeling live.
 * A 2–3s-stale availability view is fine — holds + assign_seats_to_intent are the
 * real authority at checkout.
 *
 * No cookies / no user context so the CDN can share one copy.
 */
export async function GET(req: Request) {
    const { searchParams } = new URL(req.url)
    const eventId = searchParams.get('eventId')
    if (!eventId) {
        return NextResponse.json({ error: 'eventId required' }, { status: 400 })
    }
    // Multi-night events: which seats are taken on THAT night. The night is in
    // the URL, so the CDN keeps a separate copy per night.
    const occurrenceId = searchParams.get('occurrenceId')
    if (occurrenceId !== null && !isNightId(occurrenceId)) {
        return NextResponse.json({ error: 'bad occurrenceId' }, { status: 400 })
    }

    const supabase = createClient(
        process.env.NEXT_PUBLIC_SUPABASE_URL!,
        process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
        { auth: { persistSession: false } }
    )

    const { data, error } = occurrenceId
        ? await supabase.rpc('get_event_seat_status_night', { p_event_id: eventId, p_occurrence_id: occurrenceId })
        : await supabase.rpc('get_event_seat_status', { p_event_id: eventId })
    if (error) {
        return NextResponse.json({ error: error.message }, { status: 500 })
    }

    return NextResponse.json(data, {
        headers: {
            'Cache-Control': 'public, max-age=0, s-maxage=3, stale-while-revalidate=7',
        },
    })
}
