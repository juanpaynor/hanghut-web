'use client'

import { useState, useTransition } from 'react'
import { Star, CheckCircle2, Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { submitFeedback, optOutOfFeedback } from '@/lib/events/feedback-actions'
import { cn } from '@/lib/utils'

const LABELS = ['', 'Not great', 'It was okay', 'Good', 'Really good', 'Loved it']

interface Props {
    token: string
    firstName: string | null
    organizerName: string
    initialRating: number | null
    initialComment: string
    alreadyResponded: boolean
    closed: boolean
    optOutMode: boolean
    optedOut: boolean
}

export function FeedbackFormClient({
    token, firstName, organizerName, initialRating, initialComment,
    alreadyResponded, closed, optOutMode, optedOut,
}: Props) {
    const [rating, setRating] = useState<number | null>(initialRating)
    const [hover, setHover] = useState<number | null>(null)
    const [comment, setComment] = useState(initialComment)
    const [done, setDone] = useState(false)
    const [stopped, setStopped] = useState(optedOut)
    const [error, setError] = useState<string | null>(null)
    const [pending, startTransition] = useTransition()

    if (optOutMode) {
        return (
            <div className="space-y-4 p-6">
                {stopped ? (
                    <p className="flex items-center gap-2 text-sm">
                        <CheckCircle2 className="h-5 w-5 text-green-600" />
                        Done. {organizerName} won&apos;t send you feedback emails any more.
                    </p>
                ) : (
                    <>
                        <p className="text-sm">
                            Stop getting &ldquo;How was it?&rdquo; emails from <strong>{organizerName}</strong>?
                            Your tickets and other emails are not affected.
                        </p>
                        {error && <p className="text-sm text-red-600">{error}</p>}
                        <Button
                            disabled={pending}
                            onClick={() => startTransition(async () => {
                                setError(null)
                                const res = await optOutOfFeedback(token)
                                if ('error' in res) setError(res.error)
                                else setStopped(true)
                            })}
                        >
                            {pending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                            Stop feedback emails
                        </Button>
                    </>
                )}
            </div>
        )
    }

    if (closed) {
        return <p className="p-6 text-sm text-muted-foreground">Feedback for this event has closed. Thanks anyway!</p>
    }

    if (done) {
        return (
            <div className="space-y-2 p-6 text-center">
                <CheckCircle2 className="mx-auto h-10 w-10 text-green-600" />
                <p className="text-lg font-semibold">Thank you{firstName ? `, ${firstName}` : ''}!</p>
                <p className="text-sm text-muted-foreground">
                    Your feedback went to {organizerName}. You can open this link again to change it.
                </p>
            </div>
        )
    }

    const shown = hover ?? rating

    return (
        <form
            className="space-y-5 p-6"
            onSubmit={(e) => {
                e.preventDefault()
                if (!rating) { setError('Tap a star first.'); return }
                startTransition(async () => {
                    setError(null)
                    const res = await submitFeedback(token, rating, comment)
                    if ('error' in res) setError(res.error)
                    else setDone(true)
                })
            }}
        >
            <div className="space-y-2 text-center">
                <p className="font-medium">
                    {alreadyResponded ? 'Your rating' : `How was it${firstName ? `, ${firstName}` : ''}?`}
                </p>
                <div className="flex justify-center gap-1" role="radiogroup" aria-label="Rating" onMouseLeave={() => setHover(null)}>
                    {[1, 2, 3, 4, 5].map((n) => (
                        <button
                            key={n}
                            type="button"
                            role="radio"
                            aria-checked={rating === n}
                            aria-label={`${n} star${n > 1 ? 's' : ''}`}
                            className="rounded-md p-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            onMouseEnter={() => setHover(n)}
                            onClick={() => { setRating(n); setError(null) }}
                        >
                            <Star
                                className={cn(
                                    'h-10 w-10 transition-colors',
                                    shown && n <= shown ? 'fill-amber-400 text-amber-400' : 'text-muted-foreground/40',
                                )}
                            />
                        </button>
                    ))}
                </div>
                <p className="h-5 text-sm text-muted-foreground">{shown ? LABELS[shown] : ''}</p>
            </div>

            <div className="space-y-1.5">
                <label htmlFor="fb-comment" className="text-sm font-medium">
                    Anything you want {organizerName} to know? <span className="font-normal text-muted-foreground">(optional)</span>
                </label>
                <Textarea
                    id="fb-comment"
                    value={comment}
                    onChange={(e) => setComment(e.target.value)}
                    maxLength={2000}
                    rows={4}
                    placeholder="What did you love? What could be better?"
                />
            </div>

            {error && <p className="text-sm text-red-600">{error}</p>}

            <Button type="submit" className="w-full" size="lg" disabled={pending || !rating}>
                {pending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                {alreadyResponded ? 'Update my feedback' : 'Send feedback'}
            </Button>
            <p className="text-center text-xs text-muted-foreground">
                Only {organizerName} sees this. It is not posted publicly.
            </p>
        </form>
    )
}
