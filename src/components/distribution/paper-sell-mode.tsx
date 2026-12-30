'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { Html5Qrcode } from 'html5-qrcode'
import {
    Banknote, CreditCard, Landmark, Camera, CameraOff, Loader2, CheckCircle2, XCircle, AlertTriangle, RotateCcw,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
    previewPaperTicket, activatePaperTicket, getDistSummary,
    type DistPreview, type PaperMethod,
} from '@/lib/distribution/actions'

const METHODS: { value: PaperMethod; label: string; icon: typeof Banknote }[] = [
    { value: 'CASH', label: 'Cash', icon: Banknote },
    { value: 'TERMINAL', label: 'Card', icon: CreditCard },
    { value: 'BANK', label: 'Transfer', icon: Landmark },
]

const peso = (minor: number) =>
    `₱${(minor / 100).toLocaleString('en-PH', { maximumFractionDigits: 2 })}`

type Screen =
    | { kind: 'idle' }
    | { kind: 'checking' }
    | { kind: 'preview'; code: string; p: DistPreview; requestId: string }
    | { kind: 'activating'; code: string; p: DistPreview; requestId: string; method: PaperMethod }
    | { kind: 'sold'; serial: string; price: number; method: PaperMethod; replayed: boolean }
    | { kind: 'unconfirmed'; code: string; p: DistPreview; requestId: string; method: PaperMethod }
    | { kind: 'refused'; title: string; body: string; tone: 'red' | 'amber' }

interface SaleLine { serial: string; price: number; method: PaperMethod; at: Date }

export function PaperSellMode({
    eventId, eventTitle, initialStatus, initialCounts,
}: {
    eventId: string
    eventTitle: string
    initialStatus: 'enabled' | 'paused'
    initialCounts: { unsold: number; sold: number }
}) {
    const [screen, setScreen] = useState<Screen>({ kind: 'idle' })
    const [method, setMethod] = useState<PaperMethod>('CASH')
    const [manual, setManual] = useState('')
    const [camera, setCamera] = useState(false)
    const [counts, setCounts] = useState(initialCounts)
    const [status, setStatus] = useState(initialStatus)
    const [sales, setSales] = useState<SaleLine[]>([])

    // The camera keeps firing while a result is on screen; this is the latch.
    const busyRef = useRef(false)
    useEffect(() => { busyRef.current = screen.kind !== 'idle' }, [screen.kind])

    const refreshCounts = useCallback(async () => {
        const res = await getDistSummary(eventId)
        if (res.ok) {
            setCounts({ unsold: res.paper.inactive, sold: res.paper.sold })
            setStatus(res.status)
        }
    }, [eventId])

    const check = useCallback(async (raw: string) => {
        const code = raw.trim()
        if (!code || busyRef.current) return
        busyRef.current = true
        setScreen({ kind: 'checking' })
        let res: Awaited<ReturnType<typeof previewPaperTicket>>
        try {
            res = await previewPaperTicket(eventId, code)
        } catch {
            setScreen({ kind: 'refused', tone: 'amber', title: 'No connection', body: 'Could not check this ticket. Nothing was sold. Try again.' })
            return
        }
        if (!res.ok) {
            setScreen({
                kind: 'refused', tone: 'red',
                title: res.code === 'WRONG_EVENT' ? 'Wrong event' : res.code === 'INVALID_CODE' ? 'Not a paper ticket' : 'Cannot sell',
                body: res.code === 'INVALID_CODE'
                    ? 'This is not a HangHut paper ticket. Online tickets are checked in with the Scanner, not here.'
                    : res.message,
            })
            return
        }
        const p = res
        if (p.status === 'voided') {
            setScreen({ kind: 'refused', tone: 'red', title: `Voided · ${p.serial}`, body: 'This ticket was cancelled. Do not sell it. Keep it aside and tell the organizer.' })
        } else if (p.status === 'used') {
            setScreen({ kind: 'refused', tone: 'red', title: `Already used · ${p.serial}`, body: 'Someone already entered with this ticket. Do not sell it.' })
        } else if (p.status === 'active') {
            setScreen({ kind: 'refused', tone: 'amber', title: `Already sold · ${p.serial}`, body: 'This ticket is already paid for. Do not collect money again.' })
        } else if (!p.selling_open) {
            setScreen({ kind: 'refused', tone: 'amber', title: 'Selling is paused', body: 'The organizer paused paper ticket sales. Do not take money right now.' })
        } else {
            setScreen({ kind: 'preview', code, p, requestId: crypto.randomUUID() })
        }
    }, [eventId])

    const activate = useCallback(async (code: string, p: DistPreview, requestId: string, m: PaperMethod) => {
        setScreen({ kind: 'activating', code, p, requestId, method: m })
        let res: Awaited<ReturnType<typeof activatePaperTicket>>
        try {
            res = await activatePaperTicket(eventId, code, p.face_value_minor, m, requestId)
        } catch {
            // We do not know if the server saved it. Same requestId on retry,
            // so a retry can only ever confirm the first sale, never make a second.
            setScreen({ kind: 'unconfirmed', code, p, requestId, method: m })
            return
        }
        if (res.ok) {
            setScreen({ kind: 'sold', serial: res.serial, price: res.face_value_minor, method: m, replayed: !!res.replayed })
            setSales((s) => (s.some((x) => x.serial === res.serial) ? s : [{ serial: res.serial, price: res.face_value_minor, method: m, at: new Date() }, ...s]))
            void refreshCounts()
            return
        }
        if (res.code === 'UNKNOWN' || res.code === 'IN_PROGRESS') {
            setScreen({ kind: 'unconfirmed', code, p, requestId, method: m })
            return
        }
        const tone = res.code === 'ALREADY_ACTIVATED' || res.code === 'PRICE_CHANGED' ? 'amber' : 'red'
        const title =
            res.code === 'ALREADY_ACTIVATED' ? `Already sold · ${p.serial}` :
            res.code === 'ALREADY_USED' ? `Already used · ${p.serial}` :
            res.code === 'VOIDED' ? `Voided · ${p.serial}` :
            res.code === 'PRICE_CHANGED' ? 'Price changed' : 'Not sold'
        setScreen({ kind: 'refused', tone, title, body: res.message })
    }, [eventId, refreshCounts])

    // Camera
    useEffect(() => {
        if (!camera) return
        const scanner = new Html5Qrcode('paper-reader')
        scanner.start(
            { facingMode: 'environment' },
            { fps: 10, qrbox: { width: 240, height: 240 } },
            (text) => { void check(text) },
            () => {},
        ).catch(() => setCamera(false))
        return () => {
            if (scanner.isScanning) scanner.stop().then(() => scanner.clear()).catch(() => {})
        }
    }, [camera, check])

    const reset = () => { setManual(''); setScreen({ kind: 'idle' }) }

    const cashTotal = sales.filter((s) => s.method === 'CASH').reduce((n, s) => n + s.price, 0)
    const allTotal = sales.reduce((n, s) => n + s.price, 0)

    return (
        <div className="min-h-screen bg-muted/30">
            {/* Always on: staff must never confuse this with the door scanner. */}
            <div className="bg-amber-500 px-4 py-2 text-center text-sm font-bold uppercase tracking-wide text-black">
                Selling mode · scanning here sells a ticket, it does not let anyone in
            </div>

            <header className="flex items-center gap-3 border-b border-border bg-card px-4 py-3">
                <Link href={`/box-office/${eventId}`} className="text-sm text-muted-foreground hover:text-foreground">← Till</Link>
                <h1 className="min-w-0 flex-1 truncate font-semibold">{eventTitle}</h1>
                <div className="text-right text-xs tabular-nums text-muted-foreground">
                    <div><b className="text-foreground">{counts.unsold}</b> unsold</div>
                    <div><b className="text-foreground">{counts.sold}</b> sold</div>
                </div>
            </header>

            {status !== 'enabled' && (
                <div className="mx-auto mt-4 max-w-md rounded-lg border border-amber-300 bg-amber-50 px-4 py-2 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-100">
                    Paper selling is paused by the organizer.
                </div>
            )}

            <main className="mx-auto max-w-md space-y-4 p-4">
                <ResultPanel
                    screen={screen}
                    method={method}
                    setMethod={setMethod}
                    onActivate={(s) => void activate(s.code, s.p, s.requestId, method)}
                    onRetry={(s) => void activate(s.code, s.p, s.requestId, s.method)}
                    onDone={reset}
                />

                {/* Kept mounted (just hidden) while a result shows, so a running
                    camera never loses its element mid-scan. */}
                {(
                    <div className={`space-y-3 rounded-2xl border border-border bg-card p-4 ${screen.kind === 'idle' || screen.kind === 'checking' ? '' : 'hidden'}`}>
                        <div id="paper-reader" className={camera ? 'overflow-hidden rounded-lg' : 'hidden'} />
                        <Button variant={camera ? 'outline' : 'default'} className="w-full" onClick={() => setCamera((c) => !c)}>
                            {camera ? <><CameraOff className="mr-2 h-4 w-4" /> Stop camera</> : <><Camera className="mr-2 h-4 w-4" /> Scan paper ticket</>}
                        </Button>
                        <form
                            className="flex gap-2"
                            onSubmit={(e) => { e.preventDefault(); void check(manual) }}
                        >
                            <Input
                                value={manual} onChange={(e) => setManual(e.target.value)}
                                placeholder="Or type the code (HHP1-…)" autoComplete="off" spellCheck={false}
                                className="font-mono"
                            />
                            <Button type="submit" variant="outline" disabled={!manual.trim() || screen.kind === 'checking'}>
                                {screen.kind === 'checking' ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Check'}
                            </Button>
                        </form>
                    </div>
                )}

                {sales.length > 0 && (
                    <div className="rounded-2xl border border-border bg-card p-4">
                        <div className="flex items-baseline justify-between">
                            <h2 className="text-sm font-semibold">Your sales on this screen</h2>
                            <span className="text-xs tabular-nums text-muted-foreground">
                                {sales.length} · {peso(allTotal)} · cash {peso(cashTotal)}
                            </span>
                        </div>
                        <ul className="mt-2 divide-y divide-border text-sm tabular-nums">
                            {sales.map((s) => (
                                <li key={s.serial} className="flex justify-between py-1.5">
                                    <span className="font-mono">{s.serial}</span>
                                    <span className="text-muted-foreground">
                                        {peso(s.price)} · {METHODS.find((m) => m.value === s.method)?.label} ·{' '}
                                        {s.at.toLocaleTimeString('en-PH', { hour: 'numeric', minute: '2-digit' })}
                                    </span>
                                </li>
                            ))}
                        </ul>
                        <p className="mt-2 text-xs text-muted-foreground">
                            This list clears if you reload. The organizer&rsquo;s Paper tickets tab keeps the full record.
                        </p>
                    </div>
                )}
            </main>
        </div>
    )
}

function ResultPanel({
    screen, method, setMethod, onActivate, onRetry, onDone,
}: {
    screen: Screen
    method: PaperMethod
    setMethod: (m: PaperMethod) => void
    onActivate: (s: Extract<Screen, { kind: 'preview' }>) => void
    onRetry: (s: Extract<Screen, { kind: 'unconfirmed' }>) => void
    onDone: () => void
}) {
    if (screen.kind === 'idle' || screen.kind === 'checking') return null

    if (screen.kind === 'preview' || screen.kind === 'activating') {
        const p = screen.p
        const busy = screen.kind === 'activating'
        return (
            <div className="space-y-4 rounded-2xl border-2 border-primary bg-card p-5">
                <div>
                    <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Not sold yet</p>
                    <p className="mt-1 font-mono text-2xl font-bold">{p.serial}</p>
                    <p className="text-sm text-muted-foreground">{p.tier_name}</p>
                </div>
                <div className="rounded-xl bg-muted px-4 py-3 text-center">
                    <p className="text-xs text-muted-foreground">Collect</p>
                    <p className="text-4xl font-bold tabular-nums">{peso(p.face_value_minor)}</p>
                </div>
                <div className="grid grid-cols-3 gap-2">
                    {METHODS.map((m) => (
                        <button
                            key={m.value} type="button" disabled={busy}
                            onClick={() => setMethod(m.value)}
                            className={`flex flex-col items-center gap-1 rounded-lg border py-2.5 text-sm font-medium ${method === m.value ? 'border-primary bg-primary/10 text-primary' : 'border-border text-muted-foreground'}`}
                        >
                            <m.icon className="h-5 w-5" /> {m.label}
                        </button>
                    ))}
                </div>
                <Button className="h-14 w-full text-base" disabled={busy} onClick={() => screen.kind === 'preview' && onActivate(screen)}>
                    {busy ? <Loader2 className="mr-2 h-5 w-5 animate-spin" /> : null}
                    Payment received · activate
                </Button>
                <Button variant="ghost" className="w-full" disabled={busy} onClick={onDone}>Cancel</Button>
            </div>
        )
    }

    if (screen.kind === 'sold') {
        return (
            <div className="space-y-3 rounded-2xl border-2 border-emerald-500 bg-emerald-50 p-5 text-center dark:bg-emerald-950">
                <CheckCircle2 className="mx-auto h-12 w-12 text-emerald-600" />
                <p className="text-2xl font-bold">Sold · {screen.serial}</p>
                <p className="text-sm">
                    {peso(screen.price)} {METHODS.find((m) => m.value === screen.method)?.label.toLowerCase()}. Hand the ticket
                    over. It now works at the door.
                </p>
                {screen.replayed && <p className="text-xs text-muted-foreground">This confirms the earlier try. It was only sold once.</p>}
                <Button className="h-12 w-full" onClick={onDone}>Next ticket</Button>
            </div>
        )
    }

    if (screen.kind === 'unconfirmed') {
        return (
            <div className="space-y-3 rounded-2xl border-2 border-amber-500 bg-amber-50 p-5 text-center dark:bg-amber-950">
                <AlertTriangle className="mx-auto h-12 w-12 text-amber-600" />
                <p className="text-xl font-bold">Sale not confirmed · {screen.p.serial}</p>
                <p className="text-sm">
                    The connection dropped. We don&rsquo;t know yet if it saved. Keep the money and the ticket, then
                    press Retry. Retrying can never sell it twice.
                </p>
                <Button className="h-12 w-full" onClick={() => onRetry(screen)}>
                    <RotateCcw className="mr-2 h-4 w-4" /> Retry
                </Button>
            </div>
        )
    }

    // refused
    const red = screen.tone === 'red'
    return (
        <div className={`space-y-3 rounded-2xl border-2 p-5 text-center ${red ? 'border-red-500 bg-red-50 dark:bg-red-950' : 'border-amber-500 bg-amber-50 dark:bg-amber-950'}`}>
            {red ? <XCircle className="mx-auto h-12 w-12 text-red-600" /> : <AlertTriangle className="mx-auto h-12 w-12 text-amber-600" />}
            <p className="text-xl font-bold">{screen.title}</p>
            <p className="text-sm">{screen.body}</p>
            <Button className="h-12 w-full" variant="outline" onClick={onDone}>OK</Button>
        </div>
    )
}
