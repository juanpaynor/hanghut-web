'use server'

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { revalidatePath } from 'next/cache'

export type ScanResult =
    | { success: true, ticket: any, message: string }
    | { success: false, message: string, details?: string, ticket?: any }

/** A scanned code IS a ticket (paper codes especially), so logs only ever get a stub. */
function maskCode(code: string) {
    const c = String(code ?? '')
    return c.length <= 8 ? `[${c.length} chars]` : `${c.slice(0, 5)}…[${c.length} chars]`
}

export async function processScan(code: string, eventId?: string): Promise<ScanResult> {
    console.log('[Scan] START - Code:', maskCode(code), 'EventId:', eventId)
    // Paper tickets (HHP1-…) are only ever judged by scan_ticket. The legacy
    // fallback below knows nothing about asleep / voided paper, so it must
    // never be the one to answer for them.
    const isPaper = String(code ?? '').trim().toUpperCase().startsWith('HHP1-')

    const supabase = await createClient()

    // 1. Auth Check (Standard Client)
    const { data: { user }, error: authError } = await supabase.auth.getUser()
    console.log('[Scan] Auth Result - User:', user?.id, 'Error:', authError)

    if (!user) {
        return { success: false, message: 'Unauthorized. Please login.' }
    }

    console.log('[Scan] User authenticated:', user.id)

    // Use Admin Client to bypass RLS for lookup
    const adminClient = createAdminClient()

    // 2. Fetch Ticket (Optimized RPC)
    try {
        console.log('[Scan] Attempting RPC scan_ticket...')
        const { data: rpcResult, error: rpcError } = await adminClient.rpc('scan_ticket', {
            p_code: code,
            p_user_id: user.id,
            p_event_id: eventId || null
        })

        if (!rpcError && rpcResult) {
            console.log('[Scan] RPC Success:', rpcResult.success)
            // RPC returns { success, message, ticket, details } matches ScanResult structure mostly
            // but we might need to map it if exact types differ.
            // Our RPC returns jsonb which maps to any.
            if (rpcResult.success && rpcResult.ticket?.id) {
                rpcResult.ticket.answers = await ticketAnswers(adminClient, rpcResult.ticket.id)
            }
            return rpcResult as ScanResult
        } else if (rpcError?.code === 'P0013') {
            // WRONG NIGHT. A ticket for one night of a multi-night event, scanned
            // on another. The refusal comes from the database (trigger
            // require_right_night_at_door), so scan_ticket raises instead of
            // returning a result. Answer it here: falling through to the legacy
            // path would show door staff a vague failure on a ticket that is
            // perfectly real -- just for a different night.
            return {
                success: false,
                message: rpcError.hint === 'NIGHT_CANCELLED' ? 'Night Cancelled' : 'Wrong Night',
                details: (rpcError.message || '').replace(/^WRONG_NIGHT:\s*/, '')
                    .replace(/^this ticket/, 'This ticket'),
            }
        } else if (rpcError?.code === 'P0015') {
            return { success: false, message: 'Paper ticket', details: 'Scan the QR code on the paper ticket itself.' }
        } else if (isPaper) {
            console.warn('[Scan] RPC failed on a paper code:', rpcError?.code)
            return { success: false, message: 'Scanner unavailable', details: 'Could not check this paper ticket. Try again in a moment.' }
        } else {
            console.warn('[Scan] RPC Failed or Returned Null:', rpcError)
            // If RPC doesn't exist or fails unexpectedly, fall back to legacy
        }
    } catch (err) {
        console.error('[Scan] RPC Exception:', err)
        if (isPaper) {
            return { success: false, message: 'Scanner unavailable', details: 'Could not check this paper ticket. Try again in a moment.' }
        }
        // Fallback
    }

    console.log('[Scan] Falling back to Legacy Logic...')
    const legacy = await processScanLegacy(adminClient, user.id, code, eventId)
    if (legacy.success && legacy.ticket?.id) {
        legacy.ticket.answers = await ticketAnswers(adminClient, legacy.ticket.id)
    }
    return legacy
}

/**
 * The answers the organizer marked "Show on ticket" (e.g. "Drink: Coke"), so
 * the door can hand over the right thing. The same function the ticket page
 * uses. Never allowed to fail a scan: an admission matters more than a label.
 */
async function ticketAnswers(adminClient: any, ticketId: string) {
    try {
        const { data, error } = await adminClient.rpc('get_ticket_display_answers', { p_ticket_id: ticketId })
        if (error || !Array.isArray(data)) return []
        return data as { question_id: string; label: string; values: string[] }[]
    } catch {
        return []
    }
}

// Legacy Logic (Refactored from original processScan)
async function processScanLegacy(adminClient: any, userId: string, code: string, eventId?: string): Promise<ScanResult> {
    // 2. Fetch Ticket (Enhanced Lookup)
    let query = adminClient
        .from('tickets')
        .select(`
            *,
            events (
                id,
                title,
                organizer_id
            ),
            ticket_tiers (
                name,
                description,
                price
            ),
            purchase_intents (
                guest_name,
                guest_email
            ),
            user:users!tickets_user_id_fkey (
                display_name,
                email
            )
        `)

    // Determine strategy based on code format
    const isUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(code)
    const isTicketNum = code.toUpperCase().startsWith('TK-')

    if (isUUID) {
        query = query.eq('id', code)
    } else if (isTicketNum) {
        query = query.eq('ticket_number', code.toUpperCase())
    } else {
        query = query.eq('qr_code', code)
    }

    const { data: ticket, error } = await query.single()

    if (error || !ticket) {
        console.log('[Scan] Initial query failed, trying fallback extraction')
        // Fallback: Check composite extraction
        if (code.includes(':')) {
            const parts = code.split(':')
            if (parts[0] && /^[0-9a-f]{8}-[0-9a-f]{4}/i.test(parts[0])) {
                const retryId = parts[0]
                console.log('[Scan] Retrying with extracted ID:', retryId)

                const { data: retryTicket, error: retryError } = await adminClient
                    .from('tickets')
                    .select(`
                        *, 
                        events (id, title, organizer_id), 
                        ticket_tiers (name),
                        purchase_intents (guest_name, guest_email),
                        user:users!tickets_user_id_fkey (display_name, email)
                    `)
                    .eq('id', retryId)
                    .single()

                console.log('[Scan] Retry Result - Found:', !!retryTicket, 'Error:', retryError?.message)

                if (retryTicket) {
                    console.log('[Scan] Calling validation for retry ticket')
                    return handleTicketValidation(retryTicket, eventId, userId, adminClient)
                } else {
                    console.log('[Scan] FAIL - Retry ticket not found')
                }
            }
        }
        console.log('[Scan] FAIL - No ticket found after all attempts')
        return { success: false, message: 'Ticket Not Found' }
    }

    return handleTicketValidation(ticket, eventId, userId, adminClient)
}

// 3. Validation Logic
async function handleTicketValidation(ticket: any, activeEventId: string | undefined, userId: string, adminClient: any): Promise<ScanResult> {

    console.log('[Scan] >> VALIDATION START')
    console.log('[Scan] Ticket ID:', ticket.id, 'Event ID:', ticket.event_id)
    console.log('[Scan] Scanner User ID:', userId)

    // Authorization Check: Is this user allowed to scan for this ticket's event?
    const organizerId = ticket.events?.organizer_id
    console.log('[Scan] Event Organizer ID:', organizerId)

    if (!organizerId) {
        console.log('[Scan] FAIL - No organizer on event')
        return { success: false, message: 'Configuration Error', details: 'Event has no organizer' }
    }

    console.log('[Scan] Checking if user', userId, 'is owner/member of organizer', organizerId)

    // Check if user is Owner OR Team Member
    // Parallel check for performance
    const [ownerCheck, teamCheck] = await Promise.all([
        adminClient.from('partners').select('id').eq('id', organizerId).eq('user_id', userId).single(),
        adminClient.from('partner_team_members').select('id').eq('partner_id', organizerId).eq('user_id', userId).single()
    ])

    console.log('[Scan] Owner check - Data:', !!ownerCheck.data, 'Error:', ownerCheck.error?.message)
    console.log('[Scan] Team check - Data:', !!teamCheck.data, 'Error:', teamCheck.error?.message)

    if (!ownerCheck.data && !teamCheck.data) {
        console.log('[Scan] FAIL - User is not authorized for this event organizer')
        return { success: false, message: 'Unauthorized', details: 'You are not a team member for this event.' }
    }

    console.log('[Scan] Authorization SUCCESS')

    // Verify Event Match (if scanner selected one)
    if (activeEventId && ticket.event_id !== activeEventId) {
        return {
            success: false,
            message: 'Wrong Event',
            details: `This ticket is for "${ticket.events?.title}"`,
            ticket
        }
    }

    // Check Status
    const status = ticket.status

    // A table ticket admits a whole party and is counted through one person at
    // a time, which only scan_ticket knows how to do. This legacy path is the
    // fallback for when that RPC is unreachable, and it cannot do the counting
    // without duplicating the logic in a second place that would then drift.
    //
    // It must not guess. The check below refuses anything already carrying a
    // checked_in_at, and scan_ticket stamps that on the FIRST of several
    // arrivals — so without this guard a half-arrived party of eight would be
    // told ALREADY SCANNED and turned away at the door. Saying "retry" is
    // recoverable; turning six people away is not.
    if ((ticket.admits ?? 1) > 1) {
        return {
            success: false,
            message: 'Scanner unavailable',
            details: 'This is a table ticket and the scanner service is not responding. Try again in a moment.',
            ticket: formatTicket(ticket)
        }
    }

    if (status === 'used' || status === 'redeemed' || ticket.checked_in_at) {
        const checkedInDate = ticket.checked_in_at ? new Date(ticket.checked_in_at) : null
        const timeStr = checkedInDate ? checkedInDate.toLocaleTimeString() : 'Previously'

        return {
            success: false,
            message: 'ALREADY SCANNED',
            details: `Checked in at ${timeStr}`,
            ticket: formatTicket(ticket)
        }
    }

    if (status === 'cancelled' || status === 'refunded') {
        return { success: false, message: 'Ticket Voided', details: 'Status: ' + status, ticket: formatTicket(ticket) }
    }

    // Redeem Logic (Admin Client Update)
    const { error: updateError } = await adminClient
        .from('tickets')
        .update({
            status: 'used',
            checked_in_at: new Date().toISOString(),
            checked_in_by: userId
        })
        .eq('id', ticket.id)

    if (updateError) {
        console.error('Scan Update Error:', updateError)
        return { success: false, message: 'Database Error', details: 'Could not update status' }
    }

    // Revalidate organizer pages so they show updated check-in status
    revalidatePath(`/organizer/event/${ticket.event_id}`)
    revalidatePath('/organizer')

    return {
        success: true,
        message: 'Valid Ticket',
        ticket: formatTicket(ticket)
    }
}

/**
 * Merch pickup scan. Scans a merch claim_token and marks it claimed via scan_merch
 * (authz + ship/wrong-event/double-claim guards live in the RPC). Returns the same
 * ScanResult shape as ticket scans — buyer name + items summary map onto ticket
 * fields so the scanner's result card renders without changes.
 */
export async function processMerchScan(code: string, eventId?: string): Promise<ScanResult> {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return { success: false, message: 'Unauthorized. Please login.' }

    const admin = createAdminClient()
    const { data, error } = await admin.rpc('scan_merch', {
        p_claim_token: code.trim(),
        p_user_id: user.id,
        p_event_id: eventId || null,
    })
    if (error) return { success: false, message: 'Scan failed', details: error.message }

    const r = data as any
    const items: string = (r?.claim?.items ?? []).map((i: any) => `${i.quantity}× ${i.name}`).join(', ')
    const asTicket = r?.claim ? { guestName: r.claim.buyer_name || 'Buyer', tier_name: items } : undefined

    if (!r?.success) {
        return { success: false, message: r?.message || 'Invalid merch code', ticket: asTicket }
    }
    if (eventId) revalidatePath('/scan')
    return { success: true, message: 'Merch handed over ✓', ticket: asTicket }
}

function formatTicket(ticket: any) {
    // Priority: user display_name > ticket guest_name > purchase_intent guest_name > 'Guest'
    const displayName = ticket.user?.display_name
        || ticket.guest_name
        || ticket.purchase_intents?.guest_name
        || 'Guest'

    return {
        ...ticket,
        guestName: displayName
    }
}

// Get check-in statistics for an event
export async function getEventCheckInStats(eventId: string) {
    const adminClient = createAdminClient()

    // Get total tickets for this event
    const { count: totalCount } = await adminClient
        .from('tickets')
        .select('*', { count: 'exact', head: true })
        .eq('event_id', eventId)

    const { count: checkedInCount } = await adminClient
        .from('tickets')
        .select('*', { count: 'exact', head: true })
        .eq('event_id', eventId)
        .eq('status', 'used')

    return {
        total: totalCount || 0,
        checkedIn: checkedInCount || 0
    }
}
