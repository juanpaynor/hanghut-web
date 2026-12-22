'use client'

import { useCallback, useEffect, useState, useTransition } from 'react'
import { Star, Download, Loader2, MessageSquare, Mail } from 'lucide-react'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Switch } from '@/components/ui/switch'
import { Button } from '@/components/ui/button'
import { useToast } from '@/hooks/use-toast'
import {
    getEventFeedback, getAllEventFeedback, setFeedbackEnabled,
    type FeedbackSummary, type FeedbackResponse,
} from '@/lib/organizer/feedback-actions'
import { formatInManila } from '@/lib/datetime'

function Stars({ value, size = 'h-4 w-4' }: { value: number; size?: string }) {
    return (
        <span className="inline-flex" aria-label={`${value} out of 5`}>
            {[1, 2, 3, 4, 5].map((n) => (
                <Star key={n} className={`${size} ${n <= Math.round(value) ? 'fill-amber-400 text-amber-400' : 'text-muted-foreground/30'}`} />
            ))}
        </span>
    )
}

function csvCell(v: unknown) {
    const s = v == null ? '' : String(v)
    // Neutralise spreadsheet formulas typed into a comment.
    const safe = /^[=+\-@]/.test(s) ? `'${s}` : s
    return `"${safe.replace(/"/g, '""')}"`
}

export function EventFeedbackTab({ eventId, eventTitle }: { eventId: string; eventTitle: string }) {
    const { toast } = useToast()
    const [loading, setLoading] = useState(true)
    const [error, setError] = useState<string | null>(null)
    const [enabled, setEnabled] = useState(true)
    const [summary, setSummary] = useState<FeedbackSummary | null>(null)
    const [rows, setRows] = useState<FeedbackResponse[]>([])
    const [total, setTotal] = useState(0)
    const [pageSize, setPageSize] = useState(25)
    const [page, setPage] = useState(0)
    const [onlyComments, setOnlyComments] = useState(false)
    const [saving, startSaving] = useTransition()
    const [exporting, setExporting] = useState(false)

    const load = useCallback(async () => {
        setLoading(true)
        const res = await getEventFeedback(eventId, page, onlyComments)
        if ('error' in res) { setError(res.error); setLoading(false); return }
        setError(null)
        setEnabled(res.enabled)
        setSummary(res.summary)
        setRows(res.responses)
        setTotal(res.total)
        setPageSize(res.pageSize)
        setLoading(false)
    }, [eventId, page, onlyComments])

    useEffect(() => { void load() }, [load])

    const toggle = (next: boolean) => {
        const prev = enabled
        setEnabled(next)
        startSaving(async () => {
            const res = await setFeedbackEnabled(eventId, next)
            if (res.error) {
                setEnabled(prev)
                toast({ title: 'Could not save', description: res.error, variant: 'destructive' })
            } else {
                toast({ title: next ? 'Feedback email on' : 'Feedback email off' })
            }
        })
    }

    const exportCsv = async () => {
        setExporting(true)
        const res = await getAllEventFeedback(eventId)
        setExporting(false)
        if ('error' in res) { toast({ title: 'Export failed', description: res.error, variant: 'destructive' }); return }
        const header = ['Name', 'Email', 'Rating', 'Comment', 'Checked in', 'Submitted (Manila)']
        const lines = res.rows.map((r) => [
            r.name, r.email, r.rating, r.comment, r.attended ? 'Yes' : 'No',
            formatInManila(r.responded_at, { dateStyle: 'medium', timeStyle: 'short' }),
        ].map(csvCell).join(','))
        const blob = new Blob(['﻿' + [header.map(csvCell).join(','), ...lines].join('\n')], { type: 'text/csv;charset=utf-8' })
        const a = document.createElement('a')
        a.href = URL.createObjectURL(blob)
        a.download = `${eventTitle.replace(/[^\w\- ]+/g, '').trim() || 'event'} - feedback.csv`
        a.click()
        URL.revokeObjectURL(a.href)
    }

    if (loading && !summary) {
        return <div className="flex justify-center py-16"><Loader2 className="h-6 w-6 animate-spin text-muted-foreground" /></div>
    }
    if (error) return <p className="py-10 text-center text-sm text-red-600">{error}</p>
    if (!summary) return null

    const responseRate = summary.asked > 0 ? Math.round((summary.responses / summary.asked) * 100) : null
    const maxStar = Math.max(1, ...Object.values(summary.stars))
    const pages = Math.max(1, Math.ceil(total / pageSize))

    return (
        <div className="space-y-6">
            <Card>
                <CardHeader className="flex flex-row items-start justify-between gap-4 space-y-0">
                    <div className="space-y-1">
                        <CardTitle className="flex items-center gap-2 text-base"><Mail className="h-4 w-4" /> Automatic feedback email</CardTitle>
                        <CardDescription>
                            About 12 hours after the event ends, everyone who came gets a &ldquo;How was it?&rdquo; email with
                            1 to 5 stars and a comment box. If you scanned tickets at the door, only people who were scanned
                            get it. One reminder goes out 3 days later to people who have not answered. Only you see the answers.
                        </CardDescription>
                    </div>
                    <Switch checked={enabled} onCheckedChange={toggle} disabled={saving} aria-label="Automatic feedback email" />
                </CardHeader>
            </Card>

            <div className="grid gap-4 md:grid-cols-3">
                <Card>
                    <CardHeader className="pb-2"><CardTitle className="text-sm font-medium">Average rating</CardTitle></CardHeader>
                    <CardContent>
                        {summary.average != null ? (
                            <div className="flex items-center gap-3">
                                <span className="text-3xl font-bold tabular-nums">{Number(summary.average).toFixed(1)}</span>
                                <Stars value={Number(summary.average)} size="h-5 w-5" />
                            </div>
                        ) : <p className="text-sm text-muted-foreground">No ratings yet</p>}
                    </CardContent>
                </Card>
                <Card>
                    <CardHeader className="pb-2"><CardTitle className="text-sm font-medium">Responses</CardTitle></CardHeader>
                    <CardContent>
                        <div className="text-3xl font-bold tabular-nums">{summary.responses.toLocaleString()}</div>
                        <p className="text-xs text-muted-foreground">
                            {summary.asked > 0
                                ? `of ${summary.asked.toLocaleString()} emailed${responseRate != null ? ` (${responseRate}%)` : ''}`
                                : summary.waiting > 0 ? `${summary.waiting.toLocaleString()} emails going out shortly` : 'Emails go out after the event'}
                        </p>
                    </CardContent>
                </Card>
                <Card>
                    <CardHeader className="pb-2"><CardTitle className="text-sm font-medium">Star breakdown</CardTitle></CardHeader>
                    <CardContent className="space-y-1">
                        {(['5', '4', '3', '2', '1'] as const).map((k) => (
                            <div key={k} className="flex items-center gap-2 text-xs">
                                <span className="w-3 tabular-nums">{k}</span>
                                <Star className="h-3 w-3 fill-amber-400 text-amber-400" />
                                <div className="h-2 flex-1 overflow-hidden rounded bg-muted">
                                    <div className="h-full bg-amber-400" style={{ width: `${(summary.stars[k] / maxStar) * 100}%` }} />
                                </div>
                                <span className="w-8 text-right tabular-nums text-muted-foreground">{summary.stars[k]}</span>
                            </div>
                        ))}
                    </CardContent>
                </Card>
            </div>

            <Card>
                <CardHeader className="flex flex-row items-center justify-between gap-4 space-y-0">
                    <CardTitle className="flex items-center gap-2 text-base"><MessageSquare className="h-4 w-4" /> What people said</CardTitle>
                    <div className="flex items-center gap-3">
                        <label className="flex items-center gap-2 text-sm text-muted-foreground">
                            <Switch checked={onlyComments} onCheckedChange={(v) => { setPage(0); setOnlyComments(v) }} />
                            With comments only
                        </label>
                        <Button variant="outline" size="sm" onClick={exportCsv} disabled={exporting || summary.responses === 0}>
                            {exporting ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Download className="mr-2 h-4 w-4" />}
                            Download CSV
                        </Button>
                    </div>
                </CardHeader>
                <CardContent>
                    {rows.length === 0 ? (
                        <p className="py-8 text-center text-sm text-muted-foreground">
                            {summary.responses === 0 ? 'No feedback yet.' : 'No comments yet.'}
                        </p>
                    ) : (
                        <ul className="divide-y">
                            {rows.map((r) => (
                                <li key={r.id} className="space-y-1 py-3">
                                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                                        <Stars value={r.rating} />
                                        <span className="text-sm font-medium">{r.name || r.email}</span>
                                        {r.name && <span className="text-xs text-muted-foreground">{r.email}</span>}
                                        <span className="ml-auto text-xs text-muted-foreground">
                                            {formatInManila(r.responded_at, { dateStyle: 'medium', timeStyle: 'short' })}
                                        </span>
                                    </div>
                                    {r.comment && <p className="whitespace-pre-wrap text-sm">{r.comment}</p>}
                                </li>
                            ))}
                        </ul>
                    )}
                    {pages > 1 && (
                        <div className="mt-4 flex items-center justify-between text-sm">
                            <Button variant="outline" size="sm" disabled={page === 0 || loading} onClick={() => setPage((p) => p - 1)}>Previous</Button>
                            <span className="text-muted-foreground tabular-nums">Page {page + 1} of {pages}</span>
                            <Button variant="outline" size="sm" disabled={page + 1 >= pages || loading} onClick={() => setPage((p) => p + 1)}>Next</Button>
                        </div>
                    )}
                </CardContent>
            </Card>
        </div>
    )
}
