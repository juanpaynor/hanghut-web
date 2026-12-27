'use client'
import { downloadBlob } from '@/lib/utils/download'

import { useState, useEffect, useRef, useMemo, useCallback } from 'react'
import { Attendee, getDeliveryFailures, type DeliveryFailure, getOrderEmailLog, getSentEmail, resendOrderEmail, type OrderEmail, type SentEmail, getEventAttendees, getAllEventAttendeesForExport, correctOrderEmail, refundTicket, markIntentAsRefunded, deleteFreeOrders, type SkippedOrder, getAttendeeStats, getEventPaymentMethods, getEventTiers, getEventTierSales, getRegistrationAnswers, type RegistrationAnswerView, type AttendeeFilters, type TierSales, getEventPromoCodesUsed, type PromoCodeUsage } from '@/lib/organizer/attendee-actions'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { createClient } from '@/lib/supabase/client'
import { useDebounce } from '@/hooks/use-debounce'
import {
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
} from '@/components/ui/table'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Progress } from '@/components/ui/progress'
import { Checkbox } from '@/components/ui/checkbox'
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { MoreHorizontal, Search, RefreshCw, AlertCircle, Download, FileText, Sheet, Armchair, CheckCircle2, Loader2, ClipboardList, Users, SlidersHorizontal, X, MailWarning, Trash2, Mail, Send, Link as LinkIcon, TicketPercent } from 'lucide-react'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { cn } from '@/lib/utils'
import jsPDF from 'jspdf'
import autoTable from 'jspdf-autotable'
import { format } from 'date-fns'
import { useToast } from '@/hooks/use-toast'
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { TicketPrintModal } from './ticket-print-modal'
import type { EventEarnings } from '@/lib/organizer/event-earnings'
import { summariseAnswers } from '@/lib/tickets/answer-summary'

/**
 * The per-person questions present in a set of attendees, in the order they
 * first appear (the server returns each ticket's answers in question order).
 * One column each, e.g. "Selection", in the list and in both exports.
 */
function personAnswerColumns(rows: Attendee[]): { id: string; label: string }[] {
    const seen = new Map<string, string>()
    for (const r of rows) for (const a of r.person_answers ?? []) {
        if (!seen.has(a.question_id)) seen.set(a.question_id, a.label)
    }
    return [...seen.entries()].map(([id, label]) => ({ id, label }))
}

function personAnswerText(row: Attendee, questionId: string): string {
    const a = (row.person_answers ?? []).find(x => x.question_id === questionId)
    return a ? summariseAnswers(a.values) : ''
}

/** Rows per page. Shared by the fetch and the pager so the two can't drift. */
const PAGE_SIZE = 20

interface AttendeeManagerProps {
    eventId: string
    initialAttendees: Attendee[]
    /**
     * Unpaginated attendee count from the server.
     *
     * Must NOT be derived from initialAttendees.length — that's one PAGE (20). It
     * made totalPages compute to 1, which hid the pager entirely, and because the
     * fetch effect deliberately skips its first run the total was never corrected.
     * An event with 68 attendees showed 20 and offered no way to reach the rest.
     */
    initialTotal: number
    eventTitle: string
    eventDate: string
    eventVenue: string
    /**
     * Origin for copied ticket links. The dashboard runs on hanghut.com, so
     * window.location.origin handed buyers OUR domain even when the organizer
     * had their own. '/t' is an app route on every host, so the partner domain
     * serves the same page. Falls back to the current origin when absent.
     */
    publicBaseUrl?: string
}

export function AttendeeManager({ eventId, initialAttendees, initialTotal, eventTitle, eventDate, eventVenue, publicBaseUrl }: AttendeeManagerProps) {
    const { toast } = useToast()
    const [attendees, setAttendees] = useState<Attendee[]>(initialAttendees)
    const answerColumns = useMemo(() => personAnswerColumns(attendees), [attendees])
    const [total, setTotal] = useState(initialTotal)
    const [loading, setLoading] = useState(false)

    // Pagination & Search
    const [page, setPage] = useState(1)
    const [search, setSearch] = useState('')
    const debouncedSearch = useDebounce(search, 500)
    const totalPages = Math.ceil(total / PAGE_SIZE)

    // ── Filters ──────────────────────────────────────────────────────────
    // Orthogonal axes: status (lifecycle) is separate from check-in state, so
    // e.g. "Active + Not checked in" = live door / no-show list.
    const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'refunded'>('all')
    const [checkinFilter, setCheckinFilter] = useState<'any' | 'in' | 'out'>('any')
    const [tierFilter, setTierFilter] = useState('all')
    // Payment-method filter (e.g. isolate QRPH attendees for manual refunds).
    const [paymentFilter, setPaymentFilter] = useState('all')
    // Promo-code filter (e.g. which attendees claimed a sponsor's allocation).
    const [promoFilter, setPromoFilter] = useState('all')
    const [dateFrom, setDateFrom] = useState('')
    const [dateTo, setDateTo] = useState('')
    const [sort, setSort] = useState<'newest' | 'oldest' | 'checkin'>('newest')
    // Options derived from the event's real data.
    const [paymentMethods, setPaymentMethods] = useState<string[]>([])
    const [promoCodes, setPromoCodes] = useState<PromoCodeUsage[]>([])
    const [tiers, setTiers] = useState<{ id: string; name: string }[]>([])

    // Single source of truth for the current query — used by the effect, the
    // Refresh button and the post-refund reload, so they can never drift apart.
    const filters = useMemo<AttendeeFilters>(() => ({
        page,
        limit: PAGE_SIZE,
        search: debouncedSearch,
        status: statusFilter,
        payment: paymentFilter,
        promo: promoFilter,
        tierId: tierFilter,
        checkin: checkinFilter,
        dateFrom: dateFrom || undefined,
        dateTo: dateTo || undefined,
        sort,
    }), [page, debouncedSearch, statusFilter, paymentFilter, promoFilter, tierFilter, checkinFilter, dateFrom, dateTo, sort])

    // Reset every filter to its default (Clear all).
    const clearAllFilters = () => {
        setSearch(''); setStatusFilter('all'); setCheckinFilter('any')
        setTierFilter('all'); setPaymentFilter('all'); setPromoFilter('all')
        setDateFrom(''); setDateTo('')
        setSort('newest'); setPage(1)
    }
    // Count of filters set inside the Filters popover (drives the trigger badge).
    // Payment method lives on the main bar (refund workflow), so it's excluded.
    const popoverActiveCount =
        (tierFilter !== 'all' ? 1 : 0) +
        (checkinFilter !== 'any' ? 1 : 0) +
        (dateFrom || dateTo ? 1 : 0) +
        (sort !== 'newest' ? 1 : 0)

    // Top-of-page stats (filter-independent)
    const [stats, setStats] = useState<{ attendees: number; checkedIn: number; revenue: number; earnings?: EventEarnings } | null>(null)
    // Buyers whose ticket email hard-bounced. Nothing used to surface this —
    // the order looked delivered and the buyer simply never turned up with a
    // ticket. Reloaded after a correction so a fixed row leaves the list.
    const [failures, setFailures] = useState<DeliveryFailure[]>([])

    /* ── What we actually sent ──────────────────────────────────────────── */
    const [emailLogFor, setEmailLogFor] = useState<{ attendee: Attendee; name: string } | null>(null)
    const [emailLog, setEmailLog] = useState<OrderEmail[] | null>(null)
    const [viewingEmail, setViewingEmail] = useState<SentEmail | null>(null)
    const [emailBodyError, setEmailBodyError] = useState<string | null>(null)
    const [loadingEmail, setLoadingEmail] = useState(false)
    const [resendingId, setResendingId] = useState<string | null>(null)

    // Closing is its own function because it has to reset FOUR things: leaving
    // loadingEmail true would wedge the View buttons next time the dialog opens.
    const closeEmailDialog = () => {
        setEmailLogFor(null)
        setViewingEmail(null)
        setEmailBodyError(null)
        setLoadingEmail(false)
    }

    // Last-resort unsticker.
    //
    // This deliberately does NOT live in closeEmailDialog: that runs during
    // onOpenChange, BEFORE Radix unmounts the layer and runs its own cleanup, so
    // clearing the style there is undone a moment later — it would have looked
    // like a guard while doing nothing. A timeout after the close puts it after
    // Radix, which is the only place it can actually help.
    //
    // The real fix is modal={false} on the actions menu below. If that holds,
    // this never fires.
    useEffect(() => {
        if (emailLogFor) return
        const t = setTimeout(() => {
            if (document.body.style.pointerEvents === 'none') {
                console.warn('Dialog cleanup left body pointer-events:none — clearing')
                document.body.style.pointerEvents = ''
            }
        }, 150)
        return () => clearTimeout(t)
    }, [emailLogFor])

    const openEmailLog = async (attendee: Attendee, name: string) => {
        setEmailLogFor({ attendee, name })
        setEmailLog(null)
        setViewingEmail(null)
        setEmailBodyError(null)
        if (!attendee.purchase_intent_id) { setEmailLog([]); return }
        setEmailLog(await getOrderEmailLog(attendee.purchase_intent_id))
    }

    // One Resend call per click, never prefetched for the table: a 500-attendee
    // event would otherwise make 500 API calls on page load.
    const openEmailBody = async (resendId: string) => {
        const intentId = emailLogFor?.attendee.purchase_intent_id
        if (!intentId) return
        setLoadingEmail(true)
        setEmailBodyError(null)
        const res = await getSentEmail(intentId, resendId)
        if (res.ok) setViewingEmail(res.email)
        else setEmailBodyError(res.error)
        setLoadingEmail(false)
    }

    const handleResend = async (ticketId: string) => {
        setResendingId(ticketId)
        const res = await resendOrderEmail(ticketId, eventId)
        if (res.ok) {
            toast({ title: 'Email queued', description: `Resending to ${res.email}` })
        } else {
            toast({ title: "Couldn't resend", description: res.error, variant: 'destructive' })
        }
        setResendingId(null)
    }
    const reloadFailures = useCallback(() => {
        getDeliveryFailures(eventId).then(setFailures).catch(() => { /* non-fatal */ })
    }, [eventId])
    useEffect(() => { reloadFailures() }, [reloadFailures])
    // Per-tier sales breakdown (how many bought each type, not just who scanned in)
    const [tierSales, setTierSales] = useState<TierSales[] | null>(null)
    const tierSoldTotal = useMemo(
        () => (tierSales || []).reduce((sum, t) => sum + t.sold, 0),
        [tierSales],
    )

    // Registration answers dialog
    const [answersOpen, setAnswersOpen] = useState(false)
    const [answersLoading, setAnswersLoading] = useState(false)
    const [answers, setAnswers] = useState<RegistrationAnswerView[]>([])
    const [answersName, setAnswersName] = useState('')

    // Re-fetch when page / search / status filter changes. (Previously there was
    // no effect at all — search & pagination only worked via the Refresh button.)
    const didMount = useRef(false)
    useEffect(() => {
        // Skip the first run: initialAttendees already cover page 1 / no filter.
        if (!didMount.current) { didMount.current = true; return }
        let cancelled = false
        ;(async () => {
            setLoading(true)
            try {
                const result = await getEventAttendees(eventId, filters)
                if (!cancelled) { setAttendees(result.attendees); setTotal(result.total) }
            } catch {
                if (!cancelled) toast({ title: 'Error', description: 'Failed to load attendees', variant: 'destructive' })
            } finally {
                if (!cancelled) setLoading(false)
            }
        })()
        return () => { cancelled = true }
    }, [eventId, filters, toast])

    // Load stats + filter options once
    useEffect(() => {
        getAttendeeStats(eventId).then(setStats).catch(() => {})
        getEventPaymentMethods(eventId).then(setPaymentMethods).catch(() => {})
        getEventPromoCodesUsed(eventId).then(setPromoCodes).catch(() => {})
        getEventTiers(eventId).then(setTiers).catch(() => {})
        getEventTierSales(eventId).then(setTierSales).catch(() => {})
    }, [eventId])

    async function openAnswers(attendee: Attendee, name: string) {
        if (!attendee.registration_id) return
        setAnswersName(name)
        setAnswers([])
        setAnswersOpen(true)
        setAnswersLoading(true)
        try {
            setAnswers(await getRegistrationAnswers(attendee.registration_id))
        } finally {
            setAnswersLoading(false)
        }
    }

    const seatLine = (s: Attendee['seat_info']): string | null => {
        if (!s) return null
        const parts: string[] = []
        if (s.section) parts.push(s.section)
        if (s.row) parts.push(`Row ${s.row}`)
        if (s.seat != null) parts.push(`Seat ${s.seat}`)
        if (parts.length === 0 && s.label) return s.label
        return parts.length ? parts.join(' · ') : null
    }

    // ── Fix a mistyped checkout email ─────────────────────────────────────────
    // Operates on the ORDER, not the single row: the wrong address was typed
    // once at checkout and sits on the intent and every ticket under it.
    const [fixEmailFor, setFixEmailFor] = useState<{ attendee: Attendee; name: string } | null>(null)
    const [newEmail, setNewEmail] = useState('')
    const [fixReason, setFixReason] = useState('')
    const [fixingEmail, setFixingEmail] = useState(false)

    const openFixEmail = (attendee: Attendee, name: string) => {
        setFixEmailFor({ attendee, name })
        setNewEmail('')
        setFixReason('')
    }

    const submitFixEmail = async () => {
        if (!fixEmailFor || fixingEmail) return
        setFixingEmail(true)
        const res = await correctOrderEmail(
            fixEmailFor.attendee.id, newEmail.trim(), eventId, fixReason.trim() || undefined
        )
        setFixingEmail(false)

        if (!res.ok) {
            toast({ title: 'Could not update', description: res.error, variant: 'destructive' })
            return
        }
        reloadFailures()
        toast({
            title: res.email_sent ? 'Ticket re-sent' : 'Address updated',
            description: res.email_sent
                ? `${res.tickets_moved} ticket${res.tickets_moved === 1 ? '' : 's'} now go to ${res.new_email}. The email is on its way.`
                : res.message ?? 'The address was updated.',
        })
        setFixEmailFor(null)
        const refreshed = await getEventAttendees(eventId, filters)
        setAttendees(refreshed.attendees)
    }

    // Refund State
    const [isRefunding, setIsRefunding] = useState(false)
    const [refundModalOpen, setRefundModalOpen] = useState(false)
    const [refundErrorModalOpen, setRefundErrorModalOpen] = useState(false)

    // Selection for Refund (Single or Bulk)
    const [ticketsToRefund, setTicketsToRefund] = useState<Attendee[]>([])
    const [selectedAttendees, setSelectedAttendees] = useState<Set<string>>(new Set())

    // Computed Refund Details. Refunding ANY ticket refunds the WHOLE order, so we
    // group the selected tickets by order and sum each order's total ONCE (net of
    // anything already refunded). order_total now comes from the intent, so this is
    // the real amount returned to customers — no more placeholder estimate.
    const refundDetails = (() => {
        const orders = new Map<string, { remaining: number; qrph: boolean }>()
        ticketsToRefund.forEach(t => {
            if (!t.purchase_intent_id || orders.has(t.purchase_intent_id)) return
            orders.set(t.purchase_intent_id, {
                remaining: Math.max(0, (t.order_total || 0) - (t.refunded_amount || 0)),
                qrph: (t.payment_method || '').toLowerCase() === 'qrph',
            })
        })
        // QRPH orders can't be auto-reversed here, so exclude them from the amount
        // that will actually be refunded by this action.
        let totalRefund = 0, qrphCount = 0, autoCount = 0
        orders.forEach(o => { if (o.qrph) qrphCount++; else { autoCount++; totalRefund += o.remaining } })
        return {
            orderCount: orders.size,
            ticketCount: ticketsToRefund.length,
            totalRefund,
            qrphCount,
            autoCount,
        }
    })()

    const initiateRefund = (attendeesToRefund: Attendee[]) => {
        setTicketsToRefund(attendeesToRefund)
        setRefundModalOpen(true)
    }

    const processRefunds = async () => {
        setIsRefunding(true)
        const supabase = createClient()

        // Unique orders, plus each order's payment method (QRPH can't be auto-reversed).
        const intentMethod = new Map<string, string>()
        ticketsToRefund.forEach(t => {
            if (t.purchase_intent_id) intentMethod.set(t.purchase_intent_id, (t.payment_method || '').toLowerCase())
        })
        const uniqueIntentIds = Array.from(intentMethod.keys())

        let successCount = 0
        let failCount = 0
        let qrphCount = 0
        let insufficientFunds = false

        for (const intentId of uniqueIntentIds) {
            // QRPH refunds cannot be reversed via Xendit — they must be sent as a
            // bank/e-wallet transfer (or recorded manually) from Payouts → the
            // transaction. Skip them here with a clear pointer instead of failing.
            if (intentMethod.get(intentId) === 'qrph') {
                qrphCount++
                continue
            }

            try {
                // Single path: markIntentAsRefunded calls request-refund (money) AND
                // voids the tickets + releases tier inventory. Calling request-refund
                // separately here caused a double call that blocked the ticket voiding.
                const res = await markIntentAsRefunded(intentId, eventId, 'Requested by Organizer via Dashboard')
                if (!res?.success) throw new Error('Refund failed')

                // Notify the customer (fire-and-forget — never block the success flow).
                try {
                    await supabase.functions.invoke('send-transaction-email', {
                        body: { type: 'refund_initiated', intent_id: intentId },
                    })
                } catch (emailErr) {
                    console.warn('Failed to send refund email', emailErr)
                }

                successCount++
            } catch (err: any) {
                console.error(`Refund failed for intent ${intentId}:`, err)
                if (/balance/i.test(String(err?.message || ''))) {
                    insufficientFunds = true
                    failCount++
                    break // Stop on a wallet-balance problem — the rest will fail too.
                }
                failCount++
            }
        }

        setIsRefunding(false)
        setRefundModalOpen(false)

        // Refresh Data (preserve active filters)
        const result = await getEventAttendees(eventId, filters)
        setAttendees(result.attendees)
        setTotal(result.total)

        // Show Results — honest about what actually happened.
        const qrphNote = qrphCount > 0
            ? ` ${qrphCount} QRPH order${qrphCount === 1 ? '' : 's'} skipped — refund ${qrphCount === 1 ? 'it' : 'them'} from Payouts (bank/e-wallet transfer).`
            : ''
        if (insufficientFunds) {
            setRefundErrorModalOpen(true)
        } else if (failCount > 0) {
            toast({
                title: 'Some refunds failed',
                description: `Refunded ${successCount}. Failed: ${failCount}.${qrphNote}`,
                variant: 'destructive',
            })
        } else if (successCount === 0 && qrphCount > 0) {
            toast({
                title: 'Use Payouts for QRPH refunds',
                description: `${qrphCount} QRPH order${qrphCount === 1 ? '' : 's'} can’t be refunded here. Open ${qrphCount === 1 ? 'it' : 'them'} in Payouts to send a GCash/bank transfer.`,
                variant: 'destructive',
            })
        } else {
            toast({
                title: 'Refund successful',
                description: `Refunded ${successCount} order${successCount === 1 ? '' : 's'}. Customers have been notified.${qrphNote}`,
            })
        }

        // Reset selection
        setTicketsToRefund([])
        setSelectedAttendees(new Set())
    }

    const toggleSelectAll = () => {
        if (selectedAttendees.size === attendees.length) {
            setSelectedAttendees(new Set())
        } else {
            setSelectedAttendees(new Set(attendees.map(a => a.id)))
        }
    }

    const toggleSelect = (id: string) => {
        const newSelected = new Set(selectedAttendees)
        if (newSelected.has(id)) {
            newSelected.delete(id)
        } else {
            newSelected.add(id)
        }
        setSelectedAttendees(newSelected)
    }

    const selectedAttendeesData = attendees.filter(a => selectedAttendees.has(a.id))

    // ─── Removing test orders ───────────────────────────────────────────────
    // A ₱0 order cannot be refunded by any path we have (request-refund rejects a
    // zero amount; record_manual_refund is QRPH-only), so the Refund button on one
    // is a dead end. Those get Remove instead. The server re-checks every rule
    // here — this only decides which button to show.
    const [removeModalOpen, setRemoveModalOpen] = useState(false)
    const [isRemoving, setIsRemoving] = useState(false)

    const selectedFreeIntentIds = useMemo(() => {
        const ids = new Set<string>()
        selectedAttendeesData.forEach(a => {
            if (!a.purchase_intent_id) return
            if (Number(a.order_total ?? 0) !== 0) return
            if (a.checked_in_at) return
            ids.add(a.purchase_intent_id)
        })
        return Array.from(ids)
    }, [selectedAttendeesData])

    // Only offer Remove when EVERY selected ticket qualifies. A mixed selection
    // silently deleting half of itself is worse than offering nothing.
    const allSelectedAreFree =
        selectedAttendeesData.length > 0 &&
        selectedAttendeesData.every(a =>
            a.purchase_intent_id && Number(a.order_total ?? 0) === 0 && !a.checked_in_at)

    const processRemove = async () => {
        setIsRemoving(true)
        const res = await deleteFreeOrders(selectedFreeIntentIds, eventId)
        setIsRemoving(false)
        setRemoveModalOpen(false)

        if (res.error) {
            toast({ title: 'Could not remove', description: res.error, variant: 'destructive' })
            return
        }

        setSelectedAttendees(new Set())
        const result = await getEventAttendees(eventId, filters)
        setAttendees(result.attendees)
        setTotal(result.total)

        const skipped = res.skipped ?? []
        if (skipped.length) {
            toast({
                title: res.deleted ? `Removed ${res.deleted}, kept ${skipped.length}` : 'Nothing removed',
                description: skipped.map((s: SkippedOrder) => `${s.label}: ${s.reason}`).join(' · '),
                variant: res.deleted ? 'default' : 'destructive',
            })
        } else {
            toast({
                title: `Removed ${res.deleted} order${res.deleted === 1 ? '' : 's'}`,
                description: 'Tickets and counts have been updated.',
            })
        }
    }

    const [exporting, setExporting] = useState<'csv' | 'pdf' | null>(null)

    /**
     * Every attendee matching the CURRENT filters, not just the page on screen.
     * `attendees` holds a single page, so exporting from it silently truncated
     * the file — an event with 68 attendees exported 20 rows with no warning.
     *
     * One server call. This used to page from the browser, which meant a slow
     * sequence of round trips and — worse — a loop that could stop early and
     * still hand over a plausible-looking file. The server now returns whether
     * it had to stop, so a short export says so instead of pretending.
     */
    const fetchAllForExport = async (): Promise<Attendee[]> => {
        const { attendees: all, total, truncated } =
            await getAllEventAttendeesForExport(eventId, filters)

        if (truncated) {
            toast({
                title: 'Export shortened',
                description: `This export covers ${all.length} of ${total} attendees. Filter the list and export again to get the rest.`,
                variant: 'destructive',
            })
        }
        return all
    }

    /** RFC 4180: wrap in quotes, and double any quote inside the value. */
    const csvCell = (value: string) => `"${String(value ?? '').replace(/"/g, '""')}"`

    const downloadCSV = async () => {
        if (exporting) return
        setExporting('csv')
        try {
            const rowsSource = await fetchAllForExport()

            // Per-person answers (e.g. the artist each holder picked), one column
            // per question, taken from the whole export rather than one page.
            const exportAnswerColumns = personAnswerColumns(rowsSource)
            const headers = ['Ticket #', 'Name', 'Email', 'Tier', 'Price', 'Promo Code', 'Seat',
                ...exportAnswerColumns.map(c => c.label), 'Status', 'Purchased', 'Check-in Time']
            const rows = rowsSource.map(a => [
                a.ticket_number || a.id,
                a.user?.display_name || a.guest_info?.name || 'Guest',
                a.user?.email || a.guest_info?.email || '-',
                a.tier?.name || 'General',
                a.amount_paid.toString(),
                a.promo_code?.code || '-',
                seatLine(a.seat_info) || '-',
                ...exportAnswerColumns.map(c => personAnswerText(a, c.id) || '-'),
                a.status,
                a.created_at ? new Date(a.created_at).toLocaleString() : '-',
                a.checked_in_at ? new Date(a.checked_in_at).toLocaleString() : '-'
            ])

            const csvContent = [
                headers.map(csvCell).join(','),
                ...rows.map(row => row.map(csvCell).join(','))
            ].join('\n')

            // BOM so Excel reads it as UTF-8 (accented names arrive intact).
            downloadBlob(
                new Blob(['\ufeff' + csvContent], { type: 'text/csv;charset=utf-8;' }),
                `${eventTitle.replace(/[^a-z0-9]/gi, '_').toLowerCase()}_attendees.csv`,
            )

            toast({ title: 'Export ready', description: `${rows.length} attendee${rows.length === 1 ? '' : 's'} exported.` })
        } catch {
            toast({ title: 'Export failed', description: 'Could not load all attendees.', variant: 'destructive' })
        } finally {
            setExporting(null)
        }
    }

    const downloadPDF = async () => {
        if (exporting) return
        setExporting('pdf')
        try {
            const rowsSource = await fetchAllForExport()

            const doc = new jsPDF()

            doc.setFontSize(18)
            doc.text(eventTitle, 14, 20)

            doc.setFontSize(10)
            doc.text(`Date: ${eventDate}`, 14, 30)
            doc.text(`Venue: ${eventVenue}`, 14, 35)
            // Count the rows actually in this file. Printing `total` here while
            // listing one page made the header contradict the table.
            doc.text(`Attendees in this export: ${rowsSource.length}`, 14, 40)

            const pdfAnswerColumns = personAnswerColumns(rowsSource)
            const tableColumn = ["Ticket #", "Name", "Tier", ...pdfAnswerColumns.map(c => c.label), "Promo", "Status", "Email"]
            const tableRows = rowsSource.map(attendee => [
                attendee.ticket_number || attendee.id.slice(0, 8),
                attendee.user?.display_name || attendee.guest_info?.name || 'Guest',
                attendee.tier?.name || 'General',
                ...pdfAnswerColumns.map(c => personAnswerText(attendee, c.id) || '-'),
                attendee.promo_code?.code || '-',
                attendee.status,
                attendee.user?.email || attendee.guest_info?.email || '-'
            ])

            autoTable(doc, {
                head: [tableColumn],
                body: tableRows,
                startY: 45,
                theme: 'striped',
                headStyles: { fillColor: [66, 66, 66] }
            })

            doc.save(`${eventTitle.replace(/[^a-z0-9]/gi, '_').toLowerCase()}_attendees.pdf`)
            toast({ title: 'Export ready', description: `${tableRows.length} attendee${tableRows.length === 1 ? '' : 's'} exported.` })
        } catch {
            toast({ title: 'Export failed', description: 'Could not load all attendees.', variant: 'destructive' })
        } finally {
            setExporting(null)
        }
    }

    return (
        <div className="space-y-4">
            {failures.length > 0 && (
                <div className="rounded-xl border border-destructive/30 bg-destructive/5 p-4">
                    <div className="flex items-start gap-2.5">
                        <MailWarning className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
                        <div className="min-w-0 flex-1">
                            <p className="text-sm font-semibold">
                                {failures.length} {failures.length === 1 ? 'buyer' : 'buyers'} never received their ticket
                            </p>
                            <p className="mt-0.5 text-xs text-muted-foreground">
                                Their email address rejected the delivery. Fix the address and we&apos;ll resend.
                            </p>
                            <ul className="mt-3 space-y-1.5">
                                {failures.map(f => (
                                    <li key={f.ticket_id} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
                                        <span className="font-medium">{f.buyer_name || 'Guest'}</span>
                                        <span className="break-all text-muted-foreground line-through">{f.recipient}</span>
                                        <button
                                            type="button"
                                            className="font-medium text-destructive underline underline-offset-2 hover:no-underline"
                                            onClick={() => {
                                                setNewEmail('')
                                                setFixReason('')
                                                setFixEmailFor({
                                                    attendee: { id: f.ticket_id, guest_info: { name: f.buyer_name || '', email: f.recipient } } as Attendee,
                                                    name: f.buyer_name || 'Guest',
                                                })
                                            }}
                                        >
                                            Fix &amp; resend
                                        </button>
                                        <button
                                            type="button"
                                            className="font-medium underline underline-offset-2 hover:no-underline disabled:opacity-50"
                                            disabled={resendingId === f.ticket_id}
                                            onClick={() => handleResend(f.ticket_id)}
                                        >
                                            {resendingId === f.ticket_id ? 'Resending…' : 'Just resend'}
                                        </button>
                                    </li>
                                ))}
                            </ul>
                        </div>
                    </div>
                </div>
            )}

            {/* Stats */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div className="rounded-xl border bg-card p-4">
                    <p className="text-xs text-muted-foreground flex items-center gap-1.5"><Users className="h-3.5 w-3.5" /> Attendees</p>
                    <p className="text-2xl font-bold mt-1">{stats?.attendees ?? '—'}</p>
                </div>
                <div className="rounded-xl border bg-card p-4">
                    <p className="text-xs text-muted-foreground flex items-center gap-1.5"><CheckCircle2 className="h-3.5 w-3.5" /> Checked in</p>
                    <p className="text-2xl font-bold mt-1">
                        {stats ? `${stats.checkedIn} / ${stats.attendees}` : '—'}
                    </p>
                </div>
                {/* Renamed from "Net sales". It was only net of REFUNDS, with
                    every fee still in it, so it read as take-home pay and was
                    not. The tile beside it is the one that is. */}
                <div className="rounded-xl border bg-card p-4">
                    <p className="text-xs text-muted-foreground">Sales <span className="opacity-60">(after refunds)</span></p>
                    <p className="text-2xl font-bold mt-1">{stats ? `₱${stats.revenue.toLocaleString()}` : '—'}</p>
                </div>
                <div className="rounded-xl border bg-card p-4 col-span-2 sm:col-span-1">
                    <p className="text-xs text-muted-foreground">Net earnings <span className="opacity-60">(after fees)</span></p>
                    <p className="text-2xl font-bold mt-1">
                        {stats?.earnings ? `₱${stats.earnings.net.toLocaleString()}` : '—'}
                    </p>
                    {stats?.earnings && stats.earnings.gross > 0 && (
                        <p className="text-[11px] text-muted-foreground mt-1">
                            −₱{stats.earnings.fees.toLocaleString()} fees
                            {' '}({((stats.earnings.fees / stats.earnings.gross) * 100).toFixed(1)}%)
                        </p>
                    )}
                    {stats?.earnings && stats.earnings.cash > 0 && (
                        <p className="text-[11px] text-muted-foreground mt-0.5">
                            incl. ₱{stats.earnings.cash.toLocaleString()} cash at the door
                        </p>
                    )}
                    {stats?.earnings && stats.earnings.estimated > 0 && (
                        <p className="text-[11px] text-amber-600 dark:text-amber-500 mt-0.5">
                            ₱{stats.earnings.estimated.toLocaleString()} estimated
                        </p>
                    )}
                </div>
            </div>

            {/* ── Sales by ticket type ──
                The check-in tab answers "who walked in". This answers "what sold",
                which is the question an organizer asks while the event is still on
                sale. Sold counts valid + used tickets — the same set as the
                Attendees stat above — so these rows always add up to it. */}
            {tierSales && tierSales.length > 0 && (
                <div className="rounded-xl border bg-card p-4">
                    <div className="flex items-baseline justify-between gap-3">
                        <p className="text-sm font-semibold">Sales by ticket type</p>
                        <p className="text-xs text-muted-foreground">
                            {tierSoldTotal.toLocaleString()} sold
                        </p>
                    </div>
                    <div className="mt-3 space-y-3">
                        {tierSales.map((t) => {
                            const share = tierSoldTotal > 0 ? (t.sold / tierSoldTotal) * 100 : 0
                            // Sell-through only means something when the tier has a
                            // declared allocation; flat-price/legacy rows have none.
                            const sellThrough = t.capacity && t.capacity > 0
                                ? Math.min(100, (t.sold / t.capacity) * 100)
                                : null
                            return (
                                <div key={t.tierId ?? t.name} className="space-y-1.5">
                                    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                                        <div className="flex items-baseline gap-2 min-w-0">
                                            <span className="font-medium truncate">{t.name}</span>
                                            {t.price !== null && (
                                                <span className="text-xs text-muted-foreground shrink-0">
                                                    ₱{t.price.toLocaleString()}
                                                </span>
                                            )}
                                            {t.refunded > 0 && (
                                                <Badge variant="outline" className="text-[10px] shrink-0">
                                                    {t.refunded} refunded
                                                </Badge>
                                            )}
                                        </div>
                                        <div className="flex items-baseline gap-3 tabular-nums shrink-0">
                                            <span className="font-semibold">
                                                {t.sold.toLocaleString()}
                                                {t.capacity ? <span className="font-normal text-muted-foreground"> / {t.capacity.toLocaleString()}</span> : null}
                                            </span>
                                            <span className="text-xs text-muted-foreground w-20 text-right">
                                                ₱{Math.round(t.revenue).toLocaleString()}
                                            </span>
                                        </div>
                                    </div>
                                    <Progress value={sellThrough ?? share} className="h-1.5" />
                                    <p className="text-[11px] text-muted-foreground">
                                        {sellThrough !== null
                                            ? `${Math.round(sellThrough)}% of allocation`
                                            : `${Math.round(share)}% of tickets sold`}
                                        {t.checkedIn > 0 && ` · ${t.checkedIn.toLocaleString()} checked in`}
                                    </p>
                                </div>
                            )
                        })}
                    </div>
                </div>
            )}

            {/* ── Filter bar ── */}
            <div className="space-y-3">
                <div className="flex flex-wrap items-center gap-2">
                    {/* Status pills (lifecycle axis) */}
                    <div className="flex items-center gap-1.5">
                        {([
                            { key: 'all', label: 'All' },
                            { key: 'active', label: 'Active' },
                            { key: 'refunded', label: 'Refunded' },
                        ] as const).map((t) => (
                            <button
                                key={t.key}
                                type="button"
                                onClick={() => { setStatusFilter(t.key); setPage(1) }}
                                className={cn(
                                    'rounded-full border px-3.5 py-1.5 text-sm font-medium transition-colors',
                                    statusFilter === t.key
                                        ? 'border-primary bg-primary text-primary-foreground'
                                        : 'border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground'
                                )}
                            >
                                {t.label}
                            </button>
                        ))}
                    </div>

                    {/* Search */}
                    <div className="relative w-full sm:w-64">
                        <Search className="absolute left-2 top-2.5 h-4 w-4 text-muted-foreground" />
                        <Input
                            placeholder="Search name, email, ticket #..."
                            value={search}
                            onChange={(e) => { setSearch(e.target.value); setPage(1) }}
                            className="pl-8"
                        />
                    </div>

                    {/* Payment method — visible on the bar (drives the refund workflow:
                        isolate e.g. QRPH/GCash purchases, then bulk-refund the set). */}
                    <Select value={paymentFilter} onValueChange={(v) => { setPaymentFilter(v); setPage(1) }}>
                        <SelectTrigger className={cn('h-9 w-[150px]', paymentFilter !== 'all' && 'border-primary text-primary')}>
                            <SelectValue placeholder="All payments" />
                        </SelectTrigger>
                        <SelectContent>
                            <SelectItem value="all">All payments</SelectItem>
                            {paymentMethods.map((m) => <SelectItem key={m} value={m}>{m === 'UNKNOWN' ? 'Unknown' : getPaymentMethodLabel(m)}</SelectItem>)}
                        </SelectContent>
                    </Select>

                    {/* Promo code — only rendered when this event actually has
                        redemptions. Most events have none, and a permanent "All
                        promo codes" control on every attendee list would be one
                        more thing to read past for no benefit. */}
                    {promoCodes.length > 0 && (
                        <Select value={promoFilter} onValueChange={(v) => { setPromoFilter(v); setPage(1) }}>
                            <SelectTrigger className={cn('h-9 w-[170px]', promoFilter !== 'all' && 'border-primary text-primary')}>
                                <SelectValue placeholder="All promo codes" />
                            </SelectTrigger>
                            <SelectContent>
                                <SelectItem value="all">All promo codes</SelectItem>
                                <SelectItem value="any">Any promo code</SelectItem>
                                {promoCodes.map((c) => (
                                    <SelectItem key={c.id} value={c.id}>
                                        <span className="font-mono">{c.code}</span>
                                        <span className="text-muted-foreground"> · {c.orders}</span>
                                    </SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                    )}

                    {/* Filters popover (tier / check-in / date / sort) */}
                    <Popover>
                        <PopoverTrigger asChild>
                            <Button variant="outline" size="sm" className="gap-2">
                                <SlidersHorizontal className="h-4 w-4" />
                                Filters
                                {popoverActiveCount > 0 && (
                                    <Badge variant="secondary" className="ml-0.5 h-5 min-w-5 justify-center px-1.5">{popoverActiveCount}</Badge>
                                )}
                            </Button>
                        </PopoverTrigger>
                        <PopoverContent align="start" className="w-80 space-y-4">
                            <div className="space-y-1.5">
                                <label className="text-xs font-medium text-muted-foreground">Ticket type</label>
                                <Select value={tierFilter} onValueChange={(v) => { setTierFilter(v); setPage(1) }}>
                                    <SelectTrigger><SelectValue /></SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value="all">All ticket types</SelectItem>
                                        {tiers.map((t) => <SelectItem key={t.id} value={t.id}>{t.name}</SelectItem>)}
                                    </SelectContent>
                                </Select>
                            </div>
                            <div className="space-y-1.5">
                                <label className="text-xs font-medium text-muted-foreground">Check-in</label>
                                <Select value={checkinFilter} onValueChange={(v) => { setCheckinFilter(v as 'any' | 'in' | 'out'); setPage(1) }}>
                                    <SelectTrigger><SelectValue /></SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value="any">Any</SelectItem>
                                        <SelectItem value="in">Checked in</SelectItem>
                                        <SelectItem value="out">Not checked in</SelectItem>
                                    </SelectContent>
                                </Select>
                            </div>
                            <div className="space-y-1.5">
                                <label className="text-xs font-medium text-muted-foreground">Purchased between</label>
                                <div className="flex items-center gap-2">
                                    <Input type="date" value={dateFrom} onChange={(e) => { setDateFrom(e.target.value); setPage(1) }} className="h-9" />
                                    <span className="text-muted-foreground text-xs">to</span>
                                    <Input type="date" value={dateTo} onChange={(e) => { setDateTo(e.target.value); setPage(1) }} className="h-9" />
                                </div>
                            </div>
                            <div className="space-y-1.5">
                                <label className="text-xs font-medium text-muted-foreground">Sort by</label>
                                <Select value={sort} onValueChange={(v) => { setSort(v as 'newest' | 'oldest' | 'checkin'); setPage(1) }}>
                                    <SelectTrigger><SelectValue /></SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value="newest">Newest first</SelectItem>
                                        <SelectItem value="oldest">Oldest first</SelectItem>
                                        <SelectItem value="checkin">Recently checked in</SelectItem>
                                    </SelectContent>
                                </Select>
                            </div>
                            {popoverActiveCount > 0 && (
                                <Button variant="ghost" size="sm" className="w-full" onClick={clearAllFilters}>Clear all filters</Button>
                            )}
                        </PopoverContent>
                    </Popover>

                    {/* Right-side actions */}
                    <div className="ml-auto flex items-center gap-2 flex-wrap">
                        {selectedAttendees.size > 0 && (
                            <>
                                {allSelectedAreFree ? (
                                    /* Free orders have nothing to refund. Offering Refund
                                       here sent organizers into a failure they could not
                                       act on — this is the action that actually applies. */
                                    <Button
                                        variant="destructive"
                                        size="sm"
                                        onClick={() => setRemoveModalOpen(true)}
                                    >
                                        <Trash2 className="w-4 h-4 mr-2" />
                                        Remove ({selectedAttendees.size})
                                    </Button>
                                ) : (
                                    <Button
                                        variant="destructive"
                                        size="sm"
                                        onClick={() => {
                                            const selected = attendees.filter(a => selectedAttendees.has(a.id))
                                            initiateRefund(selected)
                                        }}
                                    >
                                        <RefreshCw className="w-4 h-4 mr-2" />
                                        Refund ({selectedAttendees.size})
                                    </Button>
                                )}
                                <TicketPrintModal
                                    attendees={selectedAttendeesData}
                                    eventTitle={eventTitle}
                                    eventDate={eventDate}
                                    eventVenue={eventVenue}
                                />
                            </>
                        )}

                        <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                                <Button variant="outline" size="sm">
                                    <Download className="w-4 h-4 mr-2" />
                                    Export
                                </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent>
                                <DropdownMenuItem onClick={downloadCSV} disabled={exporting !== null}>
                                    {exporting === 'csv'
                                        ? <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                                        : <FileText className="w-4 h-4 mr-2" />}
                                    Export as CSV
                                </DropdownMenuItem>
                                <DropdownMenuItem onClick={downloadPDF} disabled={exporting !== null}>
                                    {exporting === 'pdf'
                                        ? <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                                        : <Sheet className="w-4 h-4 mr-2" />}
                                    Export as PDF
                                </DropdownMenuItem>
                            </DropdownMenuContent>
                        </DropdownMenu>

                        <Button
                            variant="outline"
                            size="sm"
                            onClick={() => {
                                const fetchData = async () => {
                                    setLoading(true)
                                    try {
                                        const result = await getEventAttendees(eventId, filters)
                                        setAttendees(result.attendees)
                                        setTotal(result.total)
                                        toast({ title: "Refreshed", description: "Attendee list updated" })
                                    } catch (error) {
                                        console.error("Failed to fetch attendees", error)
                                        toast({ title: "Error", description: "Failed to refresh", variant: "destructive" })
                                    } finally {
                                        setLoading(false)
                                    }
                                }
                                fetchData()
                            }}
                            disabled={loading}
                        >
                            <RefreshCw className={`w-4 h-4 mr-2 ${loading ? 'animate-spin' : ''}`} />
                            Refresh
                        </Button>
                        <div className="text-sm text-muted-foreground whitespace-nowrap">
                            Total: <span className="font-medium text-foreground">{total}</span>
                        </div>
                    </div>
                </div>

                {/* Active-filter chips */}
                {(statusFilter !== 'all' || checkinFilter !== 'any' || tierFilter !== 'all' || paymentFilter !== 'all' || promoFilter !== 'all' || dateFrom || dateTo || sort !== 'newest' || debouncedSearch) && (
                    <div className="flex flex-wrap items-center gap-2">
                        <span className="text-xs font-medium text-muted-foreground">Filters:</span>
                        {debouncedSearch && <FilterChip label={`Search: "${debouncedSearch}"`} onClear={() => setSearch('')} />}
                        {statusFilter !== 'all' && <FilterChip label={statusFilter === 'active' ? 'Active' : 'Refunded'} onClear={() => setStatusFilter('all')} />}
                        {checkinFilter !== 'any' && <FilterChip label={checkinFilter === 'in' ? 'Checked in' : 'Not checked in'} onClear={() => setCheckinFilter('any')} />}
                        {tierFilter !== 'all' && <FilterChip label={tiers.find(t => t.id === tierFilter)?.name || 'Ticket type'} onClear={() => setTierFilter('all')} />}
                        {paymentFilter !== 'all' && <FilterChip label={paymentFilter === 'UNKNOWN' ? 'Unknown payment' : getPaymentMethodLabel(paymentFilter)} onClear={() => setPaymentFilter('all')} />}
                        {promoFilter !== 'all' && <FilterChip label={promoFilter === 'any' ? 'Any promo code' : (promoCodes.find(c => c.id === promoFilter)?.code || 'Promo code')} onClear={() => setPromoFilter('all')} />}
                        {(dateFrom || dateTo) && <FilterChip label={`${dateFrom || '…'} → ${dateTo || '…'}`} onClear={() => { setDateFrom(''); setDateTo('') }} />}
                        {sort !== 'newest' && <FilterChip label={sort === 'oldest' ? 'Oldest first' : 'Recently checked in'} onClear={() => setSort('newest')} />}
                        <button type="button" onClick={clearAllFilters} className="text-xs font-medium text-primary hover:underline">Clear all</button>
                    </div>
                )}
            </div>

            <div className="rounded-md border">
                <Table>
                    <TableHeader>
                        <TableRow>
                            <TableHead className="w-12">
                                <Checkbox
                                    checked={selectedAttendees.size === attendees.length && attendees.length > 0}
                                    onCheckedChange={toggleSelectAll}
                                />
                            </TableHead>
                            <TableHead>Attendee</TableHead>
                            <TableHead>Dates</TableHead>
                            <TableHead>Ticket Type</TableHead>
                            <TableHead>Seat</TableHead>
                            {answerColumns.map(c => <TableHead key={c.id}>{c.label}</TableHead>)}
                            <TableHead>Payment</TableHead>
                            <TableHead>Status</TableHead>
                            <TableHead>Check-in</TableHead>
                            <TableHead className="text-right">Actions</TableHead>
                        </TableRow>
                    </TableHeader>
                    <TableBody>
                        {loading ? (
                            <TableRow>
                                <TableCell colSpan={9 + answerColumns.length} className="h-24 text-center text-muted-foreground animate-pulse">
                                    Loading attendees...
                                </TableCell>
                            </TableRow>
                        ) : attendees.length === 0 ? (
                            <TableRow>
                                <TableCell colSpan={9 + answerColumns.length} className="h-24 text-center">
                                    No attendees found.
                                </TableCell>
                            </TableRow>
                        ) : (
                            attendees.map((attendee) => {
                                const name = attendee.user?.display_name || attendee.guest_info?.name || 'Guest'
                                const email = attendee.user?.email || attendee.guest_info?.email || 'No email'
                                const isGuest = !attendee.user

                                return (
                                    <TableRow key={attendee.id}>
                                        <TableCell>
                                            <Checkbox
                                                checked={selectedAttendees.has(attendee.id)}
                                                onCheckedChange={() => toggleSelect(attendee.id)}
                                            />
                                        </TableCell>
                                        <TableCell>
                                            <div className="flex flex-col">
                                                <span className="font-medium">{name}</span>
                                                <span className="text-xs text-muted-foreground">{email}</span>
                                                {attendee.ticket_number && (
                                                    <span className="text-[10px] font-mono text-muted-foreground">{attendee.ticket_number}</span>
                                                )}
                                                {isGuest && <Badge variant="outline" className="w-fit mt-1 text-[10px]">Guest Checkout</Badge>}
                                            </div>
                                        </TableCell>
                                        <TableCell className="text-sm">
                                            {format(new Date(attendee.created_at), 'MMM d, yyyy h:mm a')}
                                        </TableCell>
                                        <TableCell>
                                            <Badge variant="secondary">{attendee.tier?.name || 'General Admission'}</Badge>
                                            <div className="text-xs text-muted-foreground mt-1">
                                                ₱{attendee.amount_paid.toLocaleString()}
                                            </div>
                                            {attendee.promo_code && (
                                                <Badge
                                                    variant="outline"
                                                    className="w-fit mt-1 text-[10px] font-mono gap-1"
                                                    title={`Promo code ${attendee.promo_code.code}${discountLabel(attendee.promo_code) ? ` — ${discountLabel(attendee.promo_code)}` : ''}`}
                                                >
                                                    <TicketPercent className="h-3 w-3" />
                                                    {attendee.promo_code.code}
                                                </Badge>
                                            )}
                                        </TableCell>
                                        <TableCell className="text-sm">
                                            {seatLine(attendee.seat_info)
                                                ? <span className="flex items-center gap-1"><Armchair className="h-3.5 w-3.5 text-muted-foreground" />{seatLine(attendee.seat_info)}</span>
                                                : <span className="text-muted-foreground">—</span>}
                                        </TableCell>
                                        {answerColumns.map(c => {
                                            const text = personAnswerText(attendee, c.id)
                                            return (
                                                <TableCell key={c.id} className="text-sm">
                                                    {text ? <span className="font-medium">{text}</span> : <span className="text-muted-foreground">—</span>}
                                                </TableCell>
                                            )
                                        })}
                                        <TableCell>
                                            <div className="flex flex-col gap-1">
                                                <span className="font-medium text-sm">
                                                    {getPaymentMethodLabel(attendee.payment_method)}
                                                </span>
                                                {attendee.payment_status && attendee.payment_status !== 'completed' && (
                                                    <span className="text-[10px] text-muted-foreground capitalize">
                                                        {attendee.payment_status}
                                                    </span>
                                                )}
                                            </div>
                                        </TableCell>
                                        <TableCell>
                                            <StatusBadge status={attendee.status} />
                                            {attendee.refunded_amount ? (
                                                <div className="text-[10px] text-orange-600 font-medium mt-1">
                                                    -₱{attendee.refunded_amount.toLocaleString()}
                                                </div>
                                            ) : null}
                                        </TableCell>
                                        <TableCell className="text-sm">
                                            {attendee.checked_in_at ? (
                                                <span className="flex items-center gap-1 text-green-600">
                                                    <CheckCircle2 className="h-3.5 w-3.5" />
                                                    {format(new Date(attendee.checked_in_at), 'MMM d, h:mm a')}
                                                </span>
                                            ) : (
                                                <span className="text-xs text-muted-foreground">Not yet</span>
                                            )}
                                        </TableCell>
                                        <TableCell className="text-right">
                                            {/*
                                              * modal={false} is load-bearing, not cosmetic.
                                              *
                                              * Radix DropdownMenu is modal by default, and both it
                                              * and Dialog manage `pointer-events: none` on <body>.
                                              * Opening a dialog from a menu ITEM unmounts the menu
                                              * while the dialog mounts, and the two cleanups race —
                                              * when the menu's loses, the body keeps pointer-events
                                              * none after the dialog closes and the whole dashboard
                                              * goes dead until a reload.
                                              *
                                              * This has been latent on every dialog opened from this
                                              * menu. It only became visible with "See email sent"
                                              * because that one is read-only: Fix-email and the
                                              * answers dialog both call revalidatePath, and the
                                              * re-render was quietly papering over the stuck body.
                                              *
                                              * Non-modal means the menu no longer touches body
                                              * pointer-events at all. It still closes on outside
                                              * click and on Escape.
                                              */}
                                            <DropdownMenu modal={false}>
                                                <DropdownMenuTrigger asChild>
                                                    <Button variant="ghost" className="h-8 w-8 p-0">
                                                        <span className="sr-only">Open menu</span>
                                                        <MoreHorizontal className="h-4 w-4" />
                                                    </Button>
                                                </DropdownMenuTrigger>
                                                <DropdownMenuContent align="end">
                                                    <DropdownMenuLabel>Actions</DropdownMenuLabel>
                                                    <DropdownMenuItem
                                                        onClick={() => {
                                                            navigator.clipboard.writeText(attendee.id)
                                                            toast({ title: 'Ticket ID Copied' })
                                                        }}
                                                    >
                                                        Copy Ticket ID
                                                    </DropdownMenuItem>
                                                    {/* The hosted ticket page the buyer already got by
                                                        email. Useful when they deleted it, or it went
                                                        to a dead address and the organizer needs to
                                                        hand the ticket over another way.

                                                        ORDER-scoped: /t/<token> renders every ticket in
                                                        the order, so copying from two rows of the same
                                                        booking gives the same link and shows the whole
                                                        booking. The toast says so, because handing a
                                                        group's link to one attendee is otherwise a
                                                        surprise.

                                                        Hidden with no token: box office, offline and
                                                        kiosk sales have no purchase intent, so there is
                                                        no hosted page to point at. A menu item that
                                                        copies "undefined" is worse than no menu item. */}
                                                    {attendee.order_token && (
                                                        <DropdownMenuItem
                                                            onClick={() => {
                                                                const url = `${publicBaseUrl || window.location.origin}/t/${attendee.order_token}`
                                                                navigator.clipboard.writeText(url).then(
                                                                    () => toast({
                                                                        title: 'Ticket link copied',
                                                                        description: attendee.order_quantity > 1
                                                                            ? `Opens all ${attendee.order_quantity} tickets in this booking.`
                                                                            : url,
                                                                    }),
                                                                    // Clipboard is blocked outside a secure
                                                                    // context and in some in-app browsers.
                                                                    () => toast({ title: 'Copy this ticket link', description: url }),
                                                                )
                                                            }}
                                                        >
                                                            <LinkIcon className="w-4 h-4 mr-2" />
                                                            Copy ticket link
                                                        </DropdownMenuItem>
                                                    )}
                                                    {attendee.registration_id && (
                                                        <DropdownMenuItem onClick={() => openAnswers(attendee, name)}>
                                                            <ClipboardList className="w-4 h-4 mr-2" />
                                                            View answers
                                                        </DropdownMenuItem>
                                                    )}
                                                    <DropdownMenuItem onClick={() => openEmailLog(attendee, name)}>
                                                        <Mail className="w-4 h-4 mr-2" />
                                                        See email sent
                                                    </DropdownMenuItem>
                                                    <DropdownMenuItem
                                                        onClick={() => handleResend(attendee.id)}
                                                        disabled={resendingId === attendee.id}
                                                    >
                                                        {resendingId === attendee.id
                                                            ? <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                                                            : <Send className="w-4 h-4 mr-2" />}
                                                        Resend email
                                                    </DropdownMenuItem>
                                                    <DropdownMenuItem onClick={() => openFixEmail(attendee, name)}>
                                                        <MailWarning className="w-4 h-4 mr-2" />
                                                        Fix email &amp; resend
                                                    </DropdownMenuItem>
                                                    <DropdownMenuSeparator />
                                                    {['valid', 'paid', 'checked_in'].includes(attendee.status) && (
                                                        <DropdownMenuItem
                                                            className="text-destructive focus:text-destructive"
                                                            onClick={() => initiateRefund([attendee])}
                                                        >
                                                            Refund Ticket / Order
                                                        </DropdownMenuItem>
                                                    )}
                                                </DropdownMenuContent>
                                            </DropdownMenu>
                                        </TableCell>
                                    </TableRow>
                                )
                            })
                        )}
                    </TableBody>
                </Table>
            </div>

            {/* Pagination Controls */}
            {totalPages > 1 && (
                <div className="flex items-center justify-between py-2">
                    <Button
                        variant="outline"
                        size="sm"
                        onClick={() => setPage(p => Math.max(1, p - 1))}
                        disabled={page === 1 || loading}
                    >
                        Previous
                    </Button>
                    <span className="text-sm text-muted-foreground">Page {page} of {totalPages}</span>
                    <Button
                        variant="outline"
                        size="sm"
                        onClick={() => setPage(p => Math.min(totalPages, p + 1))}
                        disabled={page === totalPages || loading}
                    >
                        Next
                    </Button>
                </div>
            )}

            {/* Refund Confirmation Modal */}
            {/* Remove free/test orders */}
            <AlertDialog open={removeModalOpen} onOpenChange={setRemoveModalOpen}>
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>
                            Remove {selectedFreeIntentIds.length} order{selectedFreeIntentIds.length === 1 ? '' : 's'}?
                        </AlertDialogTitle>
                        <AlertDialogDescription asChild>
                            <div className="space-y-3 text-sm">
                                <p>
                                    This deletes the order, its tickets and its registration answers.
                                    It cannot be undone, and the ticket holder is not notified.
                                </p>
                                {/* Name them. On a genuinely free event every attendee is a
                                    ₱0 order, so this same button clears real people — seeing
                                    who is about to go is the difference between tidying up a
                                    test and quietly deleting a guest list. */}
                                <div className="rounded-md border bg-muted/40 px-3 py-2 max-h-40 overflow-y-auto">
                                    <ul className="space-y-1">
                                        {selectedAttendeesData.slice(0, 12).map(a => (
                                            <li key={a.id} className="truncate text-xs">
                                                {a.guest_info?.name || a.user?.display_name || 'Guest'}
                                                <span className="text-muted-foreground">
                                                    {' — '}{a.guest_info?.email || a.user?.email || 'no email'}
                                                </span>
                                            </li>
                                        ))}
                                    </ul>
                                    {selectedAttendeesData.length > 12 && (
                                        <p className="text-xs text-muted-foreground mt-1.5">
                                            + {selectedAttendeesData.length - 12} more
                                        </p>
                                    )}
                                </div>
                                <p className="text-muted-foreground">
                                    Your ticket counts will drop to match. Only free orders with no
                                    payment record and no check-in can be removed — anything else in
                                    your selection is kept and named afterwards.
                                </p>
                            </div>
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel disabled={isRemoving}>Cancel</AlertDialogCancel>
                        <AlertDialogAction
                            onClick={(e) => { e.preventDefault(); processRemove() }}
                            disabled={isRemoving}
                            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                        >
                            {isRemoving
                                ? <><Loader2 className="w-4 h-4 mr-2 animate-spin" />Removing…</>
                                : <><Trash2 className="w-4 h-4 mr-2" />Remove</>}
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>

            <AlertDialog open={refundModalOpen} onOpenChange={setRefundModalOpen}>
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>Review Refund Request</AlertDialogTitle>
                        <AlertDialogDescription className="space-y-4">
                            <div className="bg-amber-50 dark:bg-amber-900/20 p-4 rounded-md border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-200">
                                <p className="font-semibold flex items-center gap-2">
                                    <AlertCircle className="w-4 h-4" />
                                    Warning: Refunds Entire Order
                                </p>
                                <p className="mt-2 text-sm">
                                    You are about to refund <span className="font-bold">{refundDetails.orderCount} order(s)</span> associated with the selected tickets.
                                    This will invalidate ALL tickets in these orders, even if not selected.
                                </p>
                            </div>

                            <div className="space-y-2 text-sm">
                                <div className="flex justify-between">
                                    <span>Selected Tickets:</span>
                                    <span className="font-medium">{ticketsToRefund.length}</span>
                                </div>
                                <div className="flex justify-between">
                                    <span>Orders Affected:</span>
                                    <span className="font-medium">{refundDetails.orderCount}</span>
                                </div>
                                <div className="flex justify-between border-t pt-2 mt-2">
                                    <span>Refunded to Customers:</span>
                                    <span className="font-bold text-destructive">₱{refundDetails.totalRefund.toLocaleString()}</span>
                                </div>
                            </div>

                            {refundDetails.qrphCount > 0 && (
                                <div className="rounded-md border border-orange-300 bg-orange-50 dark:bg-orange-900/20 p-3 text-sm text-orange-800 dark:text-orange-200">
                                    <span className="font-semibold">{refundDetails.qrphCount} QRPH order{refundDetails.qrphCount === 1 ? '' : 's'} will be skipped.</span> QRPH can’t be reversed automatically — refund {refundDetails.qrphCount === 1 ? 'it' : 'them'} from <span className="font-medium">Payouts</span> as a GCash/bank transfer.
                                </div>
                            )}

                            <p className="text-xs text-muted-foreground mt-4">
                                The full order amount is returned to the customer and deducted from your
                                wallet balance. HangHut&apos;s service fee is non-refundable.
                            </p>
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel disabled={isRefunding}>Cancel</AlertDialogCancel>
                        <AlertDialogAction
                            onClick={(e) => { e.preventDefault(); processRefunds(); }}
                            disabled={isRefunding}
                            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                        >
                            {isRefunding ? 'Processing...' : 'Confirm Refund'}
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>

            {/* Insufficient Balance / Error Modal */}
            <AlertDialog open={refundErrorModalOpen} onOpenChange={setRefundErrorModalOpen}>
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle className="text-destructive flex items-center gap-2">
                            <AlertCircle className="h-5 w-5" />
                            Refund Failed: Insufficient Balance
                        </AlertDialogTitle>
                        <AlertDialogDescription>
                            We could not process this refund because your wallet balance is too low to cover the refund amount.
                            <br /><br />
                            Please contact support to top up your balance or resolve this issue.
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel>Close</AlertDialogCancel>
                        <Button asChild>
                            <a href="mailto:support@hanghut.com?subject=Insufficient Balance for Refund">
                                Contact Support
                            </a>
                        </Button>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>

            {/* Registration answers */}
            <Dialog open={answersOpen} onOpenChange={setAnswersOpen}>
                <DialogContent className="max-w-lg">
                    <DialogHeader>
                        <DialogTitle>Registration answers{answersName ? ` — ${answersName}` : ''}</DialogTitle>
                    </DialogHeader>
                    {answersLoading ? (
                        <div className="flex items-center justify-center py-10 text-muted-foreground">
                            <Loader2 className="h-5 w-5 animate-spin" />
                        </div>
                    ) : answers.length === 0 ? (
                        <p className="py-6 text-center text-sm text-muted-foreground">No answers recorded.</p>
                    ) : (
                        <div className="space-y-4 max-h-[60vh] overflow-y-auto">
                            {answers.map((a, i) => (
                                <div key={i}>
                                    <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">{a.label}</p>
                                    <p className="mt-0.5 text-sm whitespace-pre-wrap">{a.answer}</p>
                                </div>
                            ))}
                        </div>
                    )}
                </DialogContent>
            </Dialog>

            {/* Fix a mistyped checkout email. */}
            <Dialog open={!!fixEmailFor} onOpenChange={(o) => !o && setFixEmailFor(null)}>
                <DialogContent className="sm:max-w-md">
                    <DialogHeader>
                        <DialogTitle>Fix email &amp; resend</DialogTitle>
                    </DialogHeader>

                    {fixEmailFor && (
                        <div className="space-y-4">
                            <div className="rounded-lg border border-border bg-muted/40 p-3 text-sm">
                                <p className="font-medium text-foreground">{fixEmailFor.name}</p>
                                <p className="mt-0.5 break-all text-muted-foreground">
                                    Currently going to{' '}
                                    <span className="font-medium text-foreground">
                                        {fixEmailFor.attendee.user?.email
                                            || fixEmailFor.attendee.guest_info?.email
                                            || 'no address on file'}
                                    </span>
                                </p>
                            </div>

                            <div>
                                <Label htmlFor="fix-email">Correct email address</Label>
                                <Input
                                    id="fix-email"
                                    type="email"
                                    value={newEmail}
                                    onChange={(e) => setNewEmail(e.target.value)}
                                    onKeyDown={(e) => { if (e.key === 'Enter' && newEmail.trim()) { e.preventDefault(); void submitFixEmail() } }}
                                    placeholder="name@example.com"
                                    autoComplete="off"
                                    spellCheck={false}
                                    className="mt-1.5"
                                />
                            </div>

                            <div>
                                <Label htmlFor="fix-reason">Note (optional)</Label>
                                <Input
                                    id="fix-reason"
                                    value={fixReason}
                                    onChange={(e) => setFixReason(e.target.value)}
                                    placeholder="e.g. typo at checkout, confirmed by phone"
                                    className="mt-1.5"
                                />
                            </div>

                            {/* Says plainly what this touches. An organizer changing a
                                delivery address needs to know it covers the whole order
                                and does not alter the buyer's login. */}
                            <p className="rounded-lg border border-border bg-muted/40 p-3 text-xs text-muted-foreground">
                                This updates the whole order and re-sends the tickets to the new
                                address. It does not change the buyer&rsquo;s account login, and the
                                change is recorded against your name.
                            </p>

                            <div className="flex justify-end gap-2">
                                <Button variant="outline" onClick={() => setFixEmailFor(null)} disabled={fixingEmail}>
                                    Cancel
                                </Button>
                                <Button onClick={submitFixEmail} disabled={!newEmail.trim() || fixingEmail}>
                                    {fixingEmail && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                                    Update &amp; resend
                                </Button>
                            </div>
                        </div>
                    )}
                </DialogContent>
            </Dialog>

            {/* ── What we actually sent ─────────────────────────────────── */}
            {/*
              * Radix puts `pointer-events: none` on <body> while a modal layer is
              * open and restores it during cleanup. On close it also returns focus
              * to the trigger — here a DropdownMenuItem that unmounted long ago,
              * while the element holding focus may sit inside the sandboxed iframe
              * being torn down in the same render. If that focus return throws, the
              * restore never runs and the ENTIRE dashboard stays unclickable until a
              * reload. That is the bug this guards: it only ever appeared after
              * pressing View, because that is the only path that mounts an iframe.
              *
              * onCloseAutoFocus removes the race (nothing is lost — the trigger no
              * longer exists to focus). The body check below is a deliberate safety
              * net, not a second theory: the cost of being wrong here is a dead
              * dashboard, so it is worth one defensive line.
              */}
            <Dialog open={!!emailLogFor} onOpenChange={o => { if (!o) closeEmailDialog() }}>
                <DialogContent
                    className="max-w-2xl"
                    onCloseAutoFocus={e => e.preventDefault()}
                >
                    <DialogHeader>
                        <DialogTitle>Email sent to {emailLogFor?.name}</DialogTitle>
                    </DialogHeader>

                    {emailLog === null ? (
                        <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
                            <Loader2 className="h-4 w-4 animate-spin" /> Loading…
                        </div>
                    ) : emailLog.length === 0 ? (
                        <div className="space-y-2 py-6 text-sm text-muted-foreground">
                            <p className="font-medium text-foreground">No email on record for this order.</p>
                            <p>
                                We only started keeping the provider&apos;s reference recently, so orders
                                from before that have nothing to show unless the email bounced.
                            </p>
                        </div>
                    ) : !viewingEmail ? (
                        <div className="space-y-2">
                            {emailBodyError && (
                                <p className="rounded-md bg-destructive/10 p-3 text-sm text-destructive">
                                    {emailBodyError}
                                </p>
                            )}
                            <ul className="divide-y rounded-lg border">
                                {emailLog.map((m, i) => (
                                    <li key={`${m.resend_id ?? 'none'}-${i}`} className="flex flex-wrap items-center gap-x-3 gap-y-1 p-3 text-sm">
                                        <Badge
                                            variant={m.status === 'bounced' ? 'destructive' : m.status === 'skipped' ? 'outline' : 'secondary'}
                                            className="capitalize"
                                        >
                                            {m.status ?? 'unknown'}
                                        </Badge>
                                        <span className="min-w-0 flex-1 truncate">
                                            {m.subject ?? 'Your tickets'}
                                            {m.source === 'feedback' && (
                                                <span className="ml-2 text-xs text-muted-foreground">Feedback request</span>
                                            )}
                                        </span>
                                        <span className="text-xs text-muted-foreground">
                                            {format(new Date(m.occurred_at), 'MMM d, h:mm a')}
                                        </span>
                                        {m.resend_id && (
                                            <button
                                                type="button"
                                                className="font-medium text-primary underline underline-offset-2 hover:no-underline disabled:opacity-50"
                                                disabled={loadingEmail}
                                                onClick={() => openEmailBody(m.resend_id!)}
                                            >
                                                {loadingEmail ? 'Opening…' : 'View'}
                                            </button>
                                        )}
                                    </li>
                                ))}
                            </ul>
                        </div>
                    ) : (
                        <div className="space-y-3">
                            <div className="flex items-center justify-between gap-2">
                                <div className="min-w-0">
                                    <p className="truncate text-sm font-medium">{viewingEmail.subject}</p>
                                    <p className="truncate text-xs text-muted-foreground">
                                        To {viewingEmail.to?.join(', ')} · {viewingEmail.last_event ?? 'unknown'}
                                    </p>
                                </div>
                                <Button variant="ghost" size="sm" onClick={() => setViewingEmail(null)}>
                                    Back
                                </Button>
                            </div>
                            {/* Sandboxed: an email body is untrusted-shaped content, and the
                                sandbox costs nothing. allow-same-origin is deliberately absent. */}
                            <iframe
                                title="Sent email"
                                sandbox=""
                                srcDoc={viewingEmail.html ?? `<pre>${viewingEmail.text ?? ''}</pre>`}
                                className="h-[55vh] w-full rounded-lg border bg-white"
                            />
                        </div>
                    )}
                </DialogContent>
            </Dialog>
        </div>
    )
}


function StatusBadge({ status }: { status: string }) {
    const variants: Record<string, string> = {
        valid: 'bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-400',
        paid: 'bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-400',
        completed: 'bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-400',
        refunded: 'bg-orange-100 text-orange-800 dark:bg-orange-900/30 dark:text-orange-400',
        failed: 'bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-400',
        used: 'bg-muted text-muted-foreground',
        cancelled: 'bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-400',
    }

    return (
        <span className={`px-2 py-1 rounded-full text-xs font-medium capitalize ${variants[status] || 'bg-muted text-muted-foreground'}`}>
            {status}
        </span>
    )
}

function FilterChip({ label, onClear }: { label: string; onClear: () => void }) {
    return (
        <span className="inline-flex items-center gap-1 rounded-full border border-primary/30 bg-primary/10 pl-2.5 pr-1 py-0.5 text-xs font-medium text-primary">
            {label}
            <button
                type="button"
                onClick={onClear}
                className="rounded-full p-0.5 hover:bg-primary/20 transition-colors"
                aria-label={`Remove ${label} filter`}
            >
                <X className="h-3 w-3" />
            </button>
        </span>
    )
}

/**
 * "50% off" / "₱150 off" for the promo badge's tooltip.
 *
 * Returns '' rather than a placeholder when the shape is unexpected, so the
 * caller can leave the tooltip at just the code instead of printing "NaN off".
 */
function discountLabel(promo: NonNullable<Attendee['promo_code']>): string {
    if (promo.discount_amount === null || !Number.isFinite(promo.discount_amount)) return ''
    if (promo.discount_type === 'percentage') return `${promo.discount_amount}% off`
    if (promo.discount_type === 'fixed_amount') return `₱${promo.discount_amount.toLocaleString()} off`
    return ''
}

function getPaymentMethodLabel(method: string | null) {
    if (!method || method === 'UNKNOWN') return '-'
    const map: Record<string, string> = {
        'GCASH': 'GCash',
        'PAYMAYA': 'Maya',
        'GRABPAY': 'GrabPay',
        'QRPH': 'QRPH',
        'CARDS': 'Card',
        'CARD': 'Card',
        'CREDIT_CARD': 'Card',
        'VISA': 'Visa',
        'MASTERCARD': 'Mastercard',
        'BPI': 'BPI Direct',
        'BPI_DIRECT_DEBIT': 'BPI Direct Debit',
        'UBP_DIRECT_DEBIT': 'UnionBank Direct Debit',
        'RCBC_DIRECT_DEBIT': 'RCBC Direct Debit',
        'SHOPEEPAY': 'ShopeePay',
        'FREE': 'Free',
    }
    return map[method] || method
}
