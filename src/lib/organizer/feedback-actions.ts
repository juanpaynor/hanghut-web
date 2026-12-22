'use server'

import { createAdminClient } from '@/lib/supabase/admin'
import { authorizeEventSettings } from '@/lib/organizer/authorize-event-settings'

/**
 * Organizer side of event feedback.
 *
 * event_feedback is closed to anon/authenticated, so every read here is an
 * explicit authorizeEventSettings() check followed by the admin client: the
 * decision is made in one visible place rather than by an RLS predicate that
 * quietly returns nothing.
 */

export interface FeedbackSummary {
    asked: number
    waiting: number
    responses: number
    average: number | null
    comments: number
    stars: Record<'1' | '2' | '3' | '4' | '5', number>
}

export interface FeedbackResponse {
    id: string
    name: string | null
    email: string
    rating: number
    comment: string | null
    attended: boolean
    responded_at: string
}

const PAGE_SIZE = 25

export async function getEventFeedback(
    eventId: string,
    page = 0,
    onlyWithComments = false,
): Promise<{ enabled: boolean; summary: FeedbackSummary; responses: FeedbackResponse[]; total: number; pageSize: number } | { error: string }> {
    const auth = await authorizeEventSettings(eventId)
    if ('error' in auth) return { error: auth.error }

    const admin = createAdminClient()
    const layout = (auth.event.layout_config ?? {}) as Record<string, any>
    const enabled = layout?.feedback?.enabled !== false

    const { data: summary, error: sErr } = await admin.rpc('get_event_feedback_summary', { p_event_id: eventId })
    if (sErr) return { error: 'Could not load feedback.' }

    let q = admin
        .from('event_feedback')
        .select('id, name, email, rating, comment, attended, responded_at', { count: 'exact' })
        .eq('event_id', eventId)
        .not('rating', 'is', null)
    if (onlyWithComments) q = q.not('comment', 'is', null)
    const from = Math.max(0, page) * PAGE_SIZE
    const { data, count, error } = await q
        .order('responded_at', { ascending: false })
        .range(from, from + PAGE_SIZE - 1)
    if (error) return { error: 'Could not load feedback.' }

    return {
        enabled,
        summary: summary as FeedbackSummary,
        responses: (data ?? []) as FeedbackResponse[],
        total: count ?? 0,
        pageSize: PAGE_SIZE,
    }
}

/** Every response, for the CSV download. Paged past PostgREST's 1,000-row cap. */
export async function getAllEventFeedback(eventId: string): Promise<{ rows: FeedbackResponse[] } | { error: string }> {
    const auth = await authorizeEventSettings(eventId)
    if ('error' in auth) return { error: auth.error }

    const admin = createAdminClient()
    const rows: FeedbackResponse[] = []
    for (let from = 0; ; from += 1000) {
        const { data, error } = await admin
            .from('event_feedback')
            .select('id, name, email, rating, comment, attended, responded_at')
            .eq('event_id', eventId)
            .not('rating', 'is', null)
            .order('responded_at', { ascending: false })
            .range(from, from + 999)
        if (error) return { error: 'Could not load feedback.' }
        rows.push(...((data ?? []) as FeedbackResponse[]))
        if (!data || data.length < 1000) break
    }
    return { rows }
}

/** Turn the automatic "How was it?" email on or off for this event. */
export async function setFeedbackEnabled(
    eventId: string,
    enabled: boolean,
): Promise<{ success?: boolean; error?: string }> {
    const auth = await authorizeEventSettings(eventId)
    if ('error' in auth) return { error: auth.error }

    const current = (auth.event.layout_config ?? {}) as Record<string, any>
    const next = { ...current, feedback: { ...(current.feedback ?? {}), enabled } }

    const admin = createAdminClient()
    // .select('id') so an update that matched nothing is reported, not
    // mistaken for success (supabase returns error === null either way).
    const { data, error } = await admin
        .from('events')
        .update({ layout_config: next })
        .eq('id', eventId)
        .select('id')
    if (error) return { error: error.message }
    if (!data || data.length === 0) return { error: 'Event not found.' }
    return { success: true }
}
