'use server'

import { createClient } from '@/lib/supabase/server'

/**
 * The attendee side of event feedback: the /feedback/<token> page.
 *
 * The token in the URL is the only authorization, the same model as /t and /d:
 * attendees are mostly guests with no account, and a login wall is why
 * experience reviews have zero rows. Every call goes through a SECURITY DEFINER
 * function; the event_feedback table itself is closed to anon and authenticated.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface FeedbackForm {
    event_id: string
    event_title: string
    cover_image_url: string | null
    starts_at: string | null
    venue_name: string | null
    organizer_name: string | null
    organizer_photo: string | null
    name: string | null
    rating: number | null
    comment: string | null
    responded_at: string | null
    opted_out: boolean
    closed: boolean
}

export async function getFeedbackForm(token: string): Promise<FeedbackForm | null> {
    if (!UUID_RE.test(token)) return null
    const supabase = await createClient()
    const { data, error } = await supabase.rpc('get_event_feedback_form', { p_token: token })
    if (error || !data) return null
    return data as FeedbackForm
}

export async function submitFeedback(
    token: string,
    rating: number,
    comment: string,
): Promise<{ ok: true } | { error: string }> {
    if (!UUID_RE.test(token)) return { error: 'This link is not valid.' }
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) return { error: 'Pick from 1 to 5 stars.' }
    const supabase = await createClient()
    const { error } = await supabase.rpc('submit_event_feedback', {
        p_token: token,
        p_rating: rating,
        p_comment: comment.slice(0, 2000),
    })
    if (error) {
        return { error: error.code === 'P0002' ? 'This feedback link has closed.' : 'Could not save. Please try again.' }
    }
    return { ok: true }
}

export async function optOutOfFeedback(token: string): Promise<{ ok: true } | { error: string }> {
    if (!UUID_RE.test(token)) return { error: 'This link is not valid.' }
    const supabase = await createClient()
    const { error } = await supabase.rpc('feedback_opt_out', { p_token: token })
    if (error) return { error: 'Could not save. Please try again.' }
    return { ok: true }
}
