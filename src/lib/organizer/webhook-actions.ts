'use server'

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getUserRole } from '@/lib/auth/cached'
import { revalidatePath } from 'next/cache'
import { randomBytes } from 'crypto'

export interface WebhookEndpoint {
    id: string
    url: string
    events: string[]
    is_active: boolean
    created_at: string
}

export interface WebhookDelivery {
    id: string
    event_type: string
    status: 'pending' | 'delivered' | 'failed'
    attempts: number
    response_status: number | null
    response_body: string | null
    created_at: string
    delivered_at: string | null
    next_attempt_at: string
    endpoint_url: string
}

/**
 * The four that actually dispatch. Mirrors POST /api/v1/webhooks.
 *
 * NOT EXPORTED, and this is a hard Next.js rule rather than a preference: a
 * 'use server' module may export ONLY async functions, because every export
 * becomes a callable endpoint. Exporting this array crashed the whole
 * Developers route with "A 'use server' file can only export async functions,
 * found object" — the page would not even load. `tsc` does not catch it; it is
 * a framework constraint, not a type error.
 *
 * The UI keeps its own labelled copy in webhooks-client.tsx. If this list ever
 * changes, change both.
 */
const DELIVERABLE_EVENTS = [
    'ticket.purchased',
    'ticket.refunded',
    'ticket.checked_in',
    'event.updated',
] as const

/**
 * May this caller manage webhooks, and for WHICH partner?
 *
 * Identical in shape to the one in api-key-actions.ts, and for the same reason:
 * every export of a 'use server' module is an endpoint any browser can POST to,
 * so an id passed as an argument is an id the caller chose. That file trusted
 * one and `createApiKey('<any partner id>')` handed back a live credential
 * (fixed 2026-11-28). A webhook endpoint carries a SIGNING SECRET, so the same
 * mistake here would be the same severity.
 *
 * NOT EXPORTED — an authorization helper must never become an endpoint itself.
 *
 * Admin client on the data path on purpose: `webhook_endpoints` and
 * `webhook_deliveries` both have RLS enabled with ZERO policies (verified on
 * prod), so the caller's own client cannot read or write a single row. The
 * decision is made here, explicitly, instead of by a predicate that does not
 * exist.
 *
 * Gate is `role === 'owner'`, matching API keys and the Developers page.
 * getUserRole returns 'owner' for a platform-support (ghost) seat too, so staff
 * can still help a partner configure theirs.
 */
async function authorize(
    partnerId: string,
): Promise<{ partnerId: string } | { error: string }> {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return { error: 'Not authenticated' }

    const role = await getUserRole(user.id)
    if (!role || role.role !== 'owner') {
        return { error: 'Only the account owner can manage webhooks.' }
    }
    if (partnerId && partnerId !== role.partnerId) {
        return { error: 'Only the account owner can manage webhooks.' }
    }
    return { partnerId: role.partnerId }
}

/** Endpoints for this partner. The secret is NEVER selected — shown once, at creation. */
export async function getWebhooks(partnerId: string) {
    const auth = await authorize(partnerId)
    if ('error' in auth) return { endpoints: [], error: auth.error }

    const supabase = createAdminClient()
    const { data, error } = await supabase
        .from('webhook_endpoints')
        .select('id, url, events, is_active, created_at')
        .eq('partner_id', auth.partnerId)
        .order('created_at', { ascending: false })

    if (error) return { endpoints: [], error: error.message }
    return { endpoints: (data ?? []) as WebhookEndpoint[], error: null }
}

/**
 * The last N delivery attempts across this partner's endpoints.
 *
 * This is the whole reason the screen is worth building. Every attempt has been
 * logged since the retry queue shipped — status, response code, body, attempt
 * count — and until now the only way to read any of it was for us to run SQL
 * when a partner said "we're not getting events".
 */
export async function getWebhookDeliveries(partnerId: string, limit = 20) {
    const auth = await authorize(partnerId)
    if ('error' in auth) return { deliveries: [], error: auth.error }

    const supabase = createAdminClient()
    const { data, error } = await supabase
        .from('webhook_deliveries')
        .select('id, event_type, status, attempts, response_status, response_body, created_at, delivered_at, next_attempt_at, webhook_endpoints!inner(url, partner_id)')
        .eq('webhook_endpoints.partner_id', auth.partnerId)
        .order('created_at', { ascending: false })
        .limit(Math.min(limit, 100))

    if (error) return { deliveries: [], error: error.message }

    const deliveries = (data ?? []).map((d: any) => ({
        id: d.id,
        event_type: d.event_type,
        status: d.status,
        attempts: d.attempts,
        response_status: d.response_status,
        // Truncated hard: a partner's error page can be a full HTML document,
        // and this renders inside a list row.
        response_body: d.response_body ? String(d.response_body).slice(0, 300) : null,
        created_at: d.created_at,
        delivered_at: d.delivered_at,
        next_attempt_at: d.next_attempt_at,
        endpoint_url: d.webhook_endpoints?.url ?? '',
    })) as WebhookDelivery[]

    return { deliveries, error: null }
}

/** Create an endpoint. Returns the signing secret ONCE — it is never readable again. */
export async function createWebhook(partnerId: string, url: string, events: string[]) {
    const auth = await authorize(partnerId)
    if ('error' in auth) return { endpoint: null, secret: null, error: auth.error }

    const trimmed = (url ?? '').trim()

    // HTTPS only, and validated here rather than trusting the input element:
    // the action is reachable without the form. A plaintext endpoint would put
    // buyer names and emails on the wire unencrypted.
    let parsed: URL
    try {
        parsed = new URL(trimmed)
    } catch {
        return { endpoint: null, secret: null, error: 'That is not a valid URL.' }
    }
    if (parsed.protocol !== 'https:') {
        return { endpoint: null, secret: null, error: 'The URL must start with https://' }
    }

    const chosen = (events ?? []).filter(e => (DELIVERABLE_EVENTS as readonly string[]).includes(e))
    if (chosen.length === 0) {
        return { endpoint: null, secret: null, error: 'Choose at least one event to receive.' }
    }

    const supabase = createAdminClient()

    // Same ceiling as API keys. An unbounded list is an unbounded fan-out on
    // every single sale.
    const { count } = await supabase
        .from('webhook_endpoints')
        .select('*', { count: 'exact', head: true })
        .eq('partner_id', auth.partnerId)
        .eq('is_active', true)
    if ((count ?? 0) >= 5) {
        return { endpoint: null, secret: null, error: 'Maximum of 5 active endpoints.' }
    }

    const secret = `whsec_${randomBytes(24).toString('hex')}`

    const { data, error } = await supabase
        .from('webhook_endpoints')
        .insert({ partner_id: auth.partnerId, url: trimmed, events: chosen, secret })
        .select('id, url, events, is_active, created_at')
        .single()

    if (error) return { endpoint: null, secret: null, error: error.message }

    revalidatePath('/organizer/developers')
    return { endpoint: data as WebhookEndpoint, secret, error: null }
}

/** Pause or resume an endpoint. A paused one is skipped by the delivery queue. */
export async function setWebhookActive(partnerId: string, id: string, isActive: boolean) {
    const auth = await authorize(partnerId)
    if ('error' in auth) return { success: false, error: auth.error }

    const supabase = createAdminClient()
    const { data, error } = await supabase
        .from('webhook_endpoints')
        .update({ is_active: isActive, updated_at: new Date().toISOString() })
        .eq('id', id)
        .eq('partner_id', auth.partnerId)
        .select('id')

    if (error) return { success: false, error: error.message }
    if (!data || data.length === 0) return { success: false, error: 'That endpoint no longer exists.' }

    revalidatePath('/organizer/developers')
    return { success: true, error: null }
}

/**
 * Delete an endpoint.
 *
 * Its delivery history goes with it: the FK is
 * `webhook_deliveries_webhook_endpoint_id_fkey ... ON DELETE CASCADE`, so the
 * rows are removed by the database and must NOT be deleted here first — doing
 * that by hand would be a second round trip that can half-succeed. Pausing
 * keeps the history instead, and the UI says so before anyone presses this.
 */
export async function deleteWebhook(partnerId: string, id: string) {
    const auth = await authorize(partnerId)
    if ('error' in auth) return { success: false, error: auth.error }

    const supabase = createAdminClient()

    const { data, error } = await supabase
        .from('webhook_endpoints')
        .delete()
        .eq('id', id)
        .eq('partner_id', auth.partnerId)
        .select('id')

    if (error) return { success: false, error: error.message }
    if (!data || data.length === 0) return { success: false, error: 'That endpoint no longer exists.' }

    revalidatePath('/organizer/developers')
    return { success: true, error: null }
}

/**
 * Queue a test delivery so a partner can prove their endpoint works before a
 * real sale depends on it. It goes through the SAME queue as a real event, so
 * what they see here is exactly what they will get — signature included.
 */
export async function sendTestWebhook(partnerId: string, id: string) {
    const auth = await authorize(partnerId)
    if ('error' in auth) return { success: false, error: auth.error }

    const supabase = createAdminClient()

    const { data: endpoint } = await supabase
        .from('webhook_endpoints')
        .select('id, events')
        .eq('id', id)
        .eq('partner_id', auth.partnerId)
        .maybeSingle()
    if (!endpoint) return { success: false, error: 'That endpoint no longer exists.' }

    const { error } = await supabase.from('webhook_deliveries').insert({
        webhook_endpoint_id: endpoint.id,
        // Always ticket.purchased: it is the event every integration cares about,
        // and sending a type they did not subscribe to would be a lie about what
        // their filter does.
        event_type: 'ticket.purchased',
        payload: {
            test: true,
            note: 'Test delivery from HangHut. No ticket was sold.',
            ticket_count: 1,
            total_amount: 1000,
            customer: { name: 'Test Buyer', email: 'test@hanghut.com' },
        },
        status: 'pending',
    })

    if (error) return { success: false, error: error.message }

    revalidatePath('/organizer/developers')
    return { success: true, error: null }
}
