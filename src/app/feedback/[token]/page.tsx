import { notFound } from 'next/navigation'
import { unstable_noStore as noStore } from 'next/cache'
import type { Metadata } from 'next'
import { getFeedbackForm } from '@/lib/events/feedback-actions'
import { FeedbackFormClient } from '@/components/feedback/feedback-form-client'

/**
 * /feedback/<token> — rate an event you went to.
 *
 * Reached from the automatic "How was <event>?" email. Each star in the email
 * links here with ?r=N, which only PRE-SELECTS that star. Nothing is saved
 * until the person presses Send: link scanners (Outlook Safe Links and others)
 * open every link in an email, and saving on page load would let a scanner
 * cast five votes for every recipient.
 *
 * ?optout=1 shows the "stop feedback emails" confirmation, again with a button
 * rather than acting on the visit, for the same reason.
 */

export const dynamic = 'force-dynamic'

export const metadata: Metadata = {
    title: 'How was it?',
    robots: { index: false, follow: false, nocache: true },
}

export default async function FeedbackPage({
    params,
    searchParams,
}: {
    params: Promise<{ token: string }>
    searchParams: Promise<{ r?: string; optout?: string }>
}) {
    const { token } = await params
    const sp = await searchParams
    noStore()

    const form = await getFeedbackForm(token)
    if (!form) notFound()

    const fromLink = Number(sp.r)
    const initialRating = form.rating ?? (Number.isInteger(fromLink) && fromLink >= 1 && fromLink <= 5 ? fromLink : null)

    const when = form.starts_at
        ? new Date(form.starts_at).toLocaleDateString('en-PH', {
            weekday: 'short', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Manila',
        })
        : null

    return (
        <main className="min-h-screen bg-muted/30 px-4 py-10">
            <div className="mx-auto max-w-lg overflow-hidden rounded-2xl border bg-background shadow-sm">
                {form.cover_image_url && (
                    // eslint-disable-next-line @next/next/no-img-element -- organizer images can be on any host
                    <img src={form.cover_image_url} alt="" className="h-40 w-full object-cover" />
                )}
                <div className="space-y-1 p-6 pb-0">
                    {form.organizer_name && (
                        <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                            {form.organizer_name}
                        </p>
                    )}
                    <h1 className="text-xl font-bold leading-tight text-balance">{form.event_title}</h1>
                    {(when || form.venue_name) && (
                        <p className="text-sm text-muted-foreground">
                            {[when, form.venue_name].filter(Boolean).join(' · ')}
                        </p>
                    )}
                </div>
                <FeedbackFormClient
                    token={token}
                    firstName={form.name?.trim().split(/\s+/)[0] ?? null}
                    organizerName={form.organizer_name ?? 'The organizer'}
                    initialRating={initialRating}
                    initialComment={form.comment ?? ''}
                    alreadyResponded={!!form.responded_at}
                    closed={form.closed}
                    optOutMode={sp.optout === '1'}
                    optedOut={form.opted_out}
                />
            </div>
            <p className="mt-6 text-center text-xs text-muted-foreground">
                Powered by <a href="https://hanghut.com" className="underline">HangHut</a>
            </p>
        </main>
    )
}
