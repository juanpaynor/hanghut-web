import { redirect, notFound } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { PaperSellMode } from '@/components/distribution/paper-sell-mode'

export const dynamic = 'force-dynamic'
export const metadata = { title: 'Sell paper tickets', robots: { index: false, follow: false } }

/**
 * Sell mode: scan an asleep paper ticket, take the money, wake it up.
 * The database decides who may sell (owner / manager / cashier; a gate-only
 * scanner may not). dist_summary answers both "may I" and "is it on".
 */
export default async function PaperSellPage({ params }: { params: Promise<{ id: string }> }) {
    const { id } = await params
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) redirect(`/login?next=/box-office/${id}/paper`)

    const { data: event } = await supabase.from('events').select('id, title').eq('id', id).maybeSingle()
    if (!event) notFound()

    const { data } = await supabase.rpc('dist_summary', { p_event_id: id })
    const res = data as any
    if (!res?.ok) {
        const msg = res?.code === 'DISTRIBUTION_DISABLED'
            ? 'Paper tickets are not turned on for this event.'
            : 'Your role cannot sell paper tickets for this event. Ask the owner to make you a cashier or manager.'
        return (
            <div className="min-h-screen bg-background px-4 py-8">
                <div className="mx-auto w-full max-w-md rounded-2xl border border-border bg-card p-6 text-center">
                    <h1 className="text-lg font-bold">Can&rsquo;t sell here</h1>
                    <p className="mt-2 text-sm text-muted-foreground">{msg}</p>
                </div>
            </div>
        )
    }

    return (
        <PaperSellMode
            eventId={id}
            eventTitle={event.title}
            initialStatus={res.status}
            initialCounts={{ unsold: res.paper.inactive, sold: res.paper.sold }}
        />
    )
}
