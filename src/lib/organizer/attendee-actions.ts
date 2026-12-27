'use server'

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { revalidatePath } from 'next/cache'
import { getEventEarnings } from '@/lib/organizer/event-earnings'

export interface SeatInfo { section?: string; row?: string; seat?: number; label?: string }

export interface Attendee {
    id: string
    status: string
    created_at: string
    user_id: string | null
    ticket_number: string | null
    seat_info: SeatInfo | null
    checked_in_at: string | null
    registration_id: string | null
    guest_info: {
        name: string
        email: string
        phone?: string
    } | null
    user: {
        email: string
        display_name: string
        phone?: string
    } | null
    tier: {
        name: string
        price: number
    } | null
    /** What this ticket ACTUALLY cost at purchase (reflects the price paid + any
     * discount), not the tier's current list price. Falls back to order/qty, then list. */
    amount_paid: number
    /** Total amount captured for the whole order this ticket belongs to. */
    order_total: number
    /** Number of tickets in this ticket's order. */
    order_quantity: number
    payment_id: string | null
    purchase_intent_id: string | null
    /**
     * purchase_intents.access_token — the hosted ticket page at /t/<token>.
     *
     * ORDER-scoped, not ticket-scoped: get_ticket_order resolves the whole
     * order, so this link shows every ticket the buyer bought together. Two
     * rows from the same order therefore copy the SAME link. Null for box
     * office, offline and kiosk sales, which have no purchase intent at all.
     */
    order_token: string | null
    payment_status: string | null
    payment_method: string | null
    refunded_amount: number | null
    refunded_at: string | null
    /**
     * The promo code this ticket's ORDER was bought with, or null.
     *
     * Order-scoped, like order_token: the code is applied to the purchase
     * intent, so every ticket in a multi-ticket order carries the same code.
     *
     * The link has always been recorded on purchase_intents.promo_code_id —
     * it was simply never selected, so no organizer surface could show which
     * code an attendee redeemed. Partners use 100%-off codes as a per-sponsor
     * allocation ledger, which makes "who claimed this code" the question the
     * code exists to answer.
     */
    promo_code: {
        code: string
        discount_type: string | null
        discount_amount: number | null
    } | null
    /**
     * This ticket holder's answers to every per-person question (e.g. the
     * artist they picked). Same "whose answer is on which ticket" rule as the
     * ticket page. Empty when the event has no per-person questions.
     */
    person_answers: PersonAnswer[]
}

export interface PersonAnswer { question_id: string; label: string; values: string[] }

export type AttendeeFilters = {
    page?: number
    limit?: number
    search?: string
    /** Ticket lifecycle axis: all | active (valid+used) | refunded */
    status?: 'all' | 'active' | 'refunded'
    /** Payment method (e.g. GCASH, QRPH, CARDS) or 'all' */
    payment?: string
    /**
     * Promo code: a promo_codes.id, 'any' (used some code), or 'all'.
     *
     * Deliberately no 'none' option. The code lives on the purchase intent, so
     * isolating "used no code" needs an !inner embed plus an IS NULL test, and
     * that silently drops box-office, offline and kiosk tickets — they have no
     * purchase intent at all, yet they plainly used no promo code. A filter that
     * quietly omits door sales is worse than no filter.
     */
    promo?: string
    /** Ticket tier id or 'all' */
    tierId?: string
    /** Check-in axis (orthogonal to status): any | in (scanned) | out (not scanned) */
    checkin?: 'any' | 'in' | 'out'
    /** ISO date bounds on purchase date (inclusive) */
    dateFrom?: string
    dateTo?: string
    /** Sort order */
    sort?: 'newest' | 'oldest' | 'checkin'
}

export async function getEventAttendees(eventId: string, filters: AttendeeFilters = {}) {
    const {
        page = 1,
        limit = 20,
        search = '',
        status = 'all',
        payment = 'all',
        promo = 'all',
        tierId = 'all',
        checkin = 'any',
        dateFrom,
        dateTo,
        sort = 'newest',
    } = filters

    const supabase = await createClient()

    // When filtering by payment method OR promo code, the embed must be !inner so
    // the filter narrows the ticket rows — both columns live on the joined
    // purchase_intent, and against a left embed PostgREST would merely null the
    // embedded object out while returning every ticket.
    const filteringOnIntent =
        (payment && payment !== 'all') || (promo && promo !== 'all')
    const intentInner = filteringOnIntent ? '!inner' : ''

    // Base Query
    let query = supabase
        .from('tickets')
        .select(`
            id,
            status,
            created_at,
            user_id,
            ticket_number,
            seat_info,
            checked_in_at,
            registration_id,
            guest_name,
            guest_email,
            purchase_intent_id,
            legacy_tier_name:tier,
            purchase_intent:purchase_intents${intentInner} (
                access_token,
                xendit_invoice_id,
                unit_price,
                total_amount,
                quantity,
                discount_amount,
                guest_name,
                guest_email,
                guest_phone,
                status,
                payment_method,
                paid_at,
                refunded_amount,
                refunded_at,
                promo:promo_codes (
                    code,
                    discount_type,
                    discount_amount
                )
            ),
            user:users!tickets_user_id_fkey (
                email,
                display_name
            ),
            tier:ticket_tiers (
                name,
                price
            )
        `, { count: 'exact' })
        .eq('event_id', eventId)
        .neq('status', 'available') // Filter out pre-minted inventory
        .neq('status', 'reserved') // Filter out abandoned/incomplete checkouts

    // Status axis: active = attending (valid or checked-in), refunded = voided.
    // Check-in state is a SEPARATE axis (checked_in_at), so 'active' spans both.
    if (status === 'active') {
        query = query.in('status', ['valid', 'used'])
    } else if (status === 'refunded') {
        query = query.eq('status', 'refunded')
    }

    // Check-in axis (orthogonal): scanned tickets have checked_in_at set.
    if (checkin === 'in') {
        query = query.not('checked_in_at', 'is', null)
    } else if (checkin === 'out') {
        query = query.is('checked_in_at', null)
    }

    // Tier filter
    if (tierId && tierId !== 'all') {
        query = query.eq('tier_id', tierId)
    }

    // Payment-method filter (e.g. find QRPH attendees who need a manual refund).
    // Relies on the !inner embed above to filter ticket rows by the joined method.
    if (payment && payment !== 'all') {
        query = query.eq('purchase_intent.payment_method', payment)
    }

    // Promo code. 'any' answers "show me every discounted or comped attendee";
    // a specific id answers "who claimed this sponsor's allocation".
    if (promo === 'any') {
        query = query.not('purchase_intent.promo_code_id', 'is', null)
    } else if (promo && promo !== 'all') {
        query = query.eq('purchase_intent.promo_code_id', promo)
    }

    // Purchase-date range (inclusive). dateTo is treated as end-of-day.
    if (dateFrom) query = query.gte('created_at', dateFrom)
    if (dateTo) query = query.lte('created_at', `${dateTo}T23:59:59.999Z`)

    // Search: ticket # + guest name/email live on the tickets row, but a
    // LOGGED-IN buyer's name/email live on the joined users row — a plain .or()
    // over ticket columns misses them (the old bug). Resolve matching user ids
    // first (admin client, scoped by the search term) and fold them into the OR.
    if (search) {
        const safe = search.replace(/[,()*]/g, ' ').trim()
        if (safe) {
            const clauses = [
                `ticket_number.ilike.%${safe}%`,
                `guest_name.ilike.%${safe}%`,
                `guest_email.ilike.%${safe}%`,
            ]
            try {
                const admin = createAdminClient()
                const { data: users } = await admin
                    .from('users')
                    .select('id')
                    .or(`display_name.ilike.%${safe}%,email.ilike.%${safe}%`)
                    .limit(100)
                const ids = (users || []).map((u: any) => u.id)
                if (ids.length) clauses.push(`user_id.in.(${ids.join(',')})`)
            } catch {
                // Non-fatal — fall back to ticket-column search only.
            }
            query = query.or(clauses.join(','))
        }
    }

    // Pagination
    const from = (page - 1) * limit
    const to = from + limit - 1

    // Sort
    if (sort === 'oldest') {
        query = query.order('created_at', { ascending: true })
    } else if (sort === 'checkin') {
        query = query.order('checked_in_at', { ascending: false, nullsFirst: false })
            .order('created_at', { ascending: false })
    } else {
        query = query.order('created_at', { ascending: false })
    }

    const { data: tickets, error, count } = await query.range(from, to)

    if (error) {
        console.error('Error fetching attendees:', error)
        throw new Error('Failed to fetch attendees')
    }

    // Map to Attendee Interface
    const attendees: Attendee[] = tickets.map((t: any) => {
        const pi = t.purchase_intent || {}
        const orderQty = Number(pi.quantity) || 1
        const orderTotal = Number(pi.total_amount) || 0
        // What this single ticket actually cost. Prefer the unit_price captured at
        // purchase (survives later tier price edits), fall back to splitting the
        // order total across its tickets, and only then to the tier's list price.
        const amountPaid =
            Number(pi.unit_price) > 0 ? Number(pi.unit_price)
            : orderTotal > 0 ? orderTotal / orderQty
            : (t.tier?.price ?? 0)
        return {
        id: t.id,
        status: t.status,
        created_at: pi.paid_at || t.created_at,
        user_id: t.user_id,
        ticket_number: t.ticket_number || null,
        seat_info: t.seat_info || null,
        checked_in_at: t.checked_in_at || null,
        registration_id: t.registration_id || null,
        payment_id: pi.xendit_invoice_id || null,
        purchase_intent_id: t.purchase_intent_id,
        order_token: pi.access_token || null,
        payment_status: pi.status || null,
        payment_method: pi.payment_method || null,
        refunded_amount: pi.refunded_amount || 0,
        refunded_at: pi.refunded_at || null,
        promo_code: pi.promo ? {
            code: pi.promo.code,
            discount_type: pi.promo.discount_type ?? null,
            // numeric arrives as a string over PostgREST.
            discount_amount: pi.promo.discount_amount === null || pi.promo.discount_amount === undefined
                ? null
                : Number(pi.promo.discount_amount),
        } : null,
        amount_paid: amountPaid,
        order_total: orderTotal,
        order_quantity: orderQty,
        // Prefer explicit tier relation, fallback to legacy text column
        tier: t.tier ? t.tier : {
            name: t.legacy_tier_name || 'General Admission',
            price: pi.unit_price || 0
        },
        user: t.user ? {
            email: t.user.email,
            display_name: t.user.display_name,
        } : null,
        // pi.guest_name is part of the test, not just the fallback: a box-office
        // door sale can legitimately have a NAME and no email, and without it here
        // that attendee renders with no identity at all.
        guest_info: (t.guest_name || t.guest_email || pi.guest_name || pi.guest_email) ? {
            name: t.guest_name || pi.guest_name,
            email: t.guest_email || pi.guest_email,
            phone: pi.guest_phone
        } : null,
        person_answers: [],
        }
    })

    // Per-person answers for this page of tickets, in one call. The ids came
    // from the query above, which ran under the organizer's own permissions, so
    // the admin client only ever reads tickets they can already see. Never
    // allowed to fail the list: the attendees matter more than a column.
    if (attendees.length > 0) {
        try {
            const { data: byTicket, error: answersError } = await createAdminClient()
                .rpc('get_tickets_person_answers', { p_ticket_ids: attendees.map(a => a.id) })
            if (answersError) throw answersError
            const map = (byTicket ?? {}) as Record<string, PersonAnswer[]>
            for (const a of attendees) a.person_answers = Array.isArray(map[a.id]) ? map[a.id] : []
        } catch (e) {
            console.error('get_tickets_person_answers failed', e)
        }
    }

    return { attendees, total: count || 0 }
}

/**
 * Distinct payment methods actually used for this event's attendees — drives the
 * payment-method filter dropdown so it always matches the real data (cards, QRPH,
 * GCash, direct debit, etc.) instead of a hardcoded list. Scoped to intents that
 * produced attendees (completed/refunded); excludes the unresolved 'multiple' placeholder.
 */
export interface PromoCodeUsage {
    id: string
    code: string
    /** Orders that redeemed it on THIS event, for the dropdown's count. */
    orders: number
}

/**
 * Promo codes actually redeemed on this event, for the attendee filter.
 *
 * Only used codes, not every code defined on the event: an organizer running
 * one code per sponsor can have dozens declared and three redeemed, and listing
 * the unredeemed ones makes the dropdown a wall of dead options. The manager tab
 * is where you see codes that nobody has used.
 *
 * Counts orders, not tickets. The code is applied to the purchase intent, so a
 * single redemption can carry ten tickets — "3" here means three redemptions.
 */
export async function getEventPromoCodesUsed(eventId: string): Promise<PromoCodeUsage[]> {
    const supabase = await createClient()
    const { data, error } = await supabase
        .from('purchase_intents')
        .select('promo_code_id, promo:promo_codes!inner (id, code)')
        .eq('event_id', eventId)
        .in('status', ['completed', 'refunded'])
        .not('promo_code_id', 'is', null)

    if (error) {
        // Non-fatal: the filter simply does not appear.
        console.error('Error fetching used promo codes:', error)
        return []
    }

    const byId = new Map<string, PromoCodeUsage>()
    for (const row of (data || []) as any[]) {
        const promo = row.promo
        if (!promo?.id || !promo?.code) continue
        const existing = byId.get(promo.id)
        if (existing) existing.orders += 1
        else byId.set(promo.id, { id: promo.id, code: promo.code, orders: 1 })
    }

    return Array.from(byId.values()).sort((a, b) =>
        b.orders - a.orders || a.code.localeCompare(b.code))
}

export async function getEventPaymentMethods(eventId: string): Promise<string[]> {
    const supabase = await createClient()
    const { data } = await supabase
        .from('purchase_intents')
        .select('payment_method')
        .eq('event_id', eventId)
        .in('status', ['completed', 'refunded'])
        .not('payment_method', 'is', null)
    const set = new Set<string>()
    for (const r of (data || []) as any[]) {
        const m = (r.payment_method || '').toUpperCase()
        if (m && m !== 'MULTIPLE') set.add(m)
    }
    return Array.from(set).sort()
}

/** Ticket tiers for this event — drives the tier filter dropdown. */
export async function getEventTiers(eventId: string): Promise<{ id: string; name: string }[]> {
    const supabase = await createClient()
    const { data } = await supabase
        .from('ticket_tiers')
        // ticket_tiers orders by sort_order — display_order is the
        // registration_questions column and does not exist here, so this query
        // errored out and the tier filter was silently always empty.
        .select('id, name, sort_order')
        .eq('event_id', eventId)
        .order('sort_order', { ascending: true })
    return (data || []).map((t: any) => ({ id: t.id, name: t.name }))
}

/** One row per ticket tier: how many were actually bought, not just scanned. */
export interface TierSales {
    tierId: string | null
    name: string
    price: number | null
    capacity: number | null
    sold: number
    checkedIn: number
    refunded: number
    revenue: number
}

/**
 * Sales-side tier breakdown for the Attendees page. Aggregated in Postgres —
 * `sold` counts valid + used tickets, the same set the Attendees stat counts, so
 * the rows always add up to the number above them.
 */
export async function getEventTierSales(eventId: string): Promise<TierSales[]> {
    const supabase = await createClient()
    const { data, error } = await supabase.rpc('get_event_tier_sales', { p_event_id: eventId })
    if (error || !data) return []
    return (data as any[]).map((r) => ({
        tierId: r.tier_id ?? null,
        name: r.tier_name || 'General Admission',
        price: r.price === null ? null : Number(r.price),
        capacity: r.quantity_total === null ? null : Number(r.quantity_total),
        sold: Number(r.sold || 0),
        checkedIn: Number(r.checked_in || 0),
        refunded: Number(r.refunded || 0),
        revenue: Number(r.revenue || 0),
    }))
}

/** Top-of-page attendee stats (independent of the current filter/page). */
export async function getAttendeeStats(eventId: string) {
    const supabase = await createClient()
    const [attendeeRes, checkedInRes, paidRes, earnings] = await Promise.all([
        supabase.from('tickets').select('id', { count: 'exact', head: true }).eq('event_id', eventId).in('status', ['valid', 'used']),
        supabase.from('tickets').select('id', { count: 'exact', head: true }).eq('event_id', eventId).eq('status', 'used'),
        supabase.from('purchase_intents').select('total_amount, refunded_amount').eq('event_id', eventId).in('status', ['completed', 'refunded']),
        // Shared with the event overview, so the two surfaces can never quote
        // different net figures for the same event.
        getEventEarnings(eventId),
    ])
    // Net revenue: refunds set refunded_amount on the intent but never flip its
    // status, so a plain sum of total_amount double-counts refunded orders. Subtract
    // what was actually returned to keep this in step with the event-overview figure.
    const revenue = (paidRes.data || []).reduce(
        (s: number, p: any) => s + Number(p.total_amount || 0) - Number(p.refunded_amount || 0),
        0,
    )
    return {
        attendees: attendeeRes.count || 0,
        checkedIn: checkedInRes.count || 0,
        revenue,
        earnings,
    }
}

export interface RegistrationAnswerView { label: string; answer: string }

/** Loads an attendee's registration question answers on demand (View answers). */
export async function getRegistrationAnswers(registrationId: string): Promise<RegistrationAnswerView[]> {
    const supabase = await createClient()
    const { data } = await supabase
        .from('registration_answers')
        .select('answer, question:registration_questions(label, display_order)')
        .eq('registration_id', registrationId)

    const pretty = (raw: string | null): string => {
        if (!raw) return '—'
        const s = String(raw).trim()
        if (s.startsWith('[')) {
            try { const arr = JSON.parse(s); if (Array.isArray(arr)) return arr.join(', ') } catch { /* keep raw */ }
        }
        if (s === 'true') return 'Yes'
        if (s === 'false') return 'No'
        return s
    }

    return (data || [])
        .map((a: any) => ({
            label: a.question?.label ?? 'Question',
            answer: pretty(a.answer),
            order: a.question?.display_order ?? 0,
        }))
        .sort((a, b) => a.order - b.order)
        .map(({ label, answer }) => ({ label, answer }))
}

export async function refundTicket(ticketId: string, eventId: string, reason: string = 'Requested by organizer') {
    const supabase = await createClient()

    // 1. Fetch ticket with intent and tier info
    const { data: ticket, error: ticketError } = await supabase
        .from('tickets')
        .select('*, tier:ticket_tiers(id, price), purchase_intent:purchase_intents(id, total_amount, quantity, status, xendit_invoice_id)')
        .eq('id', ticketId)
        .single()

    if (ticketError || !ticket) {
        throw new Error('Ticket not found')
    }

    if (ticket.status === 'refunded') {
        throw new Error('Ticket is already refunded')
    }

    const intent = Array.isArray(ticket.purchase_intent) ? ticket.purchase_intent[0] : ticket.purchase_intent
    if (!intent) {
        throw new Error('No purchase intent found for this ticket')
    }

    if (intent.status !== 'completed' && intent.status !== 'paid') {
        throw new Error('Cannot refund — payment was not completed')
    }

    // 2. Calculate refund amount (per-ticket price)
    const tier = Array.isArray(ticket.tier) ? ticket.tier[0] : ticket.tier
    const perTicketPrice = tier?.price || (intent.total_amount / (intent.quantity || 1))

    // 3. Call the request-refund edge function (handles Xendit API + MASTER transfer + rollback)
    const { data: { session } } = await supabase.auth.getSession()

    const response = await fetch(
        `${process.env.NEXT_PUBLIC_SUPABASE_URL}/functions/v1/request-refund`,
        {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${session?.access_token}`,
            },
            body: JSON.stringify({
                intent_id: intent.id,
                amount: perTicketPrice,
                reason: reason,
                intent_type: 'event',
            }),
        }
    )

    const result = await response.json()

    if (!response.ok || !result.success) {
        const errorMsg = result.error || 'Refund failed'
        const errorCode = result.code || 'UNKNOWN'
        console.error('[Refund] Edge function error:', errorCode, errorMsg)

        if (errorCode === 'INSUFFICIENT_BALANCE') {
            throw new Error('Insufficient balance in organizer wallet. Please top up first.')
        }
        throw new Error(`Refund failed: ${errorMsg}`)
    }

    // 4. Mark this specific ticket as refunded (edge function handles intent-level updates, we handle per-ticket)
    const { error: updateError } = await supabase
        .from('tickets')
        .update({ status: 'refunded', updated_at: new Date().toISOString() })
        .eq('id', ticketId)

    if (updateError) {
        console.error('[Refund] Failed to update ticket status:', updateError)
        // Don't throw — the actual refund succeeded, this is just a DB status update
    }

    // 5. The tier's sold count needs no step here.
    //
    // `trigger_update_tier_quantity_sold` fires on the status UPDATE above and
    // recounts the tier from the tickets table. It owns that column.
    //
    // What used to be here was an rpc('decrement_tier_sold') with a manual
    // decrement in a catch block. Both halves were wrong:
    //   - `decrement_tier_sold` HAS NEVER EXISTED on prod (verified 2026-11-28,
    //     no function of that name in any schema), so the call always failed.
    //   - supabase-js .rpc() RESOLVES with { error } instead of throwing, so the
    //     catch never ran and the "fallback" was dead code from day one.
    // The net effect was a no-op, which is why the counts looked right: the
    // trigger was doing all the work. Creating a real `decrement_tier_sold`
    // later would have turned this into an actual double-decrement.

    revalidatePath(`/organizer/events/${eventId}`)
    return { success: true, refundId: result.data?.id }
}

export async function markIntentAsRefunded(intentId: string, eventId: string, reason: string = 'Full order refund by organizer') {
    const supabase = await createClient()

    // 1. Get intent details
    const { data: intent } = await supabase
        .from('purchase_intents')
        .select('id, status')
        .eq('id', intentId)
        .single()

    if (!intent) {
        throw new Error('Purchase intent not found')
    }

    if (intent.status === 'refunded') {
        return { success: true, finalized: true }
    }

    // 2. Money: request-refund edge fn (full order — no amount). This also sets
    //    refunded_amount/refunded_at on the intent. NOTE: this is the ONLY call to
    //    request-refund on this path — callers must not invoke it separately (doing so
    //    trips the idempotency guard and blocks the DB finalize below).
    const { data: { session } } = await supabase.auth.getSession()

    const response = await fetch(
        `${process.env.NEXT_PUBLIC_SUPABASE_URL}/functions/v1/request-refund`,
        {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${session?.access_token}`,
            },
            body: JSON.stringify({
                intent_id: intentId,
                reason: reason,
                intent_type: 'event',
            }),
        }
    )

    const result = await response.json()

    if (!response.ok || !result.success) {
        const errorMsg = result.error || 'Refund failed'
        const errorCode = result.code || 'UNKNOWN'
        console.error('[Refund] Edge function error:', errorCode, errorMsg)

        if (errorCode === 'INSUFFICIENT_BALANCE' || errorCode === 'INSUFFICIENT_SUBWALLET_BALANCE') {
            throw new Error('Insufficient balance in organizer wallet. Please top up first.')
        }
        throw new Error(`Refund failed: ${errorMsg}`)
    }

    // 3. Finalize atomically: reversal ledger row, void tickets, free seats, decrement
    //    tier + events.tickets_sold, status → refunded. If this fails the money has
    //    already moved, so we return a soft flag rather than throwing (reconcilable).
    const { data: fin, error: finErr } = await supabase.rpc('finalize_event_refund', { p_intent_id: intentId })
    if (finErr || !fin?.success) {
        console.error('[Refund] finalize_event_refund failed (money already refunded):', finErr?.message || fin?.error)
        revalidatePath(`/organizer/events/${eventId}`)
        return { success: true, finalized: false, refundId: result.data?.id }
    }

    revalidatePath(`/organizer/events/${eventId}`)
    return { success: true, finalized: true, refundId: result.data?.id }
}

/**
 * Every attendee matching `filters`, for CSV/PDF export.
 *
 * The client used to page through getEventAttendees itself, which worked but
 * made one round trip per 200 rows — sequentially, from the browser. At a few
 * hundred attendees that is slow; at the size we are onboarding for it is a
 * spinner that looks broken, and a half-finished loop silently produces a short
 * file with no error.
 *
 * Doing it in one action means the export either arrives whole or fails loudly.
 * The paging still happens, just server-side and close to the database: a single
 * huge .range() is not an option because PostgREST caps rows per request, so a
 * naive "just ask for 50,000" would truncate exactly like the bug we are fixing.
 */
const EXPORT_CHUNK = 1000
/** Refuses rather than silently truncating past this. */
const EXPORT_MAX_ROWS = 50000

export async function getAllEventAttendeesForExport(
    eventId: string,
    filters: AttendeeFilters = {}
): Promise<{ attendees: Attendee[]; total: number; truncated: boolean }> {
    const first = await getEventAttendees(eventId, { ...filters, page: 1, limit: EXPORT_CHUNK })
    const all = [...first.attendees]
    const total = first.total

    const pages = Math.min(
        Math.ceil(total / EXPORT_CHUNK),
        Math.ceil(EXPORT_MAX_ROWS / EXPORT_CHUNK)
    )

    for (let p = 2; p <= pages; p++) {
        const next = await getEventAttendees(eventId, { ...filters, page: p, limit: EXPORT_CHUNK })
        // A short or empty page means the result set ended; stop rather than spin.
        if (!next.attendees.length) break
        all.push(...next.attendees)
    }

    // Reported back so the UI can say so out loud instead of handing over a file
    // that quietly stops early — the exact failure this function exists to end.
    return { attendees: all, total, truncated: all.length < total }
}

/**
 * Fix a mistyped checkout email and re-send the ticket.
 *
 * Scoped to the ORDER, not the single ticket row the organizer clicked: the
 * wrong address was typed once at checkout and landed on the purchase intent
 * and every ticket under it. Correcting one row would leave the order still
 * wrong, and the next resend would go back to the bad address.
 *
 * Never changes users.email — for an account holder this overrides the delivery
 * address on the order only. Changing someone's login from the organizer
 * dashboard is a different, far more dangerous feature.
 */
export async function correctOrderEmail(
    ticketId: string,
    newEmail: string,
    eventId: string,
    reason?: string
): Promise<
    | { ok: true; tickets_moved: number; email_sent: boolean; new_email: string; old_email: string | null; message?: string }
    | { ok: false; error: string }
> {
    const supabase = await createClient()
    const { data, error } = await supabase.rpc('correct_order_email', {
        p_ticket_id: ticketId,
        p_new_email: newEmail,
        p_reason: reason || null,
    })

    if (error) {
        // The RPC raises bare tokens so both clients can map them to their own
        // copy rather than surfacing a Postgres message to an organizer.
        const MESSAGES: Record<string, string> = {
            INVALID_EMAIL: 'That doesn’t look like a valid email address.',
            TICKET_NOT_FOUND: 'That ticket no longer exists.',
            NOT_YOUR_EVENT: 'You don’t have permission to change this order.',
            SAME_EMAIL: 'That’s already the address on this order.',
        }
        const hit = Object.keys(MESSAGES).find((k) => error.message?.includes(k))
        console.error('correctOrderEmail failed:', error.message)
        return { ok: false, error: hit ? MESSAGES[hit] : 'Could not update the email. Please try again.' }
    }

    revalidatePath(`/organizer/events/${eventId}`)
    return data as Awaited<ReturnType<typeof correctOrderEmail>> & { ok: true }
}

/* ────────────────────────────────────────────────────────────────────────────
 * What we actually sent
 *
 * Resend keeps the rendered message and its delivery state. We hold the id in
 * email_sends (recorded by process-payment-queue) or, for anything that
 * bounced, in email_events — the webhook has always captured those even with no
 * send row. get_order_email_log unions the two, so orders that bounced before
 * any of this existed still have something to show.
 * ──────────────────────────────────────────────────────────────────────────── */

export interface OrderEmail {
    resend_id: string | null
    recipient: string
    status: string | null
    subject: string | null
    occurred_at: string
    /**
     * 'ledger' = recorded at send time. 'webhook' = reconstructed from a bounce.
     * 'feedback' = a "How was <event>?" email, from event_feedback. No resend_id,
     * so it has no View button (and rebuilding the body would expose the
     * buyer's private rating link to the organizer).
     */
    source: 'ledger' | 'webhook' | 'feedback'
}

export async function getOrderEmailLog(intentId: string): Promise<OrderEmail[]> {
    const supabase = await createClient()
    const { data, error } = await supabase.rpc('get_order_email_log', { p_intent_id: intentId })
    if (error) {
        console.error('Failed to load order email log:', error.message)
        return []
    }
    return (data ?? []) as OrderEmail[]
}

export interface SentEmail {
    id: string
    subject: string | null
    to: string[]
    from: string | null
    created_at: string | null
    last_event: string | null
    html: string | null
    text: string | null
}

/**
 * Fetch one sent email's body and current delivery state from Resend.
 *
 * Goes through an edge function because RESEND_API_KEY lives in edge secrets,
 * not in the Next runtime. The intent id travels with the request and the
 * function re-checks it: a Resend id is an account-wide handle, so a
 * client-supplied one must never be trusted on its own.
 */
export async function getSentEmail(
    intentId: string,
    resendId: string
): Promise<{ ok: true; email: SentEmail } | { ok: false; error: string; retained?: false }> {
    const supabase = await createClient()
    const { data, error } = await supabase.functions.invoke('get-sent-email', {
        body: { intent_id: intentId, resend_id: resendId },
    })

    if (error) {
        console.error('getSentEmail failed:', error.message)
        return { ok: false, error: 'Could not load this email.' }
    }
    if (data?.error === 'NOT_RETAINED') {
        return {
            ok: false,
            retained: false,
            error: 'This email is old enough that Resend no longer keeps a copy.',
        }
    }
    if (data?.error) return { ok: false, error: data.error as string }

    return { ok: true, email: data as SentEmail }
}

/**
 * Send the ticket email again, to the same address.
 *
 * correct_order_email already re-sends, but only as a side effect of CHANGING
 * the address — it refuses when the address is unchanged. That left the common
 * case unanswerable: a good address whose delivery failed once has nothing to
 * correct, it just needs sending again.
 */
export async function resendOrderEmail(
    ticketId: string,
    eventId: string
): Promise<{ ok: true; email: string } | { ok: false; error: string }> {
    const supabase = await createClient()
    const { data, error } = await supabase.rpc('resend_order_email', { p_ticket_id: ticketId })

    if (error) {
        const MESSAGES: Record<string, string> = {
            TICKET_NOT_FOUND: 'That ticket no longer exists.',
            NOT_YOUR_EVENT: 'You don’t have permission to resend for this order.',
            ADDRESS_SUPPRESSED:
                'That address is blocked after a previous bounce — resending would fail again. Fix the address instead.',
        }
        const hit = Object.keys(MESSAGES).find((k) => error.message?.includes(k))
        console.error('resendOrderEmail failed:', error.message)
        return { ok: false, error: hit ? MESSAGES[hit] : 'Could not resend. Please try again.' }
    }

    const res = data as { ok: boolean; email?: string; error?: string }
    if (!res?.ok) return { ok: false, error: res?.error || 'Could not resend.' }

    revalidatePath(`/organizer/events/${eventId}`)
    return { ok: true, email: res.email! }
}

/** One paid ticket whose email hard-bounced — the buyer never received it. */
export interface DeliveryFailure {
    ticket_id: string
    intent_id: string
    recipient: string
    buyer_name: string | null
    bounced_at: string
    bounce_count: number
    ticket_status: string
}

/**
 * Buyers on this event who paid and whose ticket email bounced.
 *
 * Read-side only — it joins live bounce events to the address each order is
 * currently set to deliver to, so fixing the address with correctOrderEmail()
 * makes the entry disappear on its own. Same authority as the door.
 */
export async function getDeliveryFailures(eventId: string): Promise<DeliveryFailure[]> {
    const supabase = await createClient()
    const { data, error } = await supabase.rpc('get_event_delivery_failures', { p_event_id: eventId })
    if (error) {
        console.error('Failed to load delivery failures:', error)
        return []
    }
    return (data ?? []) as DeliveryFailure[]
}

/* ────────────────────────────────────────────────────────────────────────────
 * Removing test orders
 *
 * Partners test their own event before going live, which leaves a real order
 * sitting in their counts. Refunding it is not the answer and never was: a
 * ₱0 order fails every refund path we have (request-refund rejects a zero
 * amount, record_manual_refund only accepts QRPH), so the only way to clear one
 * used to be for us to delete rows by hand in SQL.
 *
 * This removes it properly, but ONLY for orders that cannot represent money:
 * zero total, no ledger row, nothing refunded, nobody checked in. Anything that
 * fails one of those is skipped by name rather than silently, so a partner can
 * never quietly delete a paid ticket — that is what refunds are for.
 * ──────────────────────────────────────────────────────────────────────────── */

export interface SkippedOrder { id: string; label: string; reason: string }

export interface DeleteOrdersResult {
    success?: boolean
    deleted?: number
    skipped?: SkippedOrder[]
    error?: string
}

export async function deleteFreeOrders(
    intentIds: string[],
    eventId: string,
): Promise<DeleteOrdersResult> {
    if (!intentIds?.length) return { error: 'Nothing selected.' }

    const supabase = await createClient()
    const admin = createAdminClient()

    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return { error: 'Unauthorized' }

    // Acting partner = owner OR platform-support seat, matching the rest of the
    // dashboard. Comparing partners.user_id directly would lock out ghost mode.
    const { getActingPartnerId } = await import('@/lib/auth/cached')
    const actingPartnerId = await getActingPartnerId(user.id)
    if (!actingPartnerId) return { error: 'No partner account' }

    const { data: event } = await admin
        .from('events')
        .select('id, organizer_id')
        .eq('id', eventId)
        .maybeSingle()
    if (!event || event.organizer_id !== actingPartnerId) return { error: 'Not authorized for this event' }

    const { data: intents } = await admin
        .from('purchase_intents')
        .select('id, event_id, total_amount, refunded_amount, payment_method, guest_name, guest_email, metadata')
        .in('id', intentIds)

    const skipped: SkippedOrder[] = []
    const deletable: string[] = []

    for (const id of intentIds) {
        const pi = intents?.find(x => x.id === id)
        const label = pi?.guest_name || pi?.guest_email || id.slice(0, 8)

        if (!pi) { skipped.push({ id, label, reason: 'order not found' }); continue }
        if (pi.event_id !== eventId) { skipped.push({ id, label, reason: 'belongs to another event' }); continue }
        if (Number(pi.total_amount) !== 0) { skipped.push({ id, label, reason: 'a paid order — refund it instead' }); continue }
        if (Number(pi.refunded_amount) !== 0) { skipped.push({ id, label, reason: 'has a refund on record' }); continue }

        // A ledger row means money was accounted for, whatever the total says.
        const { count: txnCount } = await admin
            .from('transactions')
            .select('id', { count: 'exact', head: true })
            .eq('purchase_intent_id', id)
        if ((txnCount ?? 0) > 0) { skipped.push({ id, label, reason: 'has a ledger entry' }); continue }

        // Someone actually attended on this ticket — that is a record, not a test.
        const { count: scannedCount } = await admin
            .from('tickets')
            .select('id', { count: 'exact', head: true })
            .eq('purchase_intent_id', id)
            .not('checked_in_at', 'is', null)
        if ((scannedCount ?? 0) > 0) { skipped.push({ id, label, reason: 'someone was checked in on it' }); continue }

        deletable.push(id)
    }

    let deleted = 0
    for (const id of deletable) {
        // Registrations are NOT cascaded from the intent (tickets.registration_id is
        // ON DELETE SET NULL), so collect them before the tickets disappear or the
        // registration row is orphaned and keeps showing in the Responses tab.
        const { data: tks } = await admin
            .from('tickets')
            .select('registration_id')
            .eq('purchase_intent_id', id)

        const pi = intents?.find(x => x.id === id)
        const regIds = Array.from(new Set([
            ...(tks || []).map(t => t.registration_id).filter(Boolean) as string[],
            ...((pi?.metadata as any)?.registration_id ? [(pi!.metadata as any).registration_id as string] : []),
        ]))

        // Cascades tickets + transactions. Counter triggers on `tickets` recount
        // events.tickets_sold and ticket_tiers.quantity_sold on the DELETE, so the
        // numbers correct themselves — do not adjust them here.
        const { error: delErr } = await admin.from('purchase_intents').delete().eq('id', id)
        if (delErr) {
            skipped.push({ id, label: id.slice(0, 8), reason: delErr.message })
            continue
        }

        if (regIds.length) {
            // Cascades registration_answers.
            await admin.from('event_registrations').delete().in('id', regIds)
        }
        deleted++
    }

    revalidatePath(`/organizer/events/${eventId}`)
    return { success: true, deleted, skipped }
}
