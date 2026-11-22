'use server'

import { randomBytes } from 'node:crypto'
import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'

export interface StatusLink {
    id: string
    token: string
    label: string | null
    show_revenue: boolean
    is_active: boolean
    expires_at: string | null
    created_at: string
    revoked_at: string | null
    view_count: number
    last_viewed_at: string | null
}

const COLUMNS =
    'id, token, label, show_revenue, is_active, expires_at, created_at, revoked_at, view_count, last_viewed_at'

/**
 * Roles that may MINT a status link.
 *
 * A status link is a standing grant to anyone it is forwarded to, so creating
 * one is a sharing decision, not a door-shift one. Scanners, cashiers, finance
 * and marketing deliberately cannot mint them — they can work the event without
 * being able to hand out its numbers.
 *
 * Kept as a literal list rather than "any team member" because the previous
 * version leaned on an RLS predicate for this and the UI never learned the
 * answer, which is the whole bug below.
 */
const MINT_ROLES = ['owner', 'manager'] as const

/**
 * May this caller mint and manage this event's status links?
 *
 * ── WHY THIS IS NOT EXPORTED ────────────────────────────────────────────────
 *
 * Every export of a 'use server' module is a callable RPC endpoint reachable
 * from any browser, so an authorization helper must never be one. This is the
 * same reasoning that put authorizeEventSettings() in a plain module; here the
 * helper has no callers outside this file, so a module-private function is
 * enough. Do not export it.
 *
 * ── WHY IT EXISTS (the bug it fixes) ────────────────────────────────────────
 *
 * This file used to do the write with the CALLER's client and let the
 * `event_status_links_owner` RLS policy decide. That policy allows only
 *
 *     partners.user_id = auth.uid()   OR   an active owner/manager team seat
 *
 * and nothing else — no platform admin, no platform-support seat whose role is
 * anything other than owner/manager. Verified on prod 2026-11-22: both
 * platform-admin accounts evaluate FALSE on another partner's event, so every
 * "Create link" press returned "Could not create link" with no way to tell a
 * permission problem from a broken feature. Of the 43 links ever minted, 37
 * were by the partner owner — the non-owner paths had barely ever worked.
 *
 * Worse, the UI rendered the create form to EVERY viewer of the event
 * dashboard, gated only on `!event.is_external`. On one real event three of the
 * five people who could open it (a ghost finance seat and two scanners) were
 * shown a button the database would always refuse.
 *
 * ── THE FOUR WAYS IN ────────────────────────────────────────────────────────
 *
 *   the partner who owns the event
 *   an active team seat with an owner/manager role (ghost seats included — a
 *       platform-support MANAGER is owner-equivalent by design)
 *   a platform admin (users.is_admin — the COLUMN, never user_metadata, which
 *       callers can set on themselves)
 *
 * Deliberately NOT getActingPartnerId(): it returns the first platform-support
 * seat regardless of role, so a ghost FINANCE seat would resolve to the owning
 * partner and quietly gain mint rights. The role test has to be explicit.
 *
 * Read and write with the admin client on purpose, for the reason given in
 * authorize-event-settings.ts: the decision is made HERE, explicitly, instead
 * of letting an RLS predicate return no rows and leave the caller unable to
 * tell "not allowed" from "does not exist". The RLS policy stays as the
 * backstop for anything that reaches this table by another route.
 */
async function authorize(eventId: string): Promise<
    { userId: string } | { error: string }
> {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return { error: 'Not authenticated' }

    const admin = createAdminClient()

    const { data: event } = await admin
        .from('events')
        .select('id, organizer_id')
        .eq('id', eventId)
        .maybeSingle()
    if (!event) return { error: 'Event not found' }

    const { data: owned } = await admin
        .from('partners')
        .select('id')
        .eq('id', event.organizer_id)
        .eq('user_id', user.id)
        .maybeSingle()
    if (owned) return { userId: user.id }

    const { data: seat } = await admin
        .from('partner_team_members')
        .select('role')
        .eq('partner_id', event.organizer_id)
        .eq('user_id', user.id)
        .eq('is_active', true)
        .maybeSingle()
    if (seat && (MINT_ROLES as readonly string[]).includes(seat.role)) {
        return { userId: user.id }
    }

    const { data: me } = await admin
        .from('users')
        .select('is_admin')
        .eq('id', user.id)
        .maybeSingle()
    if (me?.is_admin === true) return { userId: user.id }

    return {
        error: 'Only the event owner, a manager, or HangHut support can create status links.',
    }
}

/**
 * Returns the links AND whether this caller may create one.
 *
 * `canCreate` is returned alongside the data rather than exposed as its own
 * server action, so the capability check never becomes a browser-reachable
 * endpoint. The dashboard uses it to show an explanation instead of a button
 * that cannot work.
 */
export async function getStatusLinks(eventId: string) {
    const auth = await authorize(eventId)

    const admin = createAdminClient()
    const { data, error } = await admin
        .from('event_status_links')
        .select(COLUMNS)
        .eq('event_id', eventId)
        .order('created_at', { ascending: false })

    if (error) {
        console.error('getStatusLinks error:', error)
        return { error: 'Failed to load status links', canCreate: false }
    }

    // Someone who cannot mint can still SEE the links their owner created —
    // the page they point at is public to anyone holding the URL anyway, so
    // hiding the list from a scanner protects nothing and only confuses them.
    return { links: (data ?? []) as StatusLink[], canCreate: !('error' in auth) }
}

export async function createStatusLink(opts: {
    eventId: string
    label?: string
    showRevenue?: boolean
}) {
    const auth = await authorize(opts.eventId)
    if ('error' in auth) return { error: auth.error }

    // 32 bytes, base64url. The token IS the credential — there is no second
    // factor behind it — so it is generated server-side with a CSPRNG and never
    // derived from the label. A readable slug here would be a guessable one.
    const token = randomBytes(32).toString('base64url')

    const admin = createAdminClient()
    const { data, error } = await admin
        .from('event_status_links')
        .insert({
            event_id: opts.eventId,
            token,
            label: opts.label?.trim()?.slice(0, 80) || null,
            show_revenue: opts.showRevenue === true,
            created_by: auth.userId,
        })
        .select(COLUMNS)
        .single()

    if (error) {
        console.error('createStatusLink error:', error)
        return { error: 'Could not create the link.' }
    }

    revalidatePath(`/organizer/events/${opts.eventId}`)
    return { link: data as StatusLink }
}

/**
 * Revoke is a one-way door on purpose. Re-enabling a link someone has already
 * been given back their access without them doing anything, which is exactly the
 * situation revoking exists to end — so there is no un-revoke, only a new link.
 *
 * eventId is authorized, and the update is scoped to BOTH the id and that event,
 * so a caller authorized on one event cannot pass another event's link id.
 */
export async function revokeStatusLink(id: string, eventId: string) {
    const auth = await authorize(eventId)
    if ('error' in auth) return { error: auth.error }

    const admin = createAdminClient()
    const { data, error } = await admin
        .from('event_status_links')
        .update({ is_active: false, revoked_at: new Date().toISOString() })
        .eq('id', id)
        .eq('event_id', eventId)
        .select('id')

    if (error) {
        console.error('revokeStatusLink error:', error)
        return { error: 'Could not revoke the link.' }
    }
    // .select() on purpose: an update that matches no row returns error === null,
    // so without this the action would report success having written nothing.
    if (!data || data.length === 0) {
        return { error: 'That link no longer exists.' }
    }

    revalidatePath(`/organizer/events/${eventId}`)
    return { success: true }
}

/** Toggle whether a live link also shows gross sales. */
export async function setStatusLinkRevenue(id: string, eventId: string, showRevenue: boolean) {
    const auth = await authorize(eventId)
    if ('error' in auth) return { error: auth.error }

    const admin = createAdminClient()
    const { data, error } = await admin
        .from('event_status_links')
        .update({ show_revenue: showRevenue })
        .eq('id', id)
        .eq('event_id', eventId)
        .select('id')

    if (error) {
        console.error('setStatusLinkRevenue error:', error)
        return { error: 'Could not update the link.' }
    }
    if (!data || data.length === 0) {
        return { error: 'That link no longer exists.' }
    }

    revalidatePath(`/organizer/events/${eventId}`)
    return { success: true }
}
