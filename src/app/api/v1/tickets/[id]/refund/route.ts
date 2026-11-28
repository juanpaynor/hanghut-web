import { authenticateApiKey, isAuthError } from '@/lib/api/api-middleware'
import { apiSuccess, apiError, handleCors } from '@/lib/api/api-helpers'
import { createAdminClient } from '@/lib/supabase/admin'
import { dispatchWebhook } from '@/lib/api/webhook-dispatcher'

export const dynamic = 'force-dynamic'

/**
 * POST /api/v1/tickets/:id/refund
 * Refund a ticket
 */
export async function POST(
    request: Request,
    { params }: { params: Promise<{ id: string }> }
) {
    const auth = await authenticateApiKey(request)
    if (isAuthError(auth)) return auth

    const { id } = await params
    const supabase = createAdminClient()

    // Fetch ticket with event ownership
    const { data: ticket, error } = await supabase
        .from('tickets')
        .select(`
            id,
            status,
            event_id,
            tier_id,
            purchase_intent_id,
            events (
                id,
                organizer_id,
                title
            ),
            ticket_tiers (
                name,
                price,
                quantity_sold
            )
        `)
        .eq('id', id)
        .single()

    if (error || !ticket) {
        return apiError('Ticket not found', 404)
    }

    const event = ticket.events as any
    if (!event || event.organizer_id !== auth.partnerId) {
        return apiError('Ticket not found', 404)
    }

    // Can only refund sold/used tickets
    if (ticket.status === 'refunded') {
        return apiError('Ticket already refunded', 409)
    }
    if (ticket.status === 'cancelled') {
        return apiError('Cannot refund a cancelled ticket', 409)
    }
    if (ticket.status === 'available') {
        return apiError('Ticket has not been purchased', 409)
    }

    // Update ticket status
    const { error: updateError } = await supabase
        .from('tickets')
        .update({ status: 'refunded' })
        .eq('id', id)

    if (updateError) {
        return apiError('Failed to refund ticket', 500)
    }

    // The tier's sold count is NOT touched here on purpose.
    //
    // `trigger_update_tier_quantity_sold` fires AFTER the UPDATE above and does a
    // full recount of the tier ("sold" = any status except available / cancelled
    // / refunded), under `SELECT ... FOR UPDATE` on the tier row. It is the owner
    // of that column.
    //
    // This route used to also write it by hand:
    //
    //     quantity_sold: Math.max(0, (tier.quantity_sold || 1) - 1)
    //
    // which is not a double-decrement — the hand math happens to land on the same
    // number as the recount — but it is a STALE write. `tier.quantity_sold` was
    // read in the SELECT at the top of this handler; the write lands after the
    // trigger has already recounted. Any sale that commits in between is counted
    // by the trigger and then erased by this line, so the tier under-reports and
    // the oversell gate (`quantity_sold + quantity > quantity_total`) lets the
    // extra through. Same class of mistake as create-purchase-intent v108
    // hand-writing the trigger-owned `events.tickets_sold`.
    //
    // `tier` is still read for the webhook payload and the response body.
    const tier = ticket.ticket_tiers as any

    // Fire webhook (async, don't block response)
    dispatchWebhook(auth.partnerId, 'ticket.refunded', {
        ticket_id: ticket.id,
        event_id: event.id,
        tier: tier ? { name: tier.name, price: tier.price } : null,
    }).catch(() => {})

    return apiSuccess({
        id: ticket.id,
        status: 'refunded',
        event: {
            id: event.id,
            title: event.title,
        },
        tier: tier ? { name: tier.name, price: tier.price } : null,
        message: 'Ticket refunded successfully. Note: payment refund must be processed separately through your payment provider.',
    })
}

export async function OPTIONS() {
    return handleCors()
}
