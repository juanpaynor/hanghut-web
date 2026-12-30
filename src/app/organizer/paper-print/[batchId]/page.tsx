import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { formatInManila } from '@/lib/datetime'
import { PaperTicketSheet } from '@/components/distribution/paper-ticket-sheet'

export const dynamic = 'force-dynamic'
export const metadata = { title: 'Print paper tickets', robots: { index: false, follow: false } }

/**
 * Printable sheet for one batch. Opening this page IS an export: the database
 * logs who opened it and how many codes it handed out (dist_export_batch is
 * the only function that returns codes). Only asleep tickets are printed.
 * Linked with a plain <a>, never <Link>, so a prefetch can't log a fake print.
 */
export default async function PaperPrintPage({ params }: { params: Promise<{ batchId: string }> }) {
    const { batchId } = await params
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) redirect(`/organizer/login?next=/organizer/paper-print/${batchId}`)

    const { data, error } = await supabase.rpc('dist_export_batch', { p_batch_id: batchId, p_format: 'pdf' })
    const res = data as any
    if (error || !res?.ok) {
        return (
            <div className="mx-auto mt-16 max-w-md rounded-2xl border border-border bg-card p-6 text-center">
                <h1 className="text-lg font-bold">Can&rsquo;t print this batch</h1>
                <p className="mt-2 text-sm text-muted-foreground">
                    {res?.code === 'FORBIDDEN'
                        ? 'Only the owner or a manager can print paper tickets.'
                        : 'This batch was not found, or paper tickets are off for this event.'}
                </p>
            </div>
        )
    }

    const when = formatInManila(res.start_datetime, {
        weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit',
    })
    const price = `₱${(Number(res.face_value_minor) / 100).toLocaleString('en-PH', { maximumFractionDigits: 2 })}`

    return (
        <PaperTicketSheet
            data={{
                eventTitle: res.event_title,
                when,
                organizer: res.organizer ?? '',
                batchNo: res.batch_no,
                tierName: res.tier_name,
                price,
                excluded: res.excluded ?? 0,
                tickets: res.tickets ?? [],
            }}
        />
    )
}
