'use client'

import { useState, useEffect, useRef } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Label } from '@/components/ui/label'
import { Card } from '@/components/ui/card'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import {
    Plus, Trash2, GripVertical, ChevronUp, ChevronDown, Loader2,
    Settings2, ImagePlus, X, GitBranch, Ticket, Rows3, Layers, ClipboardList, Users, User,
} from 'lucide-react'
import { useToast } from '@/hooks/use-toast'
import { Switch } from '@/components/ui/switch'
import { saveRegistrationQuestions, uploadQuestionHelpImage } from '@/lib/organizer/registration-actions'
import { setRegistrationFlowOrder, setRegistrationFormLayout, setAttendeeHeading, setGuestDetailsDeadline } from '@/lib/organizer/registration-layout-actions'
import { cn } from '@/lib/utils'

export type QuestionType =
    | 'short_text' | 'long_text' | 'single_choice' | 'multi_choice' | 'checkbox'
    | 'social_profile' | 'url' | 'company' | 'file' | 'date' | 'dropdown' | 'section'

export interface RegistrationQuestion {
    id?: string
    /** Client-stable identity. For a saved question this IS its id; for a new
     *  one it's a temporary uuid, so a sibling added in the same session can
     *  depend on it before either has been written. */
    key?: string
    label: string
    question_type: QuestionType
    options: string[]
    is_required: boolean
    display_order: number
    help_text?: string
    help_image_url?: string
    /** Key of the question that controls whether this one is shown. */
    depends_on_key?: string | null
    /** Answers to the controlling question that reveal this one. */
    depends_on_values?: string[]
    /** Ticket tiers this question applies to. Empty = everyone. */
    tier_ids?: string[]
    /** A picture per option, keyed by the option's label. */
    option_images?: Record<string, string>
    /**
     * Marks the two questions created by "Collect every attendee's name".
     * NULL for anything an organizer wrote. A guest list finds the name and
     * email by THIS, never by the label, which is editable and not unique.
     */
    system_role?: 'attendee_name' | 'attendee_email' | null
    /**
     * Ask this once for EVERY ticket in the order instead of once per purchase.
     *
     * The case it exists for: a festival selling a tier that includes a drink
     * needs each holder's own choice, not one for the whole group.
     */
    per_attendee?: boolean
    /**
     * Print this question's answer on the buyer's ticket page and on the door
     * scanner (e.g. "Drink: Coke"). OFF by default: a ticket link gets
     * forwarded, so a phone number or emergency contact must never land on it
     * unless the organizer chose that.
     */
    show_on_ticket?: boolean
    /**
     * A per-person question the buyer answers only for themselves at checkout.
     * Every other ticket's holder fills in their own through a link the buyer
     * sends after paying. Ignored unless per_attendee.
     */
    answer_later?: boolean
}

const QUESTION_TYPE_LABELS: Record<QuestionType, string> = {
    short_text: 'Short Text',
    long_text: 'Long Text (paragraph)',
    single_choice: 'Single Choice',
    dropdown: 'Dropdown (single choice)',
    multi_choice: 'Multiple Choice',
    checkbox: 'Checkbox (Yes/No)',
    date: 'Date (birthday, etc.)',
    social_profile: 'Social Profile',
    url: 'URL',
    company: 'Company / Organization',
    file: 'File upload (ID, receipt, document)',
    section: 'Section — heading + image, no answer',
}

/** Question types whose answers are a fixed set, so another question can branch off them. */
const BRANCHABLE: QuestionType[] = ['single_choice', 'dropdown', 'multi_choice', 'checkbox']

/** Renders a heading and optional image, takes no answer. */
const isSection = (t: QuestionType) => t === 'section'

function newKey() {
    return typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID()
        : `q_${Math.random().toString(36).slice(2)}`
}

interface Tier {
    id: string
    name: string
    price?: number | string
    /** People admitted by ONE ticket. 1 normally; 8 for a "Table - 8 Pax". */
    admits_count?: number | null
}

interface Props {
    eventId?: string
    initialQuestions: RegistrationQuestion[]
    /** Ticket tiers, so a question can be scoped to some of them. Omitted for
     *  experiences, which have no tiers — the scoping UI hides itself. */
    tiers?: Tier[]
    /** 'stepper' asks one question per screen; 'single' shows the whole form at once. */
    initialFormLayout?: 'stepper' | 'single'
    /** The organizer's heading over the per-person questions at checkout. */
    initialAttendeeHeading?: string | null
    /** Guest-details links close this many days before the event. null = when the event ends. */
    initialGuestDetailsDueDays?: number | null
    /** 'ticket_first' lets checkout ask these instead of the event page. */
    initialFlowOrder?: 'questions_first' | 'ticket_first'
    /**
     * Whether ticket-first is even offered.
     *
     * A free event has no payment to put first, and an approval or invite-only
     * event has to clear the person before they can pay. The card is hidden
     * rather than shown-and-disabled: a control that cannot be used is worse
     * than no control, and the server action refuses these anyway.
     */
    canOrderTicketFirst?: boolean
    /**
     * Create wizard only: the event does not exist yet, so there is nothing to
     * save against. The parent holds the value and sends it with the form, the
     * same way `onChange` already handles the questions themselves.
     *
     * Passing `onOrderChange` is what makes the card render without an eventId.
     */
    orderValue?: 'questions_first' | 'ticket_first'
    onOrderChange?: (order: 'questions_first' | 'ticket_first') => void
    saveFn?: (questions: RegistrationQuestion[]) => Promise<{ error?: string; success?: boolean; questions?: RegistrationQuestion[] }>
    heading?: string
    subheading?: string
    savedNoun?: string
    onChange?: (questions: RegistrationQuestion[]) => void
    hideSave?: boolean
    /** Helper media, tier scoping and conditional rules. Off for experiences,
     *  whose table has none of those columns — a control that silently
     *  discards what you typed is worse than no control. */
    advanced?: boolean
    /**
     * Defaults for a question added here.
     *
     * Used by the Edit Ticket dialog, which mounts this editor scoped to one
     * ticket: a question started there should already be set to that ticket and
     * already asked per ticket, because that is what the organizer opened the
     * ticket to do.
     */
    newQuestionDefaults?: Partial<RegistrationQuestion>
    /**
     * The event's existing "Attendee name" / "Attendee email" questions, when
     * this editor holds only ONE ticket's questions (the ticket dialog).
     *
     * The database allows one of each per EVENT (uniq_question_system_role_per_event),
     * but the ticket dialog only sees questions scoped to its own ticket. So on
     * the second ticket the button could not see the first ticket's pair and
     * created another, which the database refused ("duplicate key value").
     * Given these, the button reuses the existing pair and adds this ticket to
     * them instead.
     */
    eventAttendeeFields?: RegistrationQuestion[]
    /**
     * Event-wide form settings -- "how attendees see this form" and the
     * questions-vs-ticket ordering.
     *
     * Hidden when this editor is embedded in a single ticket's dialog: those
     * two settings apply to the whole event, and offering them beside one
     * ticket's questions reads as if they only affect that ticket.
     */
    showFormSettings?: boolean
}

export function RegistrationQuestionsManager({
    eventId, initialQuestions, tiers, initialFormLayout, initialAttendeeHeading, initialGuestDetailsDueDays, initialFlowOrder, canOrderTicketFirst,
    orderValue, onOrderChange,
    saveFn, heading, subheading, onChange, hideSave, advanced = true,
    newQuestionDefaults, showFormSettings = true, eventAttendeeFields = [],
}: Props) {
    const { toast } = useToast()
    const [questions, setQuestions] = useState<RegistrationQuestion[]>(
        () => initialQuestions.map(q => ({ ...q, key: q.key || q.id || newKey() }))
    )
    const [isSaving, setIsSaving] = useState(false)
    // undefined = follow the auto rule below; true/false = the organizer decided.
    const [openAdvanced, setOpenAdvanced] = useState<Record<string, boolean | undefined>>({})
    const [layout, setLayout] = useState<'stepper' | 'single'>(initialFormLayout ?? 'stepper')
    const [attendeeHeading, setAttendeeHeadingText] = useState(initialAttendeeHeading ?? '')
    const [savedAttendeeHeading, setSavedAttendeeHeading] = useState(initialAttendeeHeading ?? '')
    const [savingHeading, setSavingHeading] = useState(false)
    const [dueDays, setDueDays] = useState<number | null>(initialGuestDetailsDueDays ?? null)
    const [savedOrder, setSavedOrder] = useState<'questions_first' | 'ticket_first'>(
        initialFlowOrder ?? 'questions_first'
    )
    // Controlled by the parent during create, self-managed on the dashboard.
    const order = onOrderChange ? (orderValue ?? 'questions_first') : savedOrder

    useEffect(() => {
        if (onChange) onChange(questions)
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [questions])

    const addQuestion = () => {
        const key = newKey()
        setQuestions(prev => [
            ...prev,
            {
                key,
                label: '',
                question_type: 'short_text',
                options: [],
                is_required: false,
                display_order: prev.length,
                // On by default (organizer's call, 2026-12-13): most questions
                // are a drink, a meal, a selection the door hands over. Switch
                // it off for anything private, like a phone number.
                show_on_ticket: true,
                ...newQuestionDefaults,
            }
        ])
        // Tier scoping and the per-ticket switch live behind the advanced link,
        // so a defaulted question must open it -- otherwise the row looks blank
        // and the organizer cannot see that anything was pre-set.
        if (newQuestionDefaults) setOpenAdvanced(p => ({ ...p, [key]: true }))
    }

    /** Do the Name / Email questions already exist in this editor? */
    const hasAttendeeFields = questions.some(q => q.system_role === 'attendee_name')

    /**
     * One tap for the commonest multi-person case: a table that admits eight
     * and an organizer who needs all eight names.
     *
     * It appends two ORDINARY questions rather than inventing an attendee
     * record. They are per-attendee and scoped like any other, so checkout
     * rendering, the Responses view, the CSV export and the per-ticket storage
     * all work already -- there is nothing new for them to learn. What makes
     * them special is only `system_role`, which lets the guest list find them
     * without guessing from a label the organizer is free to rename.
     *
     * Name is required, email is not. That split is deliberate: a door list
     * needs a name, while demanding eight email addresses from someone who is
     * booking for friends is how a table booking gets abandoned. The organizer
     * can still tick Required on the email if they want it.
     */
    const addAttendeeFields = () => {
        const tierIds = (newQuestionDefaults?.tier_ids as string[] | undefined) ?? []

        // The event already has the pair (on another ticket): switch THIS ticket
        // on for them rather than create a second pair the database will refuse.
        // They keep their id, so saving updates them in place, and the ticket
        // dialog's merge no longer counts them as another ticket's untouched rows.
        if (eventAttendeeFields.length > 0) {
            setQuestions(prev => [
                ...prev,
                ...eventAttendeeFields.map((q, i) => ({
                    ...q,
                    key: q.key || q.id || newKey(),
                    display_order: prev.length + i,
                    tier_ids: Array.from(new Set([...(q.tier_ids ?? []), ...tierIds])),
                })),
            ])
            return
        }

        const nameKey = newKey()
        setQuestions(prev => [
            ...prev,
            {
                key: nameKey,
                label: 'Attendee name',
                question_type: 'short_text',
                options: [],
                is_required: true,
                display_order: prev.length,
                tier_ids: tierIds,
                per_attendee: true,
                system_role: 'attendee_name',
                show_on_ticket: true,
            },
            {
                key: newKey(),
                label: 'Attendee email',
                question_type: 'short_text',
                options: [],
                is_required: false,
                display_order: prev.length + 1,
                tier_ids: tierIds,
                per_attendee: true,
                system_role: 'attendee_email',
                // An email address on a forwardable ticket link: off.
                show_on_ticket: false,
            },
        ])
    }

    const updateQuestion = (index: number, patch: Partial<RegistrationQuestion>) => {
        setQuestions(prev => prev.map((q, i) => i === index ? { ...q, ...patch } : q))
    }

    const removeQuestion = (index: number) => {
        setQuestions(prev => {
            const gone = prev[index].key
            return prev
                .filter((_, i) => i !== index)
                // Anything branching off the deleted question becomes unconditional
                // rather than invisible forever.
                .map(q => q.depends_on_key === gone
                    ? { ...q, depends_on_key: null, depends_on_values: [] }
                    : q)
                .map((q, i) => ({ ...q, display_order: i }))
        })
    }

    const moveQuestion = (index: number, direction: 'up' | 'down') => {
        const newIndex = direction === 'up' ? index - 1 : index + 1
        if (newIndex < 0 || newIndex >= questions.length) return
        setQuestions(prev => {
            const updated = [...prev]
            ;[updated[index], updated[newIndex]] = [updated[newIndex], updated[index]]
            return updated.map((q, i) => ({ ...q, display_order: i }))
        })
    }

    const addOption = (index: number) => {
        updateQuestion(index, { options: [...(questions[index].options || []), ''] })
    }

    const updateOption = (qIndex: number, oIndex: number, value: string) => {
        const q = questions[qIndex]
        const options = [...(q.options || [])]
        const previous = options[oIndex]
        options[oIndex] = value

        // Images are keyed by label, so a rename has to carry its picture over
        // or the option silently loses it mid-edit.
        let option_images = q.option_images
        if (previous !== value && option_images?.[previous]) {
            const { [previous]: moved, ...rest } = option_images
            option_images = value.trim() ? { ...rest, [value]: moved } : rest
        }
        updateQuestion(qIndex, { options, option_images })
    }

    const removeOption = (qIndex: number, oIndex: number) => {
        const q = questions[qIndex]
        const gone = q.options[oIndex]
        const options = q.options.filter((_, i) => i !== oIndex)
        const { [gone]: _dropped, ...option_images } = q.option_images ?? {}
        updateQuestion(qIndex, { options, option_images })
    }

    const setOptionImage = (qIndex: number, option: string, url: string) => {
        const current = questions[qIndex].option_images ?? {}
        const next = { ...current }
        if (url) next[option] = url
        else delete next[option]
        updateQuestion(qIndex, { option_images: next })
    }

    const handleSave = async () => {
        for (let i = 0; i < questions.length; i++) {
            const q = questions[i]
            if (!q.label.trim()) {
                toast({ title: 'Missing question text', description: `Question ${i + 1} needs a label.`, variant: 'destructive' })
                return
            }
            if (['single_choice', 'dropdown', 'multi_choice'].includes(q.question_type) && q.options.filter(o => o.trim()).length < 2) {
                toast({ title: 'Not enough options', description: `Question ${i + 1} needs at least 2 options.`, variant: 'destructive' })
                return
            }
            if (q.depends_on_key && !(q.depends_on_values || []).length) {
                toast({
                    title: 'Incomplete rule',
                    description: `Question ${i + 1} only shows conditionally, but no triggering answer is picked.`,
                    variant: 'destructive',
                })
                return
            }
        }

        setIsSaving(true)
        // No assertion here on purpose. `eventId!` would pass undefined straight
        // through to the server on a misconfigured mount, which is how a null
        // id reached a NOT NULL column once already.
        const result = saveFn
            ? await saveFn(questions)
            : eventId
                ? await saveRegistrationQuestions(eventId, questions)
                : { error: 'No event to save these questions to.' }
        setIsSaving(false)

        if (result.error) {
            toast({ title: 'Failed to save', description: result.error, variant: 'destructive' })
        } else {
            if (result.questions) {
                setQuestions(result.questions.map(q => ({ ...q, key: q.key || q.id || newKey() })))
            }
            toast({ title: 'Questions saved', description: `${questions.length} question${questions.length !== 1 ? 's' : ''} saved.` })
        }
    }

    async function changeLayout(next: 'stepper' | 'single') {
        const previous = layout
        setLayout(next)
        if (!eventId) return
        const res = await setRegistrationFormLayout(eventId, next)
        if (res?.error) {
            setLayout(previous)
            toast({ title: 'Could not change the layout', description: res.error, variant: 'destructive' })
        }
    }

    async function saveAttendeeHeading() {
        if (!eventId || attendeeHeading.trim() === savedAttendeeHeading.trim()) return
        setSavingHeading(true)
        const res = await setAttendeeHeading(eventId, attendeeHeading)
        setSavingHeading(false)
        if (res?.error) {
            toast({ title: 'Could not save the heading', description: res.error, variant: 'destructive' })
            return
        }
        setSavedAttendeeHeading(attendeeHeading.trim())
        toast({ title: 'Heading saved' })
    }

    async function changeDueDays(next: number | null) {
        if (!eventId) return
        const previous = dueDays
        setDueDays(next)
        const res = await setGuestDetailsDeadline(eventId, next)
        if (res?.error) {
            setDueDays(previous)
            toast({ title: 'Could not save the deadline', description: res.error, variant: 'destructive' })
        }
    }

    async function changeOrder(next: 'questions_first' | 'ticket_first') {
        // Create wizard: hand it up, it travels with the form.
        if (onOrderChange) { onOrderChange(next); return }
        if (!eventId) return
        const previous = savedOrder
        setSavedOrder(next)
        const res = await setRegistrationFlowOrder(eventId, next)
        if (res?.error) {
            setSavedOrder(previous)
            toast({ title: 'Could not change the order', description: res.error, variant: 'destructive' })
        }
    }

    const needsOptions = (type: QuestionType) =>
        type === 'single_choice' || type === 'dropdown' || type === 'multi_choice'

    /** Answers a question can branch on. */
    const answerValues = (q: RegistrationQuestion | undefined): string[] => {
        if (!q) return []
        if (q.question_type === 'checkbox') return ['true', 'false']
        return (q.options || []).map(o => o.trim()).filter(Boolean)
    }

    return (
        <div className="space-y-6">
            <div className="flex items-center justify-between">
                <div>
                    <h3 className="text-xl font-semibold">{heading ?? 'Registration Questions'}</h3>
                    <p className="text-sm text-muted-foreground mt-1">
                        {subheading ?? 'Attendees will answer these questions before completing their registration.'}
                    </p>
                </div>
                {!hideSave && (
                    <Button onClick={handleSave} disabled={isSaving}>
                        {isSaving ? <><Loader2 className="h-4 w-4 mr-2 animate-spin" />Saving…</> : 'Save Questions'}
                    </Button>
                )}
            </div>

            {/* How the form is presented to attendees. Event-wide. */}
            {showFormSettings && eventId && questions.length > 0 && (
                <Card className="p-4">
                    <Label className="text-sm font-medium">How attendees see this form</Label>
                    <div className="mt-3 grid gap-3 sm:grid-cols-2">
                        <button
                            type="button"
                            onClick={() => changeLayout('single')}
                            className={cn(
                                'flex items-start gap-3 rounded-lg border-2 p-3 text-left transition-colors',
                                layout === 'single' ? 'border-primary bg-primary/5' : 'border-border hover:border-primary/40'
                            )}
                        >
                            <Rows3 className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
                            <span>
                                <span className="block text-sm font-medium">One page</span>
                                <span className="block text-xs text-muted-foreground">
                                    Every question on a single scrolling form. Fastest to fill in.
                                </span>
                            </span>
                        </button>
                        <button
                            type="button"
                            onClick={() => changeLayout('stepper')}
                            className={cn(
                                'flex items-start gap-3 rounded-lg border-2 p-3 text-left transition-colors',
                                layout === 'stepper' ? 'border-primary bg-primary/5' : 'border-border hover:border-primary/40'
                            )}
                        >
                            <Layers className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
                            <span>
                                <span className="block text-sm font-medium">One question at a time</span>
                                <span className="block text-xs text-muted-foreground">
                                    Guided steps. Better for long consent text.
                                </span>
                            </span>
                        </button>
                    </div>
                </Card>
            )}

            {/* The heading over the per-person block at checkout. Only offered
                once a question is asked per person, since otherwise there is no
                such block to title. */}
            {showFormSettings && eventId && questions.some(q => q.per_attendee) && (
                <Card className="p-4">
                    <Label htmlFor="attendee-heading" className="text-sm font-medium">Heading for the per-person questions</Label>
                    <p className="mt-1 text-xs text-muted-foreground">
                        Shown at checkout above the questions each person answers. Leave it empty to use &ldquo;Who is coming?&rdquo;
                    </p>
                    <div className="mt-3 flex gap-2">
                        <Input
                            id="attendee-heading"
                            value={attendeeHeading}
                            maxLength={80}
                            placeholder="Who is coming?"
                            onChange={(e) => setAttendeeHeadingText(e.target.value)}
                            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void saveAttendeeHeading() } }}
                        />
                        <Button
                            type="button"
                            variant="outline"
                            onClick={() => void saveAttendeeHeading()}
                            disabled={savingHeading || attendeeHeading.trim() === savedAttendeeHeading.trim()}
                        >
                            {savingHeading ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Save'}
                        </Button>
                    </div>
                </Card>
            )}

            {/* Deadline for guests filling in their own details. Only offered once a
                question lets guests fill it in later. */}
            {showFormSettings && eventId && questions.some(q => q.per_attendee && q.answer_later) && (
                <Card className="p-4">
                    <Label className="text-sm font-medium">Guests must fill in their details by</Label>
                    <p className="mt-1 text-xs text-muted-foreground">
                        After this, their links stop accepting changes, so your list is final. Who is still missing
                        shows under Attendees, where you can remind the buyers.
                    </p>
                    <Select
                        value={dueDays === null ? 'event' : String(dueDays)}
                        onValueChange={(v) => void changeDueDays(v === 'event' ? null : Number(v))}
                    >
                        <SelectTrigger className="mt-3 w-full sm:w-72"><SelectValue /></SelectTrigger>
                        <SelectContent>
                            <SelectItem value="event">Until the event ends</SelectItem>
                            <SelectItem value="0">When the event starts</SelectItem>
                            <SelectItem value="1">1 day before the event</SelectItem>
                            <SelectItem value="2">2 days before the event</SelectItem>
                            <SelectItem value="3">3 days before the event</SelectItem>
                            <SelectItem value="7">1 week before the event</SelectItem>
                        </SelectContent>
                    </Select>
                </Card>
            )}

            {/* WHEN they are asked, not how. Deliberately after the presentation
                card: that one is a styling choice, this one changes where a
                registration row comes from and is worth reading second rather
                than skimmed past first. */}
            {showFormSettings && (eventId || onOrderChange) && questions.length > 0 && canOrderTicketFirst && (
                <Card className="p-4">
                    <Label className="text-sm font-medium">When attendees answer</Label>
                    <div className="mt-3 grid gap-3 sm:grid-cols-2">
                        <button
                            type="button"
                            onClick={() => changeOrder('questions_first')}
                            className={cn(
                                'flex items-start gap-3 rounded-lg border-2 p-3 text-left transition-colors',
                                order === 'questions_first' ? 'border-primary bg-primary/5' : 'border-border hover:border-primary/40'
                            )}
                        >
                            <ClipboardList className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
                            <span>
                                <span className="block text-sm font-medium">Before picking a ticket</span>
                                <span className="block text-xs text-muted-foreground">
                                    You collect names and answers from everyone who starts, even
                                    if they never pay.
                                </span>
                            </span>
                        </button>
                        <button
                            type="button"
                            onClick={() => changeOrder('ticket_first')}
                            className={cn(
                                'flex items-start gap-3 rounded-lg border-2 p-3 text-left transition-colors',
                                order === 'ticket_first' ? 'border-primary bg-primary/5' : 'border-border hover:border-primary/40'
                            )}
                        >
                            <Ticket className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
                            <span>
                                <span className="block text-sm font-medium">After picking a ticket</span>
                                <span className="block text-xs text-muted-foreground">
                                    Asked at checkout. Nobody lands on your list until they pay,
                                    so there is nothing to tidy up afterwards.
                                </span>
                            </span>
                        </button>
                    </div>
                    <p className="mt-3 text-xs text-muted-foreground">
                        {order === 'ticket_first'
                            ? 'Fewer contact details, a cleaner list.'
                            : 'More contact details, including people who never paid.'}
                    </p>
                </Card>
            )}

            {questions.length === 0 ? (
                <Card className="p-12 flex flex-col items-center justify-center text-center border-dashed">
                    <p className="text-muted-foreground mb-4">No questions yet. Add your first question below.</p>
                    <Button variant="outline" onClick={addQuestion}>
                        <Plus className="h-4 w-4 mr-2" />
                        Add Question
                    </Button>
                </Card>
            ) : (
                <div className="space-y-4">
                    {questions.map((q, index) => {
                        const qKey = q.key || String(index)
                        // Only EARLIER questions can control this one — a later
                        // question hasn't been answered yet when this one renders.
                        const candidates = questions
                            .slice(0, index)
                            .filter(c => BRANCHABLE.includes(c.question_type) && c.label.trim())
                        const controller = questions.find(c => c.key === q.depends_on_key)
                        const scoped = (q.tier_ids || []).length > 0
                        // Open by default when the question already carries a rule or
                        // media, and always for a section, whose image IS the point.
                        // An explicit toggle wins over that, so "Hide options" works
                        // rather than getting stuck open.
                        const autoOpen = !!q.depends_on_key || scoped || !!q.help_text
                            || !!q.help_image_url || isSection(q.question_type)
                        const advancedOn = openAdvanced[qKey] ?? autoOpen

                        return (
                        <Card key={qKey} className="p-5 space-y-4">
                            {/* Header row */}
                            <div className="flex items-center gap-2">
                                <GripVertical className="h-4 w-4 text-muted-foreground shrink-0" />
                                <span className="text-sm font-medium text-muted-foreground w-6 shrink-0">#{index + 1}</span>

                                <div className="flex-1 grid grid-cols-1 md:grid-cols-2 gap-3">
                                    <div>
                                        <Label className="text-xs mb-1 block">
                                            {isSection(q.question_type) ? 'Section title' : 'Question'}
                                        </Label>
                                        {/* Textarea, not Input. Organizers paste whole consent
                                            documents in here -- a participant waiver arrived as a
                                            5,875-character label -- and an <input> SILENTLY strips
                                            every newline on paste, so their paragraph breaks were
                                            destroyed before they ever reached the database. The
                                            column is text and the renderers preserve line breaks;
                                            this was the only place the formatting was being lost. */}
                                        <Textarea
                                            value={q.label}
                                            onChange={(e) => updateQuestion(index, { label: e.target.value })}
                                            rows={q.label.length > 180 ? 8 : 2}
                                            className="min-h-[38px] resize-y"
                                            placeholder={isSection(q.question_type)
                                                ? 'e.g. Size Chart'
                                                : "e.g. What's your job title?"}
                                        />
                                        {q.label.length > 400 && (
                                            <p className="text-xs text-muted-foreground mt-1">
                                                {q.label.length.toLocaleString()} characters. Long consent text
                                                is easier to manage as a Terms &amp; Conditions document on the
                                                event — it gets its own titled checkbox at checkout.
                                            </p>
                                        )}
                                    </div>
                                    <div>
                                        <Label className="text-xs mb-1 block">Type</Label>
                                        <Select
                                            value={q.question_type}
                                            onValueChange={(v) => updateQuestion(index, {
                                                question_type: v as QuestionType,
                                                options: needsOptions(v as QuestionType) ? (q.options.length ? q.options : ['', '']) : [],
                                                // A section takes no answer, so it can never be required —
                                                // the database rejects the combination outright.
                                                ...(isSection(v as QuestionType) ? { is_required: false } : {}),
                                            })}
                                        >
                                            <SelectTrigger>
                                                <SelectValue />
                                            </SelectTrigger>
                                            <SelectContent>
                                                {Object.entries(QUESTION_TYPE_LABELS)
                                                    // A section exists to carry a heading and an image.
                                                    // Where there is nowhere to store the image, offering
                                                    // it promises something the editor cannot deliver.
                                                    .filter(([value]) => advanced || value !== 'section')
                                                    .map(([value, label]) => (
                                                        <SelectItem key={value} value={value}>{label}</SelectItem>
                                                    ))}
                                            </SelectContent>
                                        </Select>
                                    </div>
                                </div>

                                {!isSection(q.question_type) && (
                                    <div className="flex flex-col items-center gap-1 shrink-0">
                                        <span className="text-xs text-muted-foreground">Required</span>
                                        <Switch
                                            checked={q.is_required}
                                            onCheckedChange={(checked) => updateQuestion(index, { is_required: checked })}
                                        />
                                    </div>
                                )}

                                <div className="flex flex-col gap-0.5 shrink-0">
                                    <button type="button" onClick={() => moveQuestion(index, 'up')} disabled={index === 0} className="p-0.5 text-muted-foreground hover:text-foreground disabled:opacity-30">
                                        <ChevronUp className="h-3 w-3" />
                                    </button>
                                    <button type="button" onClick={() => moveQuestion(index, 'down')} disabled={index === questions.length - 1} className="p-0.5 text-muted-foreground hover:text-foreground disabled:opacity-30">
                                        <ChevronDown className="h-3 w-3" />
                                    </button>
                                </div>

                                <button
                                    type="button"
                                    onClick={() => removeQuestion(index)}
                                    className="p-1.5 text-muted-foreground hover:text-destructive transition-colors shrink-0"
                                >
                                    <Trash2 className="h-4 w-4" />
                                </button>
                            </div>

                            {/* Options for single/multi choice */}
                            {needsOptions(q.question_type) && (
                                <div className="ml-8 space-y-2">
                                    <Label className="text-xs text-muted-foreground">Options</Label>
                                    {(q.options || []).map((opt, oIndex) => (
                                        <div key={oIndex} className="flex items-center gap-2">
                                            <Input
                                                value={opt}
                                                onChange={(e) => updateOption(index, oIndex, e.target.value)}
                                                placeholder={`Option ${oIndex + 1}`}
                                                className="max-w-sm"
                                            />
                                            {advanced && (
                                                <OptionImageButton
                                                    eventId={eventId}
                                                    option={opt}
                                                    url={q.option_images?.[opt] ?? ''}
                                                    onChange={(url) => setOptionImage(index, opt, url)}
                                                />
                                            )}
                                            <button
                                                type="button"
                                                onClick={() => removeOption(index, oIndex)}
                                                className="text-muted-foreground hover:text-destructive"
                                            >
                                                <Trash2 className="h-3.5 w-3.5" />
                                            </button>
                                        </div>
                                    ))}
                                    {advanced && (
                                        <p className="text-[11px] text-muted-foreground">
                                            Add a picture to an option and buyers pick from image cards
                                            instead of a dropdown.
                                        </p>
                                    )}
                                    <Button type="button" variant="outline" size="sm" onClick={() => addOption(index)}>
                                        <Plus className="h-3 w-3 mr-1" />
                                        Add Option
                                    </Button>
                                </div>
                            )}

                            {/* Summary chips so a rule is visible without opening anything */}
                            {(scoped || q.depends_on_key) && !advancedOn && (
                                <div className="ml-8 flex flex-wrap gap-2 text-xs">
                                    {scoped && (
                                        <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5">
                                            <Ticket className="h-3 w-3" /> Only some tiers
                                        </span>
                                    )}
                                    {q.depends_on_key && (
                                        <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5">
                                            <GitBranch className="h-3 w-3" /> Conditional
                                        </span>
                                    )}
                                </div>
                            )}

                            {advanced && (
                            <div className="ml-8">
                                <button
                                    type="button"
                                    onClick={() => setOpenAdvanced(p => ({ ...p, [qKey]: !advancedOn }))}
                                    className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
                                >
                                    <Settings2 className="h-3.5 w-3.5" />
                                    {advancedOn
                                        ? 'Hide options'
                                        : isSection(q.question_type) ? 'Image, tiers & rules' : 'Help image, tiers & rules'}
                                </button>
                            </div>
                            )}

                            {advanced && advancedOn && (
                                <div className="ml-8 space-y-5 rounded-lg border bg-muted/20 p-4">
                                    {/* Helper text + image */}
                                    <div className="space-y-2">
                                        <Label className="text-xs">Helper text <span className="text-muted-foreground">(optional)</span></Label>
                                        <Input
                                            value={q.help_text ?? ''}
                                            onChange={(e) => updateQuestion(index, { help_text: e.target.value })}
                                            placeholder="e.g. Measure across the chest, laid flat."
                                        />
                                    </div>

                                    <HelpImageField
                                        eventId={eventId}
                                        url={q.help_image_url ?? ''}
                                        onChange={(url) => updateQuestion(index, { help_image_url: url })}
                                    />

                                    {/* Tier scoping */}
                                    {!!tiers?.length && (
                                        <div className="space-y-2">
                                            <Label className="text-xs flex items-center gap-1.5">
                                                <Ticket className="h-3.5 w-3.5" /> Which ticket types is this asked for?
                                            </Label>
                                            <p className="text-[11px] text-muted-foreground">
                                                Leave all unticked to ask everyone. Tier-only questions are asked at
                                                checkout, once the buyer has picked their ticket.
                                            </p>
                                            <div className="flex flex-wrap gap-2 pt-1">
                                                {tiers.map(t => {
                                                    const on = (q.tier_ids || []).includes(t.id)
                                                    return (
                                                        <button
                                                            key={t.id}
                                                            type="button"
                                                            onClick={() => updateQuestion(index, {
                                                                tier_ids: on
                                                                    ? (q.tier_ids || []).filter(id => id !== t.id)
                                                                    : [...(q.tier_ids || []), t.id],
                                                            })}
                                                            className={cn(
                                                                'rounded-full border px-3 py-1 text-xs transition-colors',
                                                                on ? 'border-primary bg-primary text-primary-foreground'
                                                                   : 'border-border hover:border-primary/40'
                                                            )}
                                                        >
                                                            {t.name}
                                                        </button>
                                                    )
                                                })}
                                            </div>
                                        </div>
                                    )}

                                    {/* WHO answers, as an explicit either/or rather than a
                                        switch.

                                        It was "Ask this for every ticket" with an on/off
                                        toggle, sitting directly under "Only ask this for
                                        certain tickets". Read together those two lines
                                        contradict each other -- certain tickets, then every
                                        ticket -- because both say "tickets" while meaning
                                        different things: the one above picks a ticket TYPE,
                                        this one picks how many times the question is asked.
                                        Neither label says "tickets" that way any more.

                                        Hidden on a section header, which takes no answer. */}
                                    {q.question_type !== 'section' && (
                                        <div className="space-y-2">
                                            <Label className="text-xs flex items-center gap-1.5">
                                                <Users className="h-3.5 w-3.5" /> Who answers this?
                                            </Label>
                                            <div className="grid gap-2 sm:grid-cols-2">
                                                <button
                                                    type="button"
                                                    onClick={() => updateQuestion(index, { per_attendee: false })}
                                                    className={cn(
                                                        'flex items-start gap-2.5 rounded-lg border-2 p-3 text-left transition-colors',
                                                        !q.per_attendee
                                                            ? 'border-primary bg-primary/5'
                                                            : 'border-border hover:border-primary/40'
                                                    )}
                                                >
                                                    <User className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
                                                    <span>
                                                        <span className="block text-sm font-medium">The buyer, once</span>
                                                        <span className="block text-xs text-muted-foreground">
                                                            One answer for the whole order, however many they buy.
                                                        </span>
                                                    </span>
                                                </button>
                                                <button
                                                    type="button"
                                                    onClick={() => updateQuestion(index, { per_attendee: true })}
                                                    className={cn(
                                                        'flex items-start gap-2.5 rounded-lg border-2 p-3 text-left transition-colors',
                                                        q.per_attendee
                                                            ? 'border-primary bg-primary/5'
                                                            : 'border-border hover:border-primary/40'
                                                    )}
                                                >
                                                    <Users className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
                                                    <span>
                                                        <span className="block text-sm font-medium">Each person attending</span>
                                                        <span className="block text-xs text-muted-foreground">
                                                            {(() => {
                                                                // Say the REAL number. The old copy read
                                                                // "someone buying four answers it four times",
                                                                // written when one ticket meant one person. On a
                                                                // "Table - 8 Pax" that is simply false: ONE
                                                                // booking asks eight times. It was describing the
                                                                // wrong thing on exactly the tier it matters for.
                                                                const scoped = (q.tier_ids || [])
                                                                    .map(id => (tiers || []).find(t => t.id === id))
                                                                    .filter(Boolean) as Tier[]
                                                                const admits = scoped.map(t => Math.max(1, Number(t.admits_count ?? 1) || 1))
                                                                const allSame = admits.length > 0 && admits.every(a => a === admits[0])

                                                                if (allSame && admits[0] > 1) {
                                                                    return `This ticket admits ${admits[0]} people, so one booking asks ${admits[0]} times.`
                                                                }
                                                                if (admits.some(a => a > 1)) {
                                                                    // Mixed scoping: quoting any single number
                                                                    // would be wrong for the other tiers.
                                                                    return 'Asked once for every person admitted, which differs between the tickets you picked.'
                                                                }
                                                                return 'Someone buying four tickets answers it four times. For a drink, a meal, a shirt size.'
                                                            })()}
                                                        </span>
                                                    </span>
                                                </button>
                                            </div>
                                            {q.per_attendee && (
                                                <div className="flex items-start justify-between gap-3 rounded-lg border p-3">
                                                    <div>
                                                        <p className="text-xs font-medium">Let each guest fill this in themselves</p>
                                                        <p className="mt-1 text-[11px] text-muted-foreground">
                                                            The buyer answers only for themselves at checkout, then gets a link to send each friend.
                                                            Leave this off for anything you need before payment, like a waiver or an ID.
                                                            Tables (one ticket for several people) are always answered at checkout.
                                                        </p>
                                                    </div>
                                                    <Switch
                                                        checked={!!q.answer_later}
                                                        onCheckedChange={(checked) => updateQuestion(index, { answer_later: checked })}
                                                    />
                                                </div>
                                            )}
                                        </div>
                                    )}

                                    {/* Print the answer on the ticket + scanner. Not offered
                                        for a section (no answer) or a file (a link to a
                                        private upload has no business on a ticket). */}
                                    {q.question_type !== 'section' && q.question_type !== 'file' && (
                                        <div className="flex items-start justify-between gap-3 rounded-lg border p-3">
                                            <div>
                                                <Label className="text-xs flex items-center gap-1.5">
                                                    <Ticket className="h-3.5 w-3.5" /> Show the answer on the ticket
                                                </Label>
                                                <p className="mt-1 text-[11px] text-muted-foreground">
                                                    {q.per_attendee
                                                        ? "Each person's answer appears on their own ticket and when it's scanned at the door. Good for a drink or a meal."
                                                        : "The answer appears on every ticket in the order and when it's scanned at the door."}
                                                    {' '}Leave this off for anything private, like a phone number.
                                                </p>
                                            </div>
                                            <Switch
                                                checked={!!q.show_on_ticket}
                                                onCheckedChange={(checked) => updateQuestion(index, { show_on_ticket: checked })}
                                            />
                                        </div>
                                    )}

                                    {/* Conditional display */}
                                    <div className="space-y-2">
                                        <Label className="text-xs flex items-center gap-1.5">
                                            <GitBranch className="h-3.5 w-3.5" /> Only show this if…
                                        </Label>
                                        {candidates.length === 0 ? (
                                            <p className="text-[11px] text-muted-foreground">
                                                Add a choice or yes/no question above this one to branch off it.
                                            </p>
                                        ) : (
                                            <>
                                                <Select
                                                    value={q.depends_on_key ?? 'none'}
                                                    onValueChange={(v) => updateQuestion(index, {
                                                        depends_on_key: v === 'none' ? null : v,
                                                        depends_on_values: [],
                                                    })}
                                                >
                                                    <SelectTrigger className="max-w-sm">
                                                        <SelectValue />
                                                    </SelectTrigger>
                                                    <SelectContent>
                                                        <SelectItem value="none">Always show</SelectItem>
                                                        {candidates.map(c => (
                                                            <SelectItem key={c.key} value={c.key!}>
                                                                {c.label.slice(0, 60)}
                                                            </SelectItem>
                                                        ))}
                                                    </SelectContent>
                                                </Select>

                                                {q.depends_on_key && (
                                                    <div className="space-y-1.5 pt-1">
                                                        <p className="text-[11px] text-muted-foreground">…is answered with any of:</p>
                                                        <div className="flex flex-wrap gap-2">
                                                            {answerValues(controller).map(val => {
                                                                const on = (q.depends_on_values || []).includes(val)
                                                                return (
                                                                    <button
                                                                        key={val}
                                                                        type="button"
                                                                        onClick={() => updateQuestion(index, {
                                                                            depends_on_values: on
                                                                                ? (q.depends_on_values || []).filter(v => v !== val)
                                                                                : [...(q.depends_on_values || []), val],
                                                                        })}
                                                                        className={cn(
                                                                            'rounded-full border px-3 py-1 text-xs transition-colors',
                                                                            on ? 'border-primary bg-primary text-primary-foreground'
                                                                               : 'border-border hover:border-primary/40'
                                                                        )}
                                                                    >
                                                                        {controller?.question_type === 'checkbox'
                                                                            ? (val === 'true' ? 'Yes' : 'No')
                                                                            : val}
                                                                    </button>
                                                                )
                                                            })}
                                                        </div>
                                                    </div>
                                                )}
                                            </>
                                        )}
                                    </div>
                                </div>
                            )}
                        </Card>
                        )
                    })}

                    {/* Only inside a ticket's dialog (newQuestionDefaults is what
                        marks that), and only until the fields exist. */}
                    {/* Hidden too when the event's pair already applies to every
                        ticket (no tier scoping): this ticket asks them already. */}
                    {newQuestionDefaults && !hasAttendeeFields
                        && !eventAttendeeFields.some(q => q.system_role === 'attendee_name' && (q.tier_ids ?? []).length === 0) && (
                        <Button variant="outline" onClick={addAttendeeFields} className="w-full">
                            <Users className="h-4 w-4 mr-2" />
                            Collect every attendee&apos;s name
                        </Button>
                    )}

                    <Button variant="outline" onClick={addQuestion} className="w-full">
                        <Plus className="h-4 w-4 mr-2" />
                        Add Question
                    </Button>
                </div>
            )}
        </div>
    )
}

// ─── Helper image ────────────────────────────────────────────────────────────
// A size chart is the motivating case: "Finisher shirt size" is unanswerable
// without the chart sitting next to it.
function HelpImageField({ eventId, url, onChange }: {
    eventId?: string
    url: string
    onChange: (url: string) => void
}) {
    const { toast } = useToast()
    const inputRef = useRef<HTMLInputElement>(null)
    const [busy, setBusy] = useState(false)

    if (!eventId) return null

    async function pick(file: File) {
        setBusy(true)
        const fd = new FormData()
        fd.append('file', file)
        const res = await uploadQuestionHelpImage(eventId!, fd)
        setBusy(false)
        if (res.error || !res.url) {
            toast({ title: 'Upload failed', description: res.error, variant: 'destructive' })
            return
        }
        onChange(res.url)
    }

    return (
        <div className="space-y-2">
            <Label className="text-xs flex items-center gap-1.5">
                <ImagePlus className="h-3.5 w-3.5" /> Helper image <span className="text-muted-foreground">(size chart, sample ID…)</span>
            </Label>

            <input
                ref={inputRef}
                type="file"
                accept="image/jpeg,image/png,image/webp"
                className="hidden"
                onChange={(e) => { const f = e.target.files?.[0]; if (f) pick(f); e.target.value = '' }}
            />

            {url ? (
                <div className="flex items-start gap-3">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={url} alt="Helper" className="max-h-24 rounded-md border object-contain" />
                    <Button type="button" variant="ghost" size="sm" onClick={() => onChange('')}>
                        <X className="h-3.5 w-3.5 mr-1" /> Remove
                    </Button>
                </div>
            ) : (
                <Button
                    type="button" variant="outline" size="sm"
                    disabled={busy} onClick={() => inputRef.current?.click()}
                >
                    {busy
                        ? <><Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />Uploading…</>
                        : <><ImagePlus className="h-3.5 w-3.5 mr-1.5" />Add image</>}
                </Button>
            )}
        </div>
    )
}

// ─── Per-option picture ──────────────────────────────────────────────────────
// Small on purpose: it sits inline next to the option's text field, so it shows
// a thumbnail when set and a single icon button when not.
function OptionImageButton({ eventId, option, url, onChange }: {
    eventId?: string
    option: string
    url: string
    onChange: (url: string) => void
}) {
    const { toast } = useToast()
    const inputRef = useRef<HTMLInputElement>(null)
    const [busy, setBusy] = useState(false)

    // Nowhere to upload to, and nothing to key the picture on.
    if (!eventId || !option.trim()) return null

    async function pick(file: File) {
        setBusy(true)
        const fd = new FormData()
        fd.append('file', file)
        const res = await uploadQuestionHelpImage(eventId!, fd)
        setBusy(false)
        if (res.error || !res.url) {
            toast({ title: 'Upload failed', description: res.error, variant: 'destructive' })
            return
        }
        onChange(res.url)
    }

    return (
        <div className="flex items-center gap-1.5 shrink-0">
            <input
                ref={inputRef}
                type="file"
                accept="image/jpeg,image/png,image/webp"
                className="hidden"
                onChange={(e) => { const f = e.target.files?.[0]; if (f) pick(f); e.target.value = '' }}
            />
            {url ? (
                <>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={url} alt={option} className="h-8 w-8 rounded border object-cover" />
                    <button
                        type="button"
                        onClick={() => onChange('')}
                        className="text-muted-foreground hover:text-destructive"
                        title={`Remove the picture for "${option}"`}
                    >
                        <X className="h-3.5 w-3.5" />
                    </button>
                </>
            ) : (
                <button
                    type="button"
                    disabled={busy}
                    onClick={() => inputRef.current?.click()}
                    className="text-muted-foreground hover:text-foreground disabled:opacity-40"
                    title={`Add a picture for "${option}"`}
                >
                    {busy
                        ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        : <ImagePlus className="h-3.5 w-3.5" />}
                </button>
            )}
        </div>
    )
}
