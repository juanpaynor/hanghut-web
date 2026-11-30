'use client'
import { downloadBlob } from '@/lib/utils/download'

import { useState, useEffect, useCallback, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { setAbandonUnpaidAfterHours } from '@/lib/organizer/registration-layout-actions'
import { Badge } from '@/components/ui/badge'
import { Textarea } from '@/components/ui/textarea'
import { Card } from '@/components/ui/card'
import { useToast } from '@/hooks/use-toast'
import { Check, X, Clock, Users, ChevronDown, ChevronUp, Loader2, RefreshCw, Download, Search, ChevronLeft, ChevronRight, FileText, Sheet } from 'lucide-react'
import { formatInManila } from '@/lib/datetime'
import jsPDF from 'jspdf'
import autoTable from 'jspdf-autotable'
import {
    approveRegistration,
    rejectRegistration,
    getEventRegistrations,
    exportEventRegistrationsCsv,
    getEventResponsesExport,
    getEventAnswerStats,
    EventRegistration,
    RegistrationsPage,
    RegistrationQuestion,
    RegistrationStatusGroup,
    AnswerStats,
} from '@/lib/organizer/registration-management-actions'
import { AnswerInsights } from '@/components/organizer/answer-insights'
import { RegistrationFileLink, collectFilePaths, parseFileAnswerClient } from '@/components/organizer/registration-file-link'
import { getRegistrationFileUrls } from '@/lib/events/registration-upload-actions'
import { Input } from '@/components/ui/input'
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs'

interface Props {
    eventId: string
    eventTitle?: string
    initialPage: RegistrationsPage
    initialStats?: AnswerStats | null
    /** Approval-gated event: show the pending/approved/rejected queue. Off = a
     *  flat list of responses (auto-approve has nothing to review). */
    approvalMode?: boolean
    /**
     * events.abandon_unpaid_after_hours. null means the release is off for this
     * event and the roster keeps abandoned rows forever, which is how 482
     * events behaved until a default existed.
     */
    abandonUnpaidAfterHours?: number | null
}

const STATUS_BADGE: Record<string, { label: string; variant: 'default' | 'secondary' | 'destructive' | 'outline' }> = {
    pending: { label: 'Pending', variant: 'secondary' },
    approved: { label: 'Approved', variant: 'default' },
    rejected: { label: 'Rejected', variant: 'destructive' },
    auto_approved: { label: 'Auto-approved', variant: 'outline' },
    cancelled: { label: 'Cancelled', variant: 'outline' },
}

function RegistrationCard({
    reg,
    eventId,
    labelFor,
    fileUrls,
    onUpdate,
}: {
    reg: EventRegistration
    eventId: string
    /** Answers arrive keyed by question id; the label lives in one shared list. */
    labelFor: (questionId: string) => string
    /** Signed URLs for this page's uploads, keyed by storage path. */
    fileUrls: Record<string, string>
    onUpdate: (id: string, newStatus: string) => void
}) {
    const { toast } = useToast()
    const [expanded, setExpanded] = useState(false)
    const [showReject, setShowReject] = useState(false)
    const [rejectReason, setRejectReason] = useState('')
    const [isPending, startTransition] = useTransition()

    const name = reg.user?.full_name || reg.guest_name || 'Unknown'
    const email = reg.user?.email || reg.guest_email || '—'
    const badge = STATUS_BADGE[reg.status] || { label: reg.status, variant: 'outline' as const }

    const handleApprove = () => {
        startTransition(async () => {
            const result = await approveRegistration(reg.id, eventId)
            if (result.success) {
                toast({ title: 'Approved', description: `${name}'s registration has been approved.` })
                onUpdate(reg.id, 'approved')
            } else {
                toast({ title: 'Error', description: result.error, variant: 'destructive' })
            }
        })
    }

    const handleReject = () => {
        startTransition(async () => {
            const result = await rejectRegistration(reg.id, eventId, rejectReason)
            if (result.success) {
                toast({ title: 'Rejected', description: `${name}'s registration has been rejected.` })
                onUpdate(reg.id, 'rejected')
                setShowReject(false)
            } else {
                toast({ title: 'Error', description: result.error, variant: 'destructive' })
            }
        })
    }

    return (
        <Card className="p-4 space-y-3">
            <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                        <p className="font-semibold truncate">{name}</p>
                        <Badge variant={badge.variant}>{badge.label}</Badge>
                        {reg.tier && (
                            <Badge variant="outline" className="text-xs">{reg.tier.name}</Badge>
                        )}
                    </div>
                    <p className="text-sm text-muted-foreground truncate">{email}</p>
                    <p className="text-xs text-muted-foreground mt-0.5">
                        Submitted {new Date(reg.created_at).toLocaleDateString('en-US', {
                            month: 'short', day: 'numeric', year: 'numeric',
                            hour: 'numeric', minute: '2-digit'
                        })}
                    </p>
                </div>

                {reg.status === 'pending' && (
                    <div className="flex items-center gap-2 shrink-0">
                        <Button
                            size="sm"
                            variant="outline"
                            className="border-green-500 text-green-600 hover:bg-green-50"
                            onClick={handleApprove}
                            disabled={isPending}
                        >
                            {isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
                            <span className="ml-1">Approve</span>
                        </Button>
                        <Button
                            size="sm"
                            variant="outline"
                            className="border-red-400 text-red-500 hover:bg-red-50"
                            onClick={() => setShowReject(v => !v)}
                            disabled={isPending}
                        >
                            <X className="h-3.5 w-3.5" />
                            <span className="ml-1">Reject</span>
                        </Button>
                    </div>
                )}
            </div>

            {/* Reject form */}
            {showReject && reg.status === 'pending' && (
                <div className="space-y-2 border-t pt-3">
                    <Textarea
                        placeholder="Reason for rejection (optional — will be shown to the user)"
                        value={rejectReason}
                        onChange={e => setRejectReason(e.target.value)}
                        rows={2}
                        className="text-sm"
                    />
                    <div className="flex gap-2">
                        <Button size="sm" variant="destructive" onClick={handleReject} disabled={isPending}>
                            {isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" /> : null}
                            Confirm Rejection
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => setShowReject(false)}>Cancel</Button>
                    </div>
                </div>
            )}

            {/* Rejection reason display */}
            {reg.status === 'rejected' && reg.rejection_reason && (
                <p className="text-xs text-red-500 border-t pt-2">Reason: {reg.rejection_reason}</p>
            )}

            {/* Answers */}
            {reg.answers.length > 0 && (
                <div className="border-t pt-2">
                    <button
                        className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors"
                        onClick={() => setExpanded(v => !v)}
                    >
                        {expanded ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                        {expanded ? 'Hide' : 'Show'} {reg.answers.length} answer{reg.answers.length !== 1 ? 's' : ''}
                    </button>

                    {expanded && (
                        <div className="mt-2 space-y-2">
                            {reg.answers.map((a, i) => {
                                // A file answer is a JSON record of an upload, not text —
                                // printing it raw would show a storage path.
                                const isFile = typeof a.answer === 'string'
                                    && a.answer.trim().startsWith('{')
                                    && a.answer.includes('"path"')
                                const filePath = isFile ? parseFileAnswerClient(a.answer)?.path : undefined
                                return (
                                    <div key={i} className="bg-muted/50 rounded p-2">
                                        <p className="text-xs font-medium text-muted-foreground">
                                            {labelFor(a.question_id)}
                                            {/* A per-attendee question returns one row per
                                                ticket, all with the same label. Without the
                                                ticket number this list reads as the same
                                                question answered four times by accident. */}
                                            {a.attendee_index ? (
                                                <span className="ml-1.5 rounded bg-muted px-1.5 py-0.5 text-[10px] font-semibold">
                                                    Ticket {a.attendee_index}
                                                </span>
                                            ) : null}
                                        </p>
                                        {isFile ? (
                                            <RegistrationFileLink
                                                eventId={reg.event_id}
                                                raw={a.answer}
                                                url={filePath ? fileUrls[filePath] : undefined}
                                            />
                                        ) : (
                                            <p className="text-sm mt-0.5">
                                                {Array.isArray(a.answer) ? a.answer.join(', ') : String(a.answer ?? '—')}
                                            </p>
                                        )}
                                    </div>
                                )
                            })}
                        </div>
                    )}
                </div>
            )}
        </Card>
    )
}

const exportSlug = (title?: string | null) =>
    (title || 'event').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase()

export function RegistrationsManager({ eventId, eventTitle, initialPage, initialStats = null, approvalMode = true, abandonUnpaidAfterHours = null }: Props) {
    const { toast } = useToast()
    const [data, setData] = useState<RegistrationsPage>(initialPage)
    const [statusGroup, setStatusGroup] = useState<RegistrationStatusGroup | undefined>(
        approvalMode ? 'pending' : undefined
    )
    const [page, setPage] = useState(1)
    const [search, setSearch] = useState('')
    const [loading, setLoading] = useState(false)
    const [exporting, setExporting] = useState<'csv' | 'pdf' | 'xlsx' | null>(null)
    /**
     * Hide people who never went through with it. ONE control, for the screen
     * AND the files.
     *
     * Default ON, which is the whole point of the partner request: an abandoned
     * checkout still writes a registration -- it has to, that is where the
     * answers live -- so the roster showed 1,157 rows for an event with 831
     * real attendees.
     *
     * This replaced a SECOND default-on checkbox ("Paid only") that sat beside
     * the export buttons and filtered the files by its own slightly different
     * definition. Two near-identical checkboxes that could be set to contradict
     * each other is not a feature, and "a tidy screen with a full export" is
     * served perfectly well by unticking this, exporting, and ticking it again.
     */
    const [confirmedOnly, setConfirmedOnly] = useState(true)
    const [releaseHours, setReleaseHours] = useState<number | null>(abandonUnpaidAfterHours)
    const [savingHours, setSavingHours] = useState(false)
    const [stats, setStats] = useState<AnswerStats | null>(initialStats)
    // Signed URLs for the uploads on the CURRENT page only. They expire, so
    // they are fetched per page rather than held for the whole event.
    const [fileUrls, setFileUrls] = useState<Record<string, string>>({})

    useEffect(() => {
        const paths = collectFilePaths(data.registrations)
        if (!paths.length) { setFileUrls({}); return }
        let cancelled = false
        getRegistrationFileUrls(eventId, paths).then(urls => {
            if (!cancelled) setFileUrls(urls)
        })
        return () => { cancelled = true }
    }, [data.registrations, eventId])

    // Stats are whole-event totals, so they do NOT move when the reader pages
    // or searches — only when the underlying answers change.
    const refreshStats = useCallback(async () => {
        setStats(await getEventAnswerStats(eventId))
    }, [eventId])

    // Labels travel once per response, not once per answer, so the card looks
    // them up here instead of carrying a copy on every row.
    const labelFor = useCallback(
        (questionId: string) =>
            data.questions.find(q => q.id === questionId)?.label ?? 'Unknown question',
        [data.questions]
    )

    const load = useCallback(
        async (opts: {
            page?: number
            statusGroup?: RegistrationStatusGroup
            search?: string
            confirmedOnly?: boolean
        }) => {
            setLoading(true)
            try {
                const next = await getEventRegistrations(eventId, {
                    page: opts.page ?? page,
                    statusGroup: opts.statusGroup !== undefined ? opts.statusGroup : statusGroup,
                    search: opts.search !== undefined ? opts.search : search,
                    confirmedOnly:
                        opts.confirmedOnly !== undefined ? opts.confirmedOnly : confirmedOnly,
                })
                setData(next)
            } finally {
                setLoading(false)
            }
        },
        [eventId, page, statusGroup, search, confirmedOnly]
    )

    // Debounced server-side search. Filtering in the browser would mean fetching
    // every registration first, which is the thing this page stopped doing.
    useEffect(() => {
        if (search === '' && page === 1 && data === initialPage) return
        const t = setTimeout(() => {
            setPage(1)
            void load({ page: 1, search })
        }, 250)
        return () => clearTimeout(t)
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [search])

    const goToPage = (p: number) => {
        setPage(p)
        void load({ page: p })
    }

    // Page 1 on purpose: page 4 of 1,157 rows is usually past the end of 831.
    const toggleConfirmedOnly = (next: boolean) => {
        setConfirmedOnly(next)
        setPage(1)
        void load({ page: 1, confirmedOnly: next })
    }

    /**
     * Optimistic, then corrected on failure. The alternative is a control that
     * sits on the old value for a round trip, which reads as "did that work?"
     * on a setting whose whole problem was being invisible.
     */
    const saveReleaseHours = async (next: number | null) => {
        const previous = releaseHours
        setReleaseHours(next)
        setSavingHours(true)
        try {
            const res = await setAbandonUnpaidAfterHours(eventId, next)
            if (res.error) {
                setReleaseHours(previous)
                toast({ title: 'Could not save', description: res.error, variant: 'destructive' })
                return
            }
            toast({
                title: next === null ? 'Automatic clean-up off' : `Releasing after ${next}h`,
                description: next === null
                    ? 'Abandoned registrations will stay on the roster.'
                    : 'Unpaid registrations older than this drop off the roster. Their answers are kept.',
            })
        } finally {
            setSavingHours(false)
        }
    }

    const switchTab = (group: RegistrationStatusGroup) => {
        setStatusGroup(group)
        setPage(1)
        void load({ page: 1, statusGroup: group })
    }

    const handleRefresh = () => void load({})

    // An approve/reject changes which tab a row belongs to, so refetch rather
    // than patching it in place and leaving the counts stale.
    const handleUpdate = (_id: string, _newStatus: string) => {
        void load({})
        void refreshStats()
    }

    const exportCsv = async () => {
        setExporting('csv')
        try {
            const res = await exportEventRegistrationsCsv(eventId, { paidOnly: confirmedOnly })
            if (res.error || !res.csv) {
                toast({ title: 'Export failed', description: res.error, variant: 'destructive' })
                return
            }
            downloadBlob(
                new Blob(['\uFEFF' + res.csv], { type: 'text/csv;charset=utf-8;' }),
                res.filename || `${exportSlug(eventTitle)}-registrations.csv`,
            )
        } catch (e) {
            // Previously there was no catch: a thrown server action cleared the
            // spinner via finally but surfaced NOTHING to the organizer, so a
            // failed export was indistinguishable from one that downloaded.
            console.error('CSV export failed:', e)
            toast({ title: 'Export failed', description: 'Could not build the CSV.', variant: 'destructive' })
        } finally {
            setExporting(null)
        }
    }

    /**
     * A question label short enough to sit in a table header.
     *
     * Organizers paste entire legal documents into a label: this event's
     * PARTICIPANT TERMS and DECLARATION OF FITNESS run to 2,774 and 2,860
     * characters. As a header cell in an 18mm column that is metres tall,
     * and autoTable cannot split one cell across pages — so it clipped, and
     * took the whole table with it. Long labels become Q1, Q2 … and the full
     * text is reproduced in a legend, so nothing is lost.
     */
    const HEADER_MAX = 40
    const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim()
    const headerFor = (label: string, i: number) =>
        oneLine(label).length <= HEADER_MAX ? oneLine(label) : `Q${i + 1}`
    const legendFor = (questions: { label: string }[]) =>
        questions
            .map((q, i) => ({ tag: `Q${i + 1}`, label: oneLine(q.label) }))
            .filter(item => item.label.length > HEADER_MAX)

    /**
     * Responses as a printable PDF.
     *
     * Landscape, because a registration form with six questions has no chance
     * of fitting portrait. Answers wrap rather than truncate, so a long answer
     * costs height instead of being silently cut off. That matters when the
     * sheet is being carried to a start line to hand out shirts.
     */
    const exportPdf = async () => {
        setExporting('pdf')
        try {
            const res = await getEventResponsesExport(eventId, { paidOnly: confirmedOnly })
            if (res.error || !res.bundle) {
                toast({ title: 'Export failed', description: res.error, variant: 'destructive' })
                return
            }
            const b = res.bundle

            // THE PAGE IS SIZED TO THE TABLE, not the other way round.
            //
            // A 21-question form is 26 columns. Forced onto A4 it split into
            // three sideways pages, and a single runner's answers could only be
            // read by laying three sheets next to each other — which defeats the
            // point of carrying one sheet to a start line. Height stays A4
            // landscape so rows still paginate normally; only width grows.
            const MARGIN = 10
            const SAFETY = 4
            const ID_WIDTHS = [26, 34, 22, 26, 16, 22] // Name, Email, Payment, Ticket tier, Status, Submitted
            const ID_TOTAL = ID_WIDTHS.reduce((a, c) => a + c, 0)
            const Q_MIN = 22          // narrower than this and answers wrap to confetti
            const A4_LANDSCAPE = 297
            // A0's long edge. Past that a page stops being openable, let alone
            // printable, so beyond it we go back to splitting sideways.
            const MAX_PAGE = 1189

            const qTotal = b.questions.length
            const pageWidth = Math.min(
                MAX_PAGE,
                Math.max(A4_LANDSCAPE, MARGIN * 2 + ID_TOTAL + qTotal * Q_MIN + SAFETY),
            )

            const doc = new jsPDF({ orientation: 'landscape', format: [pageWidth, 210] })
            const usable = pageWidth - MARGIN * 2

            doc.setFontSize(16)
            doc.text(b.title, MARGIN, 16)

            doc.setFontSize(9)
            doc.setTextColor(110)
            const meta = [
                b.startsAt ? formatInManila(b.startsAt, {
                    year: 'numeric', month: 'short', day: 'numeric',
                    hour: '2-digit', minute: '2-digit',
                }) : null,
                b.venue,
                `${b.rows.length} response${b.rows.length === 1 ? '' : 's'}`,
            ].filter(Boolean).join('  ·  ')
            doc.text(meta, MARGIN, 22)
            doc.setTextColor(0)

            // EVERY column gets an explicit width.
            //
            // Left to size themselves, one long value takes whatever it wants:
            // a 185-character file answer claimed 146mm of a 269mm page and
            // starved the other columns to 4mm, so their headings rendered
            // vertically, one letter per line. Fixed widths mean a long value
            // costs height, which is recoverable, instead of everyone else's
            // width, which is not.
            const idWidths = ID_WIDTHS
            const idTotal = ID_TOTAL
            const qCount = qTotal
            // Whole millimetres, minus a safety margin: autoTable's own width
            // comes out a few units above the sum of the cells (borders), so
            // budgeting the exact remainder split a four-question form across
            // two pages sideways for no reason.
            const budget = usable - idTotal - SAFETY
            const qWidth = qCount > 0 ? Math.max(Q_MIN, Math.floor(budget / qCount)) : 0

            // Only split sideways when the table genuinely cannot fit. Left
            // always on, autoTable emits a second page even for a form that
            // fits comfortably.
            const fitsAcross = qCount === 0 || qWidth * qCount <= budget

            // Tighter columns need smaller type, or a narrow column fits one
            // word per line and the table becomes a column of confetti.
            const fontSize = qWidth >= 30 ? 8 : qWidth >= 24 ? 7.5 : 7

            // Spend whatever is left over on the Name column rather than leaving
            // a ragged right edge. Names are the column most likely to wrap, and
            // an exactly-filled table also stops autoTable logging its (very
            // misleadingly worded) leftover-width notice on every export.
            const widths = [...idWidths]
            const slack = usable - (idTotal + qCount * qWidth)
            if (fitsAcross && slack > 0) widths[0] += slack

            const columnStyles: Record<number, { cellWidth: number }> = {}
            widths.forEach((w, i) => { columnStyles[i] = { cellWidth: w } })
            for (let i = 0; i < qCount; i++) {
                columnStyles[widths.length + i] = { cellWidth: qWidth }
            }

            // One cell must never be taller than a page: autoTable clips instead
            // of splitting, so an over-long value takes its whole row with it.
            // CSV and XLSX carry the untouched text.
            const CELL_MAX = 400
            const clamp = (v: string) => (v.length > CELL_MAX ? v.slice(0, CELL_MAX) + ' …' : v)

            autoTable(doc, {
                head: [['Name', 'Email', 'Payment', 'Ticket tier', 'Status', 'Submitted',
                    ...b.questions.map((q, i) => headerFor(q.label, i))]],
                body: b.rows.map(r => [
                    r.name, r.email, r.payment, r.ticket || '—', r.status, r.submitted,
                    ...r.answers.map(clamp),
                ]),
                startY: 27,
                margin: { left: MARGIN, right: MARGIN },
                theme: 'striped',
                headStyles: { fillColor: [66, 66, 66], fontSize, valign: 'middle' },
                styles: { fontSize, cellPadding: 1.8, overflow: 'linebreak', valign: 'top' },
                columnStyles,
                // A form with a dozen questions cannot fit one page across.
                // Split sideways and repeat the name, rather than shrinking
                // every column until nothing is legible.
                horizontalPageBreak: !fitsAcross,
                horizontalPageBreakRepeat: 0,
                didDrawPage: () => {
                    const page = doc.getNumberOfPages()
                    doc.setFontSize(8)
                    doc.setTextColor(130)
                    doc.text(
                        `${b.title} — page ${page}`,
                        pageWidth - MARGIN,
                        doc.internal.pageSize.getHeight() - 6,
                        { align: 'right' }
                    )
                    doc.setTextColor(0)
                },
            })

            // The legend carries every label that was too long to be a header,
            // in full. Without it the shortened headers would be the second way
            // this export loses information.
            const legend = legendFor(b.questions)
            if (legend.length) {
                doc.addPage()
                doc.setFontSize(13)
                doc.text('Questions in full', MARGIN, 16)
                doc.setFontSize(9)
                let y = 24
                const bottom = doc.internal.pageSize.getHeight() - 14
                for (const item of legend) {
                    const lines = doc.splitTextToSize(`${item.tag}   ${item.label}`, usable) as string[]
                    if (y + lines.length * 4.2 > bottom) {
                        doc.addPage()
                        y = 16
                    }
                    doc.text(lines, MARGIN, y)
                    y += lines.length * 4.2 + 4
                }
            }

            doc.save(`${exportSlug(eventTitle)}-responses${confirmedOnly ? '-paid' : ''}.pdf`)
            toast({
                title: 'PDF ready',
                description: b.truncated
                    ? `First ${b.rows.length} responses exported — the event exceeds the export limit.`
                    : `${b.rows.length} response${b.rows.length === 1 ? '' : 's'} exported.`,
                variant: b.truncated ? 'destructive' : undefined,
            })
        } catch {
            toast({ title: 'Export failed', description: 'Could not build the PDF.', variant: 'destructive' })
        } finally {
            setExporting(null)
        }
    }

    /**
     * Responses as a real .xlsx workbook.
     *
     * Two sheets, for the same reason the PDF has a legend: a 2,860-character
     * question label is unusable as a column header, but throwing it away would
     * make the export incomplete. Headers are shortened on Responses and
     * reproduced verbatim on Questions. Answers are the full-fidelity form —
     * file answers keep their storage path, which a signed URL would not
     * survive being saved in a spreadsheet.
     */
    const exportXlsx = async () => {
        setExporting('xlsx')
        try {
            const res = await getEventResponsesExport(eventId, { paidOnly: confirmedOnly })
            if (res.error || !res.bundle) {
                toast({ title: 'Export failed', description: res.error, variant: 'destructive' })
                return
            }
            const b = res.bundle

            // Loaded on click, not at import. SheetJS is ~400kB and this page is
            // already the heaviest in the dashboard; an organizer reviewing
            // registrations should not download a spreadsheet writer to do it.
            // `.default ?? module` because SheetJS is CommonJS: depending on how
            // the bundler interops it, the namespace either carries `utils`
            // directly or hides it behind `default`. Reading the wrong one is an
            // undefined-property throw at the point of no return.
            const mod: any = await import('xlsx')
            const XLSX = mod?.utils ? mod : mod?.default
            if (!XLSX?.utils) throw new Error('Could not load the spreadsheet writer.')

            const header = [
                'Name', 'Email', 'Payment', 'Ticket tier', 'Status', 'Submitted',
                ...b.questions.map((q, i) => headerFor(q.label, i)),
            ]
            const sheet = XLSX.utils.aoa_to_sheet([
                header,
                ...b.rows.map(r => [
                    r.name, r.email, r.payment, r.ticket || '', r.status, r.submitted, ...r.answersFull,
                ]),
            ])
            // 6 identity columns now, not 5 — widths must follow or Payment
            // takes an answer-column width and the sheet reads wrong.
            sheet['!cols'] = header.map((_: unknown, i: number) => ({ wch: i < 6 ? 22 : 40 }))

            const wb = XLSX.utils.book_new()
            XLSX.utils.book_append_sheet(wb, sheet, 'Responses')

            const legend = b.questions.map((q, i) => [headerFor(q.label, i), oneLine(q.label)])
            if (legend.length) {
                const qSheet = XLSX.utils.aoa_to_sheet([['Column', 'Question'], ...legend])
                qSheet['!cols'] = [{ wch: 14 }, { wch: 120 }]
                XLSX.utils.book_append_sheet(wb, qSheet, 'Questions')
            }

            const buf = XLSX.write(wb, { bookType: 'xlsx', type: 'array' })
            downloadBlob(
                new Blob([buf], {
                    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                }),
                `${exportSlug(eventTitle)}-responses${confirmedOnly ? '-paid' : ''}.xlsx`,
            )
            toast({
                title: 'Excel file ready',
                description: b.truncated
                    ? `First ${b.rows.length} responses exported — the event exceeds the export limit.`
                    : `${b.rows.length} response${b.rows.length === 1 ? '' : 's'} exported.`,
                variant: b.truncated ? 'destructive' : undefined,
            })
        } catch (e) {
            console.error('xlsx export failed:', e)
            toast({
                title: 'Export failed',
                description: (e as Error)?.message || 'Could not build the workbook.',
                variant: 'destructive',
            })
        } finally {
            setExporting(null)
        }
    }

    const { counts, questions, registrations } = data

    const exportButton = (
        <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={exportCsv} disabled={!!exporting} className="gap-1.5">
                {exporting === 'csv' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
                CSV
            </Button>
            <Button variant="outline" size="sm" onClick={exportXlsx} disabled={!!exporting} className="gap-1.5">
                {exporting === 'xlsx' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sheet className="h-3.5 w-3.5" />}
                Excel
            </Button>
            <Button variant="outline" size="sm" onClick={exportPdf} disabled={!!exporting} className="gap-1.5">
                {exporting === 'pdf' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <FileText className="h-3.5 w-3.5" />}
                PDF
            </Button>
        </div>
    )

    const refreshButton = (
        <Button variant="outline" size="sm" onClick={handleRefresh} disabled={loading} className="gap-1.5">
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
        </Button>
    )

    // Local state, not URL params: the shared SearchInput/PaginationControls
    // push to the router, and this manager sits inside a <Tabs> on the event
    // page where a URL change would snap the user back to the first tab.
    const searchBox = (
        <div className="relative w-full sm:w-64">
            <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
            <Input
                value={search}
                onChange={e => setSearch(e.target.value)}
                placeholder="Search name or email…"
                className="pl-8 h-9 text-sm"
            />
        </div>
    )

    const list = (
        <>
            {registrations.length === 0 ? (
                <p className="text-sm text-muted-foreground py-8 text-center">
                    {search ? `No responses match “${search}”.` : 'Nothing here yet.'}
                </p>
            ) : (
                <div className="space-y-3">
                    {registrations.map(reg => (
                        <RegistrationCard
                            key={reg.id}
                            reg={reg}
                            eventId={eventId}
                            labelFor={labelFor}
                            fileUrls={fileUrls}
                            onUpdate={handleUpdate}
                        />
                    ))}
                </div>
            )}
            {data.total_pages > 1 && (
                <div className="flex items-center justify-between gap-3 pt-4 border-t">
                    <p className="text-xs text-muted-foreground">
                        Page {data.page} of {data.total_pages}
                    </p>
                    <div className="flex items-center gap-2">
                        <Button
                            variant="outline"
                            size="sm"
                            disabled={data.page <= 1 || loading}
                            onClick={() => goToPage(data.page - 1)}
                        >
                            <ChevronLeft className="h-3.5 w-3.5 mr-1" /> Previous
                        </Button>
                        <Button
                            variant="outline"
                            size="sm"
                            disabled={data.page >= data.total_pages || loading}
                            onClick={() => goToPage(data.page + 1)}
                        >
                            Next <ChevronRight className="h-3.5 w-3.5 ml-1" />
                        </Button>
                    </div>
                </div>
            )}
        </>
    )

    // Rendered in BOTH branches below. The auto-approve branch has no tabs at
    // all, and it is 58 of the 63 events that have responses — wiring this into
    // the tabbed branch only is what made it invisible to almost everyone.
    //
    // It sits above the list rather than beside the CSV button because it
    // changes what is on screen, and next to an export it would read as another
    // export option.
    const controls = (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border bg-muted/30 px-3 py-2">
            <label className="flex cursor-pointer select-none items-center gap-2 text-sm font-medium">
                <Checkbox
                    checked={confirmedOnly}
                    onCheckedChange={v => toggleConfirmedOnly(v === true)}
                    disabled={loading}
                    aria-label="Hide people who never completed their registration, on screen and in exports"
                />
                Confirmed only
            </label>
            <p className="text-xs text-muted-foreground">
                {confirmedOnly
                    ? counts.unfiltered > counts.total
                        ? `Hiding ${counts.unfiltered - counts.total} with no ticket and no completed payment, here and in exports. Their answers are kept.`
                        : 'Everyone here has a ticket or a completed payment.'
                    : 'Showing everyone who opened the form, including abandoned checkouts. Exports match.'}
            </p>

            {/* The checkbox above hides them from THIS screen. This drops
                them off the roster for good, which is what keeps a future
                event tidy without anyone remembering to tick a box. */}
            <label className="ml-auto flex items-center gap-2 text-xs text-muted-foreground">
                Drop unpaid after
                <select
                    className="rounded-md border bg-background px-2 py-1 text-xs font-medium text-foreground disabled:opacity-50"
                    value={releaseHours === null ? 'off' : String(releaseHours)}
                    disabled={savingHours || loading}
                    onChange={e => {
                        const v = e.target.value
                        void saveReleaseHours(v === 'off' ? null : Number(v))
                    }}
                >
                    <option value="off">never</option>
                    <option value="6">6 hours</option>
                    <option value="12">12 hours</option>
                    <option value="24">24 hours</option>
                    <option value="48">2 days</option>
                    <option value="72">3 days</option>
                </select>
                {savingHours && <Loader2 className="h-3 w-3 animate-spin" />}
            </label>
        </div>
    )

    // An event can be empty for two different reasons, and conflating them is a
    // dead end: counts.total obeys the Confirmed-only filter, so an event where
    // everyone abandoned checkout reads as zero. Ten live events are in exactly
    // that state. Saying "no registrations yet" there is a lie the organizer has
    // no way to argue with, because the filter's own checkbox is in the branches
    // below. So: if the filter is what emptied it, say so and offer the way out.
    if (counts.total === 0 && !search) {
        return (
            <div className="flex flex-col items-center justify-center py-20 text-center text-muted-foreground border-2 border-dashed rounded-xl">
                <Users className="h-10 w-10 mb-3 opacity-40" />
                {confirmedOnly && counts.unfiltered > 0 ? (
                    <>
                        <p className="font-semibold text-foreground">Nobody has completed a registration</p>
                        <p className="text-sm mt-1 max-w-sm">
                            {counts.unfiltered === 1
                                ? 'One person filled in the form'
                                : `${counts.unfiltered} people filled in the form`}
                            , but none of them have a ticket or a completed
                            payment yet. Their answers are kept.
                        </p>
                        <Button
                            variant="outline"
                            size="sm"
                            className="mt-4"
                            disabled={loading}
                            onClick={() => toggleConfirmedOnly(false)}
                        >
                            Show everyone who registered
                        </Button>
                    </>
                ) : (
                    <>
                        <p className="font-semibold text-foreground">No registrations yet</p>
                        <p className="text-sm mt-1 max-w-xs">
                            {approvalMode
                                ? "Once people submit registration requests for this event, they'll appear here."
                                : "Once people register for this event, their answers will appear here."}
                        </p>
                    </>
                )}
            </div>
        )
    }

    // Auto-approve: nothing to review, so no queue — one list, newest first,
    // with the answers expandable on each card.
    if (!approvalMode) {
        return (
            <div className="space-y-4">
                <div className="flex items-center gap-3 flex-wrap">
                    <div className="flex items-center gap-2 px-3 py-1.5 bg-muted border rounded-lg text-sm">
                        <Users className="h-4 w-4" />
                        <span><strong>{counts.total}</strong> {counts.total === 1 ? 'response' : 'responses'}</span>
                    </div>
                    {searchBox}
                    <div className="ml-auto flex items-center gap-2">
                        {exportButton}
                        {refreshButton}
                    </div>
                </div>
                <AnswerInsights eventId={eventId} stats={stats} onRefresh={refreshStats} />
                {controls}
                {list}
            </div>
        )
    }

    return (
        <div className="space-y-4">
            <div className="flex items-center gap-3 flex-wrap">
                <div className="flex items-center gap-2 px-3 py-1.5 bg-amber-50 border border-amber-200 rounded-lg text-sm text-amber-700">
                    <Clock className="h-4 w-4" />
                    <span><strong>{counts.pending}</strong> pending</span>
                </div>
                <div className="flex items-center gap-2 px-3 py-1.5 bg-green-50 border border-green-200 rounded-lg text-sm text-green-700">
                    <Check className="h-4 w-4" />
                    <span><strong>{counts.approved}</strong> approved</span>
                </div>
                <div className="flex items-center gap-2 px-3 py-1.5 bg-red-50 border border-red-200 rounded-lg text-sm text-red-600">
                    <X className="h-4 w-4" />
                    <span><strong>{counts.rejected}</strong> rejected</span>
                </div>
                {searchBox}
                <div className="ml-auto flex items-center gap-2">
                    {exportButton}
                    {refreshButton}
                </div>
            </div>

            <AnswerInsights eventId={eventId} stats={stats} onRefresh={refreshStats} />

            {controls}

            <Tabs value={statusGroup} onValueChange={v => switchTab(v as RegistrationStatusGroup)}>
                <TabsList>
                    <TabsTrigger value="pending">
                        Pending {counts.pending > 0 && <Badge variant="secondary" className="ml-1.5 h-5 px-1.5">{counts.pending}</Badge>}
                    </TabsTrigger>
                    <TabsTrigger value="approved">Approved</TabsTrigger>
                    <TabsTrigger value="rejected">Rejected</TabsTrigger>
                </TabsList>

                <TabsContent value={statusGroup ?? 'pending'} className="mt-4 space-y-3">
                    {list}
                </TabsContent>
            </Tabs>
        </div>
    )
}
