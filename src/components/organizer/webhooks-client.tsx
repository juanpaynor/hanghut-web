'use client'

import { useState, useTransition } from 'react'
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import { Switch } from '@/components/ui/switch'
import {
    AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
    AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
    AlertDialogTrigger,
} from '@/components/ui/alert-dialog'
import {
    Webhook, Plus, Copy, Check, Trash2, AlertTriangle, Send, Loader2,
    CheckCircle2, XCircle, Clock, ExternalLink,
} from 'lucide-react'
import {
    createWebhook, setWebhookActive, deleteWebhook, sendTestWebhook,
    type WebhookEndpoint, type WebhookDelivery,
} from '@/lib/organizer/webhook-actions'
import { useToast } from '@/hooks/use-toast'
import { formatDistanceToNow } from 'date-fns'

const EVENT_OPTIONS: { value: string; label: string; hint: string }[] = [
    { value: 'ticket.purchased', label: 'ticket.purchased', hint: 'Someone paid. The one most integrations need.' },
    { value: 'ticket.refunded', label: 'ticket.refunded', hint: 'A ticket was refunded.' },
    { value: 'ticket.checked_in', label: 'ticket.checked_in', hint: 'A ticket was scanned at the door.' },
    { value: 'event.updated', label: 'event.updated', hint: 'An event was edited through the API.' },
]

interface Props {
    partnerId: string
    initialEndpoints: WebhookEndpoint[]
    initialDeliveries: WebhookDelivery[]
}

export function WebhooksClient({ partnerId, initialEndpoints, initialDeliveries }: Props) {
    const { toast } = useToast()
    const [endpoints, setEndpoints] = useState(initialEndpoints)
    const [deliveries] = useState(initialDeliveries)
    const [showForm, setShowForm] = useState(false)
    const [url, setUrl] = useState('')
    const [chosen, setChosen] = useState<string[]>(['ticket.purchased'])
    const [newSecret, setNewSecret] = useState<string | null>(null)
    const [copied, setCopied] = useState(false)
    const [pending, startTransition] = useTransition()

    const toggleEvent = (value: string) =>
        setChosen(prev => prev.includes(value) ? prev.filter(v => v !== value) : [...prev, value])

    const handleCreate = () => startTransition(async () => {
        const res = await createWebhook(partnerId, url, chosen)
        if (res.error || !res.endpoint) {
            toast({ title: 'Could not add endpoint', description: res.error ?? undefined, variant: 'destructive' })
            return
        }
        setEndpoints(prev => [res.endpoint as WebhookEndpoint, ...prev])
        setNewSecret(res.secret)
        setUrl('')
        setChosen(['ticket.purchased'])
        setShowForm(false)
    })

    const handleToggle = (id: string, next: boolean) => startTransition(async () => {
        const res = await setWebhookActive(partnerId, id, next)
        if (res.error) {
            toast({ title: 'Could not update', description: res.error, variant: 'destructive' })
            return
        }
        setEndpoints(prev => prev.map(e => e.id === id ? { ...e, is_active: next } : e))
    })

    const handleDelete = (id: string) => startTransition(async () => {
        const res = await deleteWebhook(partnerId, id)
        if (res.error) {
            toast({ title: 'Could not delete', description: res.error, variant: 'destructive' })
            return
        }
        setEndpoints(prev => prev.filter(e => e.id !== id))
        toast({ title: 'Endpoint deleted' })
    })

    const handleTest = (id: string) => startTransition(async () => {
        const res = await sendTestWebhook(partnerId, id)
        if (res.error) {
            toast({ title: 'Could not send test', description: res.error, variant: 'destructive' })
            return
        }
        toast({
            title: 'Test queued',
            description: 'It goes out within 20 seconds. Refresh to see it below.',
        })
    })

    const copy = async (text: string) => {
        try {
            await navigator.clipboard.writeText(text)
            setCopied(true)
            setTimeout(() => setCopied(false), 2000)
        } catch {
            toast({ title: 'Could not copy', description: 'Select the text and copy it manually.' })
        }
    }

    return (
        <div className="space-y-6">
            <Card>
                <CardHeader>
                    <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0">
                            <CardTitle className="flex items-center gap-2">
                                <Webhook className="h-5 w-5" />
                                Webhooks
                            </CardTitle>
                            <CardDescription>
                                We POST to your server when something happens, so you do not have to
                                poll us. Failed deliveries are retried for about 8 hours.
                            </CardDescription>
                        </div>
                        {!showForm && (
                            <Button onClick={() => setShowForm(true)} className="shrink-0">
                                <Plus className="mr-2 h-4 w-4" />
                                Add endpoint
                            </Button>
                        )}
                    </div>
                </CardHeader>

                <CardContent className="space-y-5">
                    {/* The secret. Shown ONCE, exactly like an API key — it is not
                        stored anywhere the UI can read it back, so this panel is
                        the only chance anyone gets to copy it. */}
                    {newSecret && (
                        <div className="rounded-xl border-2 border-amber-500/40 bg-amber-500/5 p-4">
                            <p className="flex items-center gap-2 text-sm font-semibold">
                                <AlertTriangle className="h-4 w-4 text-amber-600" />
                                Copy your signing secret now
                            </p>
                            <p className="mt-1 text-xs text-muted-foreground">
                                This is the only time it is shown. You need it to verify that a
                                delivery really came from us. If you lose it, delete the endpoint
                                and add it again.
                            </p>
                            <div className="mt-3 flex flex-col gap-2 sm:flex-row">
                                <Input readOnly value={newSecret} className="font-mono text-xs"
                                    onFocus={(e) => e.target.select()} />
                                <Button variant="outline" onClick={() => copy(newSecret)} className="shrink-0">
                                    {copied ? <Check className="mr-1.5 h-4 w-4" /> : <Copy className="mr-1.5 h-4 w-4" />}
                                    {copied ? 'Copied' : 'Copy'}
                                </Button>
                            </div>
                            <Button variant="ghost" size="sm" className="mt-2"
                                onClick={() => setNewSecret(null)}>
                                I have saved it
                            </Button>
                        </div>
                    )}

                    {showForm && (
                        <div className="rounded-xl border bg-muted/30 p-4 space-y-4">
                            <div>
                                <Label htmlFor="wh-url" className="text-sm font-medium">Endpoint URL</Label>
                                <Input
                                    id="wh-url"
                                    value={url}
                                    onChange={(e) => setUrl(e.target.value)}
                                    placeholder="https://yoursite.com/hooks/hanghut"
                                    className="mt-1.5 font-mono text-sm"
                                />
                                <p className="mt-1.5 text-xs text-muted-foreground">
                                    Must be HTTPS. Answer with any 2xx within 10 seconds — do the real
                                    work afterwards, or we treat your server as down and retry.
                                </p>
                            </div>

                            <div>
                                <Label className="text-sm font-medium">Send me</Label>
                                <div className="mt-2 space-y-2">
                                    {EVENT_OPTIONS.map(opt => (
                                        <label key={opt.value}
                                            className="flex items-start gap-3 rounded-lg border bg-background p-2.5 cursor-pointer">
                                            <input
                                                type="checkbox"
                                                className="mt-1"
                                                checked={chosen.includes(opt.value)}
                                                onChange={() => toggleEvent(opt.value)}
                                            />
                                            <span className="min-w-0">
                                                <span className="block font-mono text-xs font-semibold">{opt.label}</span>
                                                <span className="block text-xs text-muted-foreground">{opt.hint}</span>
                                            </span>
                                        </label>
                                    ))}
                                </div>
                            </div>

                            <div className="flex gap-2">
                                <Button onClick={handleCreate} disabled={pending || !url.trim() || chosen.length === 0}>
                                    {pending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
                                    Add endpoint
                                </Button>
                                <Button variant="ghost" onClick={() => { setShowForm(false); setUrl('') }}>
                                    Cancel
                                </Button>
                            </div>
                        </div>
                    )}

                    {endpoints.length === 0 && !showForm && (
                        <p className="rounded-xl border border-dashed p-6 text-center text-sm text-muted-foreground">
                            No endpoints yet. Add one to get a POST whenever someone buys a ticket.
                        </p>
                    )}

                    {endpoints.map(ep => (
                        <div key={ep.id} className="rounded-xl border p-4">
                            <div className="flex flex-wrap items-start justify-between gap-3">
                                <div className="min-w-0">
                                    <p className="truncate font-mono text-sm font-semibold">{ep.url}</p>
                                    <div className="mt-1.5 flex flex-wrap gap-1.5">
                                        {ep.events.map(e => (
                                            <Badge key={e} variant="secondary" className="font-mono text-[10px]">{e}</Badge>
                                        ))}
                                    </div>
                                </div>
                                <div className="flex shrink-0 items-center gap-2">
                                    <Switch checked={ep.is_active}
                                        onCheckedChange={(v) => handleToggle(ep.id, v)} />
                                    <span className="text-xs text-muted-foreground">
                                        {ep.is_active ? 'Active' : 'Paused'}
                                    </span>
                                </div>
                            </div>

                            <div className="mt-3 flex flex-wrap items-center gap-2">
                                <Button variant="outline" size="sm" disabled={pending || !ep.is_active}
                                    onClick={() => handleTest(ep.id)}>
                                    <Send className="mr-1.5 h-3.5 w-3.5" />
                                    Send test event
                                </Button>

                                <AlertDialog>
                                    <AlertDialogTrigger asChild>
                                        <Button variant="ghost" size="sm"
                                            className="text-destructive hover:text-destructive">
                                            <Trash2 className="mr-1.5 h-3.5 w-3.5" />
                                            Delete
                                        </Button>
                                    </AlertDialogTrigger>
                                    <AlertDialogContent>
                                        <AlertDialogHeader>
                                            <AlertDialogTitle>Delete this endpoint?</AlertDialogTitle>
                                            <AlertDialogDescription>
                                                We stop sending to {ep.url} immediately, and its delivery
                                                history is removed with it. If you only want to stop it for
                                                now, use the Paused switch instead — that keeps the history.
                                            </AlertDialogDescription>
                                        </AlertDialogHeader>
                                        <AlertDialogFooter>
                                            <AlertDialogCancel>Keep it</AlertDialogCancel>
                                            <AlertDialogAction onClick={() => handleDelete(ep.id)}>
                                                Delete endpoint
                                            </AlertDialogAction>
                                        </AlertDialogFooter>
                                    </AlertDialogContent>
                                </AlertDialog>
                            </div>
                        </div>
                    ))}
                </CardContent>
            </Card>

            {/* Recent deliveries. The point of the whole screen: every attempt has
                been logged since the retry queue shipped, and until now the only
                way to read it was for us to run SQL. */}
            {deliveries.length > 0 && (
                <Card>
                    <CardHeader>
                        <CardTitle className="text-base">Recent deliveries</CardTitle>
                        <CardDescription>
                            The last {deliveries.length}. Refresh the page to update.
                        </CardDescription>
                    </CardHeader>
                    <CardContent className="space-y-2">
                        {deliveries.map(d => {
                            const Icon = d.status === 'delivered' ? CheckCircle2
                                : d.status === 'failed' ? XCircle : Clock
                            const tone = d.status === 'delivered' ? 'text-emerald-600'
                                : d.status === 'failed' ? 'text-destructive' : 'text-amber-600'
                            return (
                                <div key={d.id} className="rounded-lg border p-3">
                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                        <span className="flex min-w-0 items-center gap-2">
                                            <Icon className={`h-4 w-4 shrink-0 ${tone}`} />
                                            <span className="truncate font-mono text-xs font-semibold">
                                                {d.event_type}
                                            </span>
                                            {d.response_status ? (
                                                <Badge variant="secondary" className="shrink-0 text-[10px]">
                                                    HTTP {d.response_status}
                                                </Badge>
                                            ) : null}
                                        </span>
                                        <span className="shrink-0 text-xs text-muted-foreground">
                                            {formatDistanceToNow(new Date(d.created_at), { addSuffix: true })}
                                        </span>
                                    </div>

                                    <p className="mt-1 truncate text-xs text-muted-foreground">{d.endpoint_url}</p>

                                    {/* Says what is happening NEXT, which is the question
                                        someone opens this page to answer. */}
                                    {d.status === 'pending' && d.attempts > 0 && (
                                        <p className="mt-1 text-xs text-amber-600">
                                            Attempt {d.attempts} failed · retrying{' '}
                                            {formatDistanceToNow(new Date(d.next_attempt_at), { addSuffix: true })}
                                        </p>
                                    )}
                                    {d.status === 'failed' && (
                                        <p className="mt-1 text-xs text-destructive">
                                            Gave up after {d.attempts} attempts. Fix your endpoint and send a
                                            test event — we cannot resend this one.
                                        </p>
                                    )}
                                    {d.response_body && d.status !== 'delivered' && (
                                        <p className="mt-1 break-all font-mono text-[11px] text-muted-foreground">
                                            {d.response_body}
                                        </p>
                                    )}
                                </div>
                            )
                        })}
                    </CardContent>
                </Card>
            )}
        </div>
    )
}
