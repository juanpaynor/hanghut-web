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
    Settings2, ImagePlus, X, GitBranch, Ticket, Rows3, Layers, ClipboardList, Users,
} from 'lucide-react'
import { useToast } from '@/hooks/use-toast'
import { Switch } from '@/components/ui/switch'
import { saveRegistrationQuestions, uploadQuestionHelpImage } from '@/lib/organizer/registration-actions'
import { setRegistrationFlowOrder, setRegistrationFormLayout } from '@/lib/organizer/registration-layout-actions'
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
     * Ask this once for EVERY ticket in the order instead of once per purchase.
     *
     * The case it exists for: a festival selling a tier that includes a drink
     * needs each holder's own choice, not one for the whole group.
     */
    per_attendee?: boolean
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

interface Tier { id: string; name: string; price?: number | string }

interface Props {
    eventId?: string
    initialQuestions: RegistrationQuestion[]
    /** Ticket tiers, so a question can be scoped to some of them. Omitted for
     *  experiences, which have no tiers — the scoping UI hides itself. */
    tiers?: Tier[]
    /** 'stepper' asks one question per screen; 'single' shows the whole form at once. */
    initialFormLayout?: 'stepper' | 'single'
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
}

export function RegistrationQuestionsManager({
    eventId, initialQuestions, tiers, initialFormLayout, initialFlowOrder, canOrderTicketFirst,
    orderValue, onOrderChange,
    saveFn, heading, subheading, onChange, hideSave, advanced = true,
}: Props) {
    const { toast } = useToast()
    const [questions, setQuestions] = useState<RegistrationQuestion[]>(
        () => initialQuestions.map(q => ({ ...q, key: q.key || q.id || newKey() }))
    )
    const [isSaving, setIsSaving] = useState(false)
    // undefined = follow the auto rule below; true/false = the organizer decided.
    const [openAdvanced, setOpenAdvanced] = useState<Record<string, boolean | undefined>>({})
    const [layout, setLayout] = useState<'stepper' | 'single'>(initialFormLayout ?? 'stepper')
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
        setQuestions(prev => [
            ...prev,
            {
                key: newKey(),
                label: '',
                question_type: 'short_text',
                options: [],
                is_required: false,
                display_order: prev.length,
            }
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

            {/* How the form is presented to attendees. */}
            {eventId && questions.length > 0 && (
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

            {/* WHEN they are asked, not how. Deliberately after the presentation
                card: that one is a styling choice, this one changes where a
                registration row comes from and is worth reading second rather
                than skimmed past first. */}
            {(eventId || onOrderChange) && questions.length > 0 && canOrderTicketFirst && (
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
                                                <Ticket className="h-3.5 w-3.5" /> Only ask this for certain tickets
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

                                    {/* Per-attendee. Hidden on a section header, which
                                        takes no answer and so cannot be per-ticket. */}
                                    {q.question_type !== 'section' && (
                                        <div className="flex items-start justify-between gap-4 rounded-lg border p-3">
                                            <div className="min-w-0">
                                                <Label className="text-xs flex items-center gap-1.5">
                                                    <Users className="h-3.5 w-3.5" /> Ask this for every ticket
                                                </Label>
                                                <p className="mt-1 text-[11px] text-muted-foreground">
                                                    Off: asked once per order, however many tickets they buy.
                                                    On: asked separately for each ticket, so someone buying four
                                                    answers it four times. Use this for anything personal to the
                                                    ticket holder, like a drink choice, a meal or a shirt size.
                                                </p>
                                            </div>
                                            <Switch
                                                className="shrink-0"
                                                checked={!!q.per_attendee}
                                                onCheckedChange={(v) => updateQuestion(index, { per_attendee: v })}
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
