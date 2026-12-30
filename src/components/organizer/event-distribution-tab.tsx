'use client'

import { useCallback, useEffect, useMemo, useState, useTransition } from 'react'
import Link from 'next/link'
import {
    Loader2, RefreshCw, Printer, FileSpreadsheet, History, Ban, Plus, ScanLine, Ticket,
} from 'lucide-react'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import { Textarea } from '@/components/ui/textarea'
import { Checkbox } from '@/components/ui/checkbox'
import {
    Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useToast } from '@/hooks/use-toast'
import { formatInManila } from '@/lib/datetime'
import {
    getDistSummary, getDistBatchDetail, getDistHistory, createPaperBatch, voidPaperTickets,
    type DistSummary, type DistBatchDetail, type DistHistoryEntry, type PaperStatus,
} from '@/lib/distribution/actions'

const peso = (minor: number) =>
    `₱${(minor / 100).toLocaleString('en-PH', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`

const when = (iso: string | null | undefined) =>
    formatInManila(iso, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })

const newKey = () => crypto.randomUUID()

const STATUS_LABEL: Record<PaperStatus, string> = {
    inactive: 'Not sold yet',
    active: 'Sold',
    checked_in: 'Checked in',
    voided: 'Voided',
}

const STATUS_CLASS: Record<PaperStatus, string> = {
    inactive: 'bg-muted text-muted-foreground',
    active: 'bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-200',
    checked_in: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200',
    voided: 'bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-200 line-through',
}

const ACTION_LABEL: Record<string, string> = {
    create_batch: 'Created paper tickets',
    activate: 'Sold a paper ticket',
    void: 'Voided unsold tickets',
    export: 'Printed / downloaded',
}

function Tile({ label, value, hint }: { label: string; value: number | string; hint?: string }) {
    return (
        <div className="rounded-xl border border-border bg-card p-4">
            <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</p>
            <p className="mt-1 text-3xl font-bold tabular-nums">{value}</p>
            {hint && <p className="mt-1 text-xs text-muted-foreground">{hint}</p>}
        </div>
    )
}

export function EventDistributionTab({ eventId }: { eventId: string }) {
    const [loading, setLoading] = useState(true)
    const [error, setError] = useState<string | null>(null)
    const [summary, setSummary] = useState<DistSummary | null>(null)

    const load = useCallback(async () => {
        const res = await getDistSummary(eventId)
        if (res.ok) {
            setSummary(res)
            setError(null)
        } else {
            setError(res.message)
        }
        setLoading(false)
    }, [eventId])

    // Counts move while the door is selling. A light poll keeps this honest
    // without a socket; it stops when the tab is hidden.
    useEffect(() => {
        void load()
        const t = setInterval(() => {
            if (document.visibilityState === 'visible') void load()
        }, 20000)
        return () => clearInterval(t)
    }, [load])

    if (loading) {
        return (
            <div className="flex items-center justify-center py-16 text-muted-foreground">
                <Loader2 className="mr-2 h-5 w-5 animate-spin" /> Loading paper tickets…
            </div>
        )
    }
    if (error || !summary) {
        return (
            <Card>
                <CardContent className="py-10 text-center text-sm text-muted-foreground">
                    {error ?? 'Could not load paper tickets.'}
                </CardContent>
            </Card>
        )
    }

    const canManage = summary.role === 'owner' || summary.role === 'manager'
    const onlineLeft = summary.tiers.reduce((n, t) => n + t.available_online, 0)

    return (
        <div className="space-y-6">
            <div className="flex flex-wrap items-center gap-3">
                <div className="min-w-0 flex-1">
                    <h2 className="text-lg font-semibold">Paper tickets</h2>
                    <p className="text-sm text-muted-foreground">
                        Printed tickets stay asleep until your seller scans one and takes the money.
                        An asleep ticket will not get anyone in.
                    </p>
                </div>
                <Badge variant={summary.status === 'enabled' ? 'default' : 'secondary'}>
                    {summary.status === 'enabled' ? 'Selling on' : 'Selling paused'}
                </Badge>
                <Button variant="outline" size="sm" onClick={() => void load()}>
                    <RefreshCw className="mr-2 h-4 w-4" /> Refresh
                </Button>
                <Button asChild size="sm">
                    <Link href={`/box-office/${eventId}/paper`}>
                        <ScanLine className="mr-2 h-4 w-4" /> Open sell mode
                    </Link>
                </Button>
            </div>

            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                <Tile label="Available online" value={onlineLeft} hint="Spots buyers can still get on the website" />
                <Tile label="Unsold paper" value={summary.paper.inactive} hint="Printed, held for paper, not sold yet" />
                <Tile label="Paper sold" value={summary.paper.sold} hint="Seller took the money" />
                <Tile
                    label="Paper checked in"
                    value={summary.paper.checked_in}
                    hint={`Part of paper sold · ${summary.paper.voided} voided`}
                />
            </div>

            <TierTable summary={summary} />

            {canManage && <CreateBatchCard eventId={eventId} summary={summary} onDone={load} />}

            <BatchList eventId={eventId} summary={summary} canManage={canManage} onChanged={load} />
        </div>
    )
}

// ── Tier breakdown ────────────────────────────────────────────────────────────

function TierTable({ summary }: { summary: DistSummary }) {
    return (
        <Card>
            <CardHeader className="pb-3">
                <CardTitle className="text-base">Where every spot is</CardTitle>
                <CardDescription>
                    Each tier&rsquo;s total is shared. Spots held for paper cannot be bought online, so nothing
                    is sold twice.
                </CardDescription>
            </CardHeader>
            <CardContent className="overflow-x-auto">
                <table className="w-full text-sm tabular-nums">
                    <thead>
                        <tr className="border-b border-border text-left text-xs text-muted-foreground">
                            <th className="py-2 pr-3 font-medium">Tier</th>
                            <th className="py-2 pr-3 font-medium">Price</th>
                            <th className="py-2 pr-3 text-right font-medium">Total</th>
                            <th className="py-2 pr-3 text-right font-medium">Sold online + door</th>
                            <th className="py-2 pr-3 text-right font-medium">Paper sold</th>
                            <th className="py-2 pr-3 text-right font-medium">Held for paper</th>
                            <th className="py-2 pr-3 text-right font-medium">Paying right now</th>
                            <th className="py-2 text-right font-medium">Left online</th>
                        </tr>
                    </thead>
                    <tbody>
                        {summary.tiers.map((t) => (
                            <tr key={t.tier_id} className="border-b border-border/60 last:border-0">
                                <td className="py-2 pr-3 font-medium">{t.name}</td>
                                <td className="py-2 pr-3">{peso(t.price_minor)}</td>
                                <td className="py-2 pr-3 text-right">{t.total}</td>
                                <td className="py-2 pr-3 text-right">{Math.max(0, t.sold - t.paper_sold)}</td>
                                <td className="py-2 pr-3 text-right">{t.paper_sold}</td>
                                <td className="py-2 pr-3 text-right">{t.allocated}</td>
                                <td className="py-2 pr-3 text-right">{t.in_flight}</td>
                                <td className="py-2 text-right font-semibold">{t.available_online}</td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            </CardContent>
        </Card>
    )
}

// ── Create a batch ────────────────────────────────────────────────────────────

function CreateBatchCard({ eventId, summary, onDone }: { eventId: string; summary: DistSummary; onDone: () => Promise<void> }) {
    const { toast } = useToast()
    const [tierId, setTierId] = useState(summary.tiers[0]?.tier_id ?? '')
    const [qty, setQty] = useState('10')
    // One key per intended batch. It only changes after a success or when the
    // details change, so a double-click or a retry after a timeout can never
    // make two batches.
    const [requestId, setRequestId] = useState(newKey)
    const [pending, startTransition] = useTransition()

    const tier = summary.tiers.find((t) => t.tier_id === tierId)
    const n = Math.trunc(Number(qty))
    const valid = !!tier && Number.isFinite(n) && n >= 1 && n <= 500 && n <= tier.available_online
    const poolShort = valid && n > summary.pool_available

    const change = (fn: () => void) => { fn(); setRequestId(newKey()) }

    const submit = () => {
        if (!tier || !valid) return
        startTransition(async () => {
            const res = await createPaperBatch(eventId, tier.tier_id, n, requestId)
            if (res.ok) {
                toast({
                    title: `Batch ${res.batch_no} created`,
                    description: `${res.quantity} tickets, ${res.first_serial} to ${res.last_serial}. Now print them.`,
                })
                setRequestId(newKey())
                await onDone()
            } else {
                toast({ title: 'Not created', description: res.message, variant: 'destructive' })
                if (res.code !== 'UNKNOWN') setRequestId(newKey())
            }
        })
    }

    return (
        <Card>
            <CardHeader className="pb-3">
                <CardTitle className="flex items-center gap-2 text-base">
                    <Plus className="h-4 w-4" /> Make paper tickets
                </CardTitle>
                <CardDescription>
                    This holds the spots for paper right away, even before you print. Unsold ones can be
                    voided later to put them back online.
                </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
                <div className="grid gap-4 sm:grid-cols-[1fr_140px]">
                    <div className="space-y-1.5">
                        <Label>Tier</Label>
                        <Select value={tierId} onValueChange={(v) => change(() => setTierId(v))}>
                            <SelectTrigger><SelectValue placeholder="Pick a tier" /></SelectTrigger>
                            <SelectContent>
                                {summary.tiers.map((t) => (
                                    <SelectItem key={t.tier_id} value={t.tier_id}>
                                        {t.name} · {peso(t.price_minor)} · {t.available_online} left
                                    </SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                    </div>
                    <div className="space-y-1.5">
                        <Label htmlFor="paper-qty">How many</Label>
                        <Input
                            id="paper-qty" inputMode="numeric" value={qty}
                            onChange={(e) => change(() => setQty(e.target.value.replace(/[^0-9]/g, '')))}
                        />
                    </div>
                </div>

                {tier && (
                    <div className="rounded-lg border border-border bg-muted/40 px-4 py-3 text-sm">
                        {valid ? (
                            <>
                                Left online on <b>{tier.name}</b>: <b className="tabular-nums">{tier.available_online}</b>
                                {' → '}
                                <b className="tabular-nums">{tier.available_online - n}</b>.{' '}
                                {n} paper tickets will be held.
                                {poolShort && (
                                    <p className="mt-1 text-destructive">
                                        Only {summary.pool_available} free ticket slots on this event. Raise the
                                        event capacity first.
                                    </p>
                                )}
                            </>
                        ) : (
                            <span className="text-destructive">
                                Pick 1 to {Math.min(500, tier.available_online)}. Only {tier.available_online} left on
                                this tier.
                            </span>
                        )}
                    </div>
                )}

                <Button onClick={submit} disabled={!valid || poolShort || pending}>
                    {pending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                    Create {valid ? n : ''} paper tickets
                </Button>
            </CardContent>
        </Card>
    )
}

// ── Batches ───────────────────────────────────────────────────────────────────

function BatchList({
    eventId, summary, canManage, onChanged,
}: { eventId: string; summary: DistSummary; canManage: boolean; onChanged: () => Promise<void> }) {
    const [openBatch, setOpenBatch] = useState<string | null>(null)
    const [historyOpen, setHistoryOpen] = useState(false)

    return (
        <Card>
            <CardHeader className="flex flex-row items-start justify-between gap-3 pb-3">
                <div>
                    <CardTitle className="text-base">Batches</CardTitle>
                    <CardDescription>Each print run is a batch. Serials look like P1-001.</CardDescription>
                </div>
                {canManage && (
                    <Button variant="outline" size="sm" onClick={() => setHistoryOpen(true)}>
                        <History className="mr-2 h-4 w-4" /> History
                    </Button>
                )}
            </CardHeader>
            <CardContent>
                {summary.batches.length === 0 ? (
                    <p className="py-6 text-center text-sm text-muted-foreground">No paper tickets yet.</p>
                ) : (
                    <div className="overflow-x-auto">
                        <table className="w-full text-sm tabular-nums">
                            <thead>
                                <tr className="border-b border-border text-left text-xs text-muted-foreground">
                                    <th className="py-2 pr-3 font-medium">Batch</th>
                                    <th className="py-2 pr-3 font-medium">Tier</th>
                                    <th className="py-2 pr-3 text-right font-medium">Made</th>
                                    <th className="py-2 pr-3 text-right font-medium">Unsold</th>
                                    <th className="py-2 pr-3 text-right font-medium">Sold</th>
                                    <th className="py-2 pr-3 text-right font-medium">In</th>
                                    <th className="py-2 pr-3 text-right font-medium">Voided</th>
                                    <th className="py-2 pr-3 font-medium">Created</th>
                                    <th className="py-2" />
                                </tr>
                            </thead>
                            <tbody>
                                {summary.batches.map((b) => (
                                    <tr key={b.batch_id} className="border-b border-border/60 last:border-0">
                                        <td className="py-2 pr-3 font-medium">P{b.batch_no}</td>
                                        <td className="py-2 pr-3">{b.tier_name}</td>
                                        <td className="py-2 pr-3 text-right">{b.quantity}</td>
                                        <td className="py-2 pr-3 text-right">{b.inactive}</td>
                                        <td className="py-2 pr-3 text-right">{b.active_unused + b.checked_in}</td>
                                        <td className="py-2 pr-3 text-right">{b.checked_in}</td>
                                        <td className="py-2 pr-3 text-right">{b.voided}</td>
                                        <td className="py-2 pr-3 text-xs text-muted-foreground">
                                            {when(b.created_at)}{b.created_by_name ? ` · ${b.created_by_name}` : ''}
                                            {b.exports > 0 ? ` · printed ${b.exports}×` : ' · not printed'}
                                        </td>
                                        <td className="py-2 text-right">
                                            {canManage && (
                                                <div className="flex justify-end gap-1.5">
                                                    {/* Plain links, not <Link>: a prefetch would count as a print. */}
                                                    {b.inactive > 0 && (
                                                        <>
                                                            <Button asChild variant="outline" size="sm">
                                                                <a href={`/organizer/paper-print/${b.batch_id}`} target="_blank" rel="noopener">
                                                                    <Printer className="mr-1.5 h-3.5 w-3.5" /> Print
                                                                </a>
                                                            </Button>
                                                            <Button asChild variant="ghost" size="sm" title="Download CSV for a print shop">
                                                                <a href={`/api/distribution/export/${b.batch_id}`}>
                                                                    <FileSpreadsheet className="h-3.5 w-3.5" />
                                                                </a>
                                                            </Button>
                                                        </>
                                                    )}
                                                    <Button variant="ghost" size="sm" onClick={() => setOpenBatch(b.batch_id)}>
                                                        View
                                                    </Button>
                                                </div>
                                            )}
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                )}
            </CardContent>

            {openBatch && (
                <BatchDialog
                    eventId={eventId}
                    batchId={openBatch}
                    onClose={() => setOpenBatch(null)}
                    onChanged={onChanged}
                />
            )}
            {historyOpen && <HistoryDialog eventId={eventId} onClose={() => setHistoryOpen(false)} />}
        </Card>
    )
}

// ── One batch: see every ticket, void unsold ones ─────────────────────────────

function BatchDialog({
    eventId, batchId, onClose, onChanged,
}: { eventId: string; batchId: string; onClose: () => void; onChanged: () => Promise<void> }) {
    const { toast } = useToast()
    const [filter, setFilter] = useState<PaperStatus | 'all'>('all')
    const [detail, setDetail] = useState<DistBatchDetail | null>(null)
    const [error, setError] = useState<string | null>(null)
    const [picked, setPicked] = useState<Set<string>>(new Set())
    const [voidOpen, setVoidOpen] = useState(false)
    const [reason, setReason] = useState('')
    const [requestId, setRequestId] = useState(newKey)
    const [pending, startTransition] = useTransition()

    const load = useCallback(async () => {
        const res = await getDistBatchDetail(batchId, filter === 'all' ? null : filter)
        if (res.ok) { setDetail(res); setError(null) } else setError(res.message)
    }, [batchId, filter])

    useEffect(() => { void load() }, [load])

    const unsold = useMemo(() => (detail?.tickets ?? []).filter((t) => t.status === 'inactive'), [detail])
    const pickedSerials = (detail?.tickets ?? []).filter((t) => picked.has(t.physical_ticket_id)).map((t) => t.serial)

    const toggle = (id: string) => {
        setPicked((s) => {
            const next = new Set(s)
            if (next.has(id)) next.delete(id); else next.add(id)
            return next
        })
        setRequestId(newKey())
    }

    const doVoid = () => {
        startTransition(async () => {
            const res = await voidPaperTickets(eventId, [...picked], reason.trim(), requestId)
            if (res.ok) {
                toast({
                    title: `${res.released} voided`,
                    description: `${res.released} spots are back online. Throw away ${res.serials.join(', ')}.`,
                })
                setPicked(new Set())
                setReason('')
                setVoidOpen(false)
                setRequestId(newKey())
                await Promise.all([load(), onChanged()])
            } else {
                toast({ title: 'Nothing voided', description: res.message, variant: 'destructive' })
                if (res.code === 'SELECTION_CHANGED') {
                    setPicked(new Set())
                    setVoidOpen(false)
                    setRequestId(newKey())
                    await Promise.all([load(), onChanged()])
                }
            }
        })
    }

    return (
        <Dialog open onOpenChange={(o) => { if (!o) onClose() }}>
            <DialogContent className="max-w-3xl">
                <DialogHeader>
                    <DialogTitle>
                        Batch P{detail?.batch_no ?? ''}{detail ? ` · ${detail.tier_name}` : ''}
                    </DialogTitle>
                    <DialogDescription>
                        Codes are never shown here. Use Print to get the tickets.
                    </DialogDescription>
                </DialogHeader>

                <div className="flex flex-wrap gap-1.5">
                    {(['all', 'inactive', 'active', 'checked_in', 'voided'] as const).map((s) => (
                        <button
                            key={s}
                            onClick={() => { setFilter(s); setPicked(new Set()) }}
                            className={`rounded-full border px-3 py-1 text-xs font-medium ${filter === s ? 'border-primary bg-primary/10 text-primary' : 'border-border text-muted-foreground hover:bg-accent'}`}
                        >
                            {s === 'all' ? 'All' : STATUS_LABEL[s]}
                        </button>
                    ))}
                </div>

                <div className="max-h-[50vh] overflow-auto rounded-lg border border-border">
                    {error ? (
                        <p className="p-6 text-center text-sm text-muted-foreground">{error}</p>
                    ) : !detail ? (
                        <div className="flex justify-center p-6"><Loader2 className="h-5 w-5 animate-spin" /></div>
                    ) : detail.tickets.length === 0 ? (
                        <p className="p-6 text-center text-sm text-muted-foreground">No tickets with that status.</p>
                    ) : (
                        <table className="w-full text-sm tabular-nums">
                            <thead className="sticky top-0 bg-card">
                                <tr className="border-b border-border text-left text-xs text-muted-foreground">
                                    <th className="w-8 py-2 pl-3">
                                        {unsold.length > 0 && (
                                            <Checkbox
                                                aria-label="Pick all unsold"
                                                checked={unsold.length > 0 && unsold.every((t) => picked.has(t.physical_ticket_id))}
                                                onCheckedChange={(c) => {
                                                    setPicked(c ? new Set(unsold.map((t) => t.physical_ticket_id)) : new Set())
                                                    setRequestId(newKey())
                                                }}
                                            />
                                        )}
                                    </th>
                                    <th className="py-2 pr-3 font-medium">Serial</th>
                                    <th className="py-2 pr-3 font-medium">Status</th>
                                    <th className="py-2 pr-3 font-medium">Sold by</th>
                                    <th className="py-2 pr-3 font-medium">When</th>
                                </tr>
                            </thead>
                            <tbody>
                                {detail.tickets.map((t) => (
                                    <tr key={t.physical_ticket_id} className="border-b border-border/60 last:border-0">
                                        <td className="py-2 pl-3">
                                            {t.status === 'inactive' && (
                                                <Checkbox
                                                    aria-label={`Pick ${t.serial}`}
                                                    checked={picked.has(t.physical_ticket_id)}
                                                    onCheckedChange={() => toggle(t.physical_ticket_id)}
                                                />
                                            )}
                                        </td>
                                        <td className="py-2 pr-3 font-mono">{t.serial}</td>
                                        <td className="py-2 pr-3">
                                            <span className={`rounded px-2 py-0.5 text-xs font-medium ${STATUS_CLASS[t.status]}`}>
                                                {STATUS_LABEL[t.status]}
                                            </span>
                                        </td>
                                        <td className="py-2 pr-3">
                                            {t.seller_name ?? (t.status === 'voided' ? '' : '—')}
                                            {t.payment_method ? <span className="text-muted-foreground"> · {methodLabel(t.payment_method)}</span> : null}
                                        </td>
                                        <td className="py-2 pr-3 text-xs text-muted-foreground">
                                            {t.status === 'voided'
                                                ? `${when(t.voided_at)}${t.void_reason ? ` · ${t.void_reason}` : ''}`
                                                : t.status === 'checked_in'
                                                    ? `In ${when(t.checked_in_at)}`
                                                    : t.activated_at ? `Sold ${when(t.activated_at)}` : ''}
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    )}
                </div>

                <DialogFooter className="items-center gap-2 sm:justify-between">
                    <p className="text-xs text-muted-foreground">
                        Only unsold tickets can be voided. Sold tickets can never be voided here.
                    </p>
                    <Button variant="destructive" disabled={picked.size === 0} onClick={() => setVoidOpen(true)}>
                        <Ban className="mr-2 h-4 w-4" /> Void {picked.size || ''} unsold
                    </Button>
                </DialogFooter>

                {voidOpen && (
                    <Dialog open onOpenChange={(o) => { if (!o) setVoidOpen(false) }}>
                        <DialogContent>
                            <DialogHeader>
                                <DialogTitle>Void {picked.size} paper tickets?</DialogTitle>
                                <DialogDescription>
                                    {picked.size} spots go back online right away. The printed tickets
                                    ({pickedSerials.slice(0, 6).join(', ')}{pickedSerials.length > 6 ? '…' : ''}) stop
                                    working forever. Throw them away. This cannot be undone.
                                </DialogDescription>
                            </DialogHeader>
                            <div className="space-y-1.5">
                                <Label htmlFor="void-reason">Why? (required)</Label>
                                <Textarea
                                    id="void-reason" value={reason} rows={2}
                                    placeholder="e.g. Seller returned unsold tickets"
                                    onChange={(e) => { setReason(e.target.value); setRequestId(newKey()) }}
                                />
                            </div>
                            <DialogFooter>
                                <Button variant="outline" onClick={() => setVoidOpen(false)}>Cancel</Button>
                                <Button variant="destructive" disabled={reason.trim().length < 3 || pending} onClick={doVoid}>
                                    {pending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                                    Void and put back online
                                </Button>
                            </DialogFooter>
                        </DialogContent>
                    </Dialog>
                )}
            </DialogContent>
        </Dialog>
    )
}

function methodLabel(m: string) {
    return m === 'CASH' ? 'Cash' : m === 'TERMINAL' ? 'Card' : m === 'BANK' ? 'Transfer' : m
}

// ── History ───────────────────────────────────────────────────────────────────

function HistoryDialog({ eventId, onClose }: { eventId: string; onClose: () => void }) {
    const [entries, setEntries] = useState<DistHistoryEntry[] | null>(null)
    const [error, setError] = useState<string | null>(null)

    useEffect(() => {
        void getDistHistory(eventId).then((res) => {
            if (res.ok) setEntries(res.entries); else setError(res.message)
        })
    }, [eventId])

    const describe = (e: DistHistoryEntry) => {
        const d = e.detail ?? {}
        switch (e.action) {
            case 'create_batch': return `Batch P${d.batch_no}: ${d.quantity} tickets`
            case 'activate': return `${d.serial} · ${peso(Number(d.face_value_minor) || 0)} · ${methodLabel(d.method ?? '')}`
            case 'void': return `${e.count} tickets${e.reason ? ` · "${e.reason}"` : ''}`
            case 'export': return `Batch P${d.batch_no} as ${String(d.format ?? '').toUpperCase()}: ${d.printed} tickets${d.excluded ? ` (${d.excluded} skipped, already sold or voided)` : ''}`
            default: return ''
        }
    }

    return (
        <Dialog open onOpenChange={(o) => { if (!o) onClose() }}>
            <DialogContent className="max-w-2xl">
                <DialogHeader>
                    <DialogTitle>Paper ticket history</DialogTitle>
                    <DialogDescription>Who did what, newest first. Nothing here can be edited.</DialogDescription>
                </DialogHeader>
                <div className="max-h-[60vh] overflow-auto">
                    {error ? (
                        <p className="p-6 text-center text-sm text-muted-foreground">{error}</p>
                    ) : !entries ? (
                        <div className="flex justify-center p-6"><Loader2 className="h-5 w-5 animate-spin" /></div>
                    ) : entries.length === 0 ? (
                        <p className="p-6 text-center text-sm text-muted-foreground">Nothing yet.</p>
                    ) : (
                        <ul className="divide-y divide-border">
                            {entries.map((e, i) => (
                                <li key={i} className="flex gap-3 py-2.5 text-sm">
                                    <Ticket className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
                                    <div className="min-w-0 flex-1">
                                        <p className="font-medium">{ACTION_LABEL[e.action] ?? e.action}</p>
                                        <p className="text-muted-foreground">{describe(e)}</p>
                                    </div>
                                    <div className="shrink-0 text-right text-xs text-muted-foreground">
                                        <p>{when(e.at)}</p>
                                        <p>{e.actor_name ?? ''}</p>
                                    </div>
                                </li>
                            ))}
                        </ul>
                    )}
                </div>
            </DialogContent>
        </Dialog>
    )
}
