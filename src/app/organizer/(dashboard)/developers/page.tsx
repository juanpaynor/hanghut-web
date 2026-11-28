import { getAuthUser, getPartnerId, getUserRole } from '@/lib/auth/cached'
import { redirect } from 'next/navigation'
import { getApiKeys } from '@/lib/organizer/api-key-actions'
import { getWebhooks, getWebhookDeliveries } from '@/lib/organizer/webhook-actions'
import { ApiKeysClient } from '@/components/organizer/api-keys-client'
import { WebhooksClient } from '@/components/organizer/webhooks-client'

export const dynamic = 'force-dynamic'

export default async function DevelopersPage() {
    const { user } = await getAuthUser()
    if (!user) redirect('/organizer/login')

    // Only owners can manage API keys.
    //
    // This guard stays, but it is no longer the ONLY thing standing between a
    // visitor and these records: every action behind it re-derives the partner
    // from the session itself. A page check protects a page, not the server
    // actions under it, which are endpoints any browser can POST to directly.
    const userRole = await getUserRole(user.id)
    if (!userRole || userRole.role !== 'owner') redirect('/organizer')

    const partnerId = await getPartnerId(user.id)
    if (!partnerId) redirect('/organizer')

    // In parallel: three independent reads, no reason to wait on each in turn.
    const [{ keys }, { endpoints }, { deliveries }] = await Promise.all([
        getApiKeys(partnerId),
        getWebhooks(partnerId),
        getWebhookDeliveries(partnerId, 20),
    ])

    return (
        <div className="space-y-6">
            <ApiKeysClient partnerId={partnerId} initialKeys={keys} />
            {/* Below the keys on purpose: you need a key before a webhook is
                useful, and the delivery log is what people come back for. */}
            <WebhooksClient
                partnerId={partnerId}
                initialEndpoints={endpoints}
                initialDeliveries={deliveries}
            />
        </div>
    )
}
