import { createClient } from '@/lib/supabase/server'

/**
 * CSV of one batch's asleep paper tickets (serial + code), for a print shop.
 * Same gate and same audit as the print page: dist_export_batch decides who
 * may see codes and logs every download. Never logs the codes itself.
 */
export async function GET(_req: Request, { params }: { params: Promise<{ batchId: string }> }) {
    const { batchId } = await params
    const noStore = { 'Cache-Control': 'no-store, private', 'X-Robots-Tag': 'noindex' }

    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return new Response('Sign in first.', { status: 401, headers: noStore })

    const { data, error } = await supabase.rpc('dist_export_batch', { p_batch_id: batchId, p_format: 'csv' })
    const res = data as any
    if (error || !res?.ok) {
        const status = res?.code === 'FORBIDDEN' ? 403 : 404
        return new Response(status === 403 ? 'Not allowed.' : 'Not found.', { status, headers: noStore })
    }

    const cell = (v: unknown) => {
        const s = v == null ? '' : String(v)
        const safe = /^[=+\-@]/.test(s) ? `'${s}` : s
        return `"${safe.replace(/"/g, '""')}"`
    }
    const price = (Number(res.face_value_minor) / 100).toFixed(2)
    const lines = [
        ['serial', 'qr_code', 'event', 'tier', 'price_php'].join(','),
        ...(res.tickets as { serial: string; code: string }[]).map((t) =>
            [t.serial, t.code, res.event_title, res.tier_name, price].map(cell).join(',')),
    ]

    return new Response(lines.join('\r\n') + '\r\n', {
        status: 200,
        headers: {
            ...noStore,
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': `attachment; filename="paper-tickets-P${res.batch_no}.csv"`,
        },
    })
}
