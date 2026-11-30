'use client'

import { useEffect, useMemo, useState } from 'react'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import { Users, Search, Download, Printer, Loader2, AlertTriangle } from 'lucide-react'
import { getEventGuestList, type GuestListRow } from '@/lib/organizer/registration-management-actions'

/**
 * The door list: one row per PERSON.
 *
 * The existing Attendee List has one row per TICKET, which is the wrong unit
 * the moment a tier admits several people — a "Table - 8 Pax" shows as a single
 * line while eight humans walk up. Those eight names are collected at checkout
 * as per-attendee answers; this is where they become usable.
 *
 * Renders NOTHING when the event does not collect attendee names, rather than
 * an empty table, so it stays invisible on the ~490 events that never will.
 */
export function GuestListPanel({ eventId }: { eventId: string }) {
    const [rows, setRows] = useState<GuestListRow[] | null>(null)
    const [enabled, setEnabled] = useState(false)
    const [loading, setLoading] = useState(true)
    const [query, setQuery] = useState('')

    useEffect(() => {
        let alive = true
        getEventGuestList(eventId).then(res => {
            if (!alive) return
            if ('rows' in res && res.rows) {
                setRows(res.rows)
                setEnabled(res.enabled === true)
            }
            setLoading(false)
        })
        return () => { alive = false }
    }, [eventId])

    const filtered = useMemo(() => {
        if (!rows) return []
        const q = query.trim().toLowerCase()
        if (!q) return rows
        return rows.filter(r =>
            r.name.toLowerCase().includes(q)
            || r.email.toLowerCase().includes(q)
            || r.buyerName.toLowerCase().includes(q)
            || r.ticket.toLowerCase().includes(q)
        )
    }, [rows, query])

    if (loading) {
        return (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" /> Loading guest list…
            </div>
        )
    }

    // Not turned on for this event. Say nothing at all.
    if (!enabled) return null

    const unconfirmed = (rows ?? []).filter(r => !r.confirmed).length

    const downloadCsv = () => {
        // Quote every field and double any inner quote: a guest called
        // O'Brien is fine, but one called "Smith, Jr." would otherwise split
        // into two columns and shift the whole row.
        const esc = (v: string) => `"${String(v ?? '').replace(/"/g, '""')}"`
        const lines = [
            ['Name', 'Email', 'Ticket', 'Booked by', 'Booker email', 'Paid'].map(esc).join(','),
            ...filtered.map(r => [
                r.name, r.email, r.ticket, r.buyerName, r.buyerEmail,
                r.confirmed ? 'Yes' : 'No',
            ].map(esc).join(',')),
        ]
        const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' })
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = 'guest-list.csv'
        a.click()
        URL.revokeObjectURL(url)
    }

    return (
        <Card className="p-6 print:border-0 print:shadow-none">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                    <h3 className="flex items-center gap-2 text-xl font-semibold">
                        <Users className="h-5 w-5 text-primary" />
                        Guest list
                    </h3>
                    <p className="mt-1 text-sm text-muted-foreground">
                        Everyone coming, one line each — including the people brought in on
                        someone else&apos;s table or couch.
                    </p>
                </div>
                <div className="flex gap-2 print:hidden">
                    <Button variant="outline" size="sm" onClick={downloadCsv} disabled={filtered.length === 0}>
                        <Download className="mr-1.5 h-3.5 w-3.5" /> CSV
                    </Button>
                    <Button variant="outline" size="sm" onClick={() => window.print()} disabled={filtered.length === 0}>
                        <Printer className="mr-1.5 h-3.5 w-3.5" /> Print
                    </Button>
                </div>
            </div>

            {unconfirmed > 0 && (
                <p className="mt-3 flex items-start gap-1.5 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300">
                    <AlertTriangle className="mt-px h-3.5 w-3.5 shrink-0" />
                    {unconfirmed} {unconfirmed === 1 ? 'guest is' : 'guests are'} on a booking that
                    never completed payment. They are listed and marked <strong>unpaid</strong> rather
                    than hidden, so the door can decide.
                </p>
            )}

            <div className="relative mt-4 print:hidden">
                <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                    className="pl-9"
                    placeholder="Search a name, email, or ticket type…"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                />
            </div>

            <p className="mt-3 text-xs text-muted-foreground">
                {filtered.length} of {rows?.length ?? 0} {(rows?.length ?? 0) === 1 ? 'guest' : 'guests'}
            </p>

            {filtered.length === 0 ? (
                <p className="mt-4 text-sm text-muted-foreground">
                    {query ? 'Nobody matches that search.' : 'No attendee details have been filled in yet.'}
                </p>
            ) : (
                <div className="mt-3 overflow-x-auto">
                    <table className="w-full text-sm">
                        <thead>
                            <tr className="border-b text-left text-xs uppercase tracking-wide text-muted-foreground">
                                <th className="py-2 pr-3 font-medium">Name</th>
                                <th className="py-2 pr-3 font-medium">Email</th>
                                <th className="py-2 pr-3 font-medium">Ticket</th>
                                <th className="py-2 pr-3 font-medium">Booked by</th>
                            </tr>
                        </thead>
                        <tbody>
                            {filtered.map((r, i) => (
                                <tr key={`${r.registrationId}-${r.position}-${i}`} className="border-b last:border-0">
                                    <td className="py-2 pr-3 font-medium">
                                        {r.name || <span className="text-muted-foreground">—</span>}
                                        {!r.confirmed && (
                                            <span className="ml-1.5 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800 dark:bg-amber-950 dark:text-amber-300">
                                                unpaid
                                            </span>
                                        )}
                                    </td>
                                    <td className="py-2 pr-3 text-muted-foreground">{r.email || '—'}</td>
                                    <td className="py-2 pr-3">{r.ticket || '—'}</td>
                                    <td className="py-2 pr-3 text-muted-foreground">
                                        {/* Only worth showing when it is someone ELSE: on a
                                            one-person ticket the guest IS the booker, and
                                            repeating the name in both columns is noise. */}
                                        {r.buyerName && r.buyerName !== r.name ? r.buyerName : '—'}
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            )}
        </Card>
    )
}
