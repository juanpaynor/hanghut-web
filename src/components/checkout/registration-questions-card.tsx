'use client'

import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card'
import { ClipboardList } from 'lucide-react'
import { RegistrationFileInput } from '@/components/events/registration-file-input'
import { QuestionHelp } from '@/components/events/question-help'
import { isSectionBlock } from '@/lib/events/question-visibility'
import { OptionImagePicker, hasOptionImages } from '@/components/events/option-image-picker'
import { answerKey, fieldId } from '@/lib/events/attendee-answer-key'

interface RegistrationQuestion {
    id: string
    label: string
    question_type: 'short_text' | 'long_text' | 'single_choice' | 'multi_choice' | 'checkbox' | 'social_profile' | 'url' | 'company' | 'file' | 'date' | 'dropdown' | 'section'
    options: string[] | null
    is_required: boolean
    display_order: number
    help_text?: string | null
    help_image_url?: string | null
    tier_ids?: string[] | null
    option_images?: Record<string, string> | null
    per_attendee?: boolean | null
}

interface Props {
    /** Needed to mint an upload URL for file questions. */
    eventId: string
    registrationQuestions: RegistrationQuestion[]
    regAnswers: Record<string, any>
    setRegAnswers: React.Dispatch<React.SetStateAction<Record<string, any>>>
    requireApproval: boolean
    /** True when the buyer already registered and these are only the questions
     *  that depend on the ticket they just picked. */
    tierOnly?: boolean
    /**
     * Render only the fields, with no Card around them.
     *
     * The attendee detail link shows one of these per ticket inside its own
     * per-attendee card; nesting this component's Card in that one gives a
     * double border and a redundant "Registration Questions" heading above
     * every slot. The field rendering is the part worth sharing, so that is
     * what `bare` leaves behind.
     */
    bare?: boolean
    /**
     * Which ticket in the order this block is collecting for, 1-based.
     *
     * Omitted (the default) means order-level: one set of answers for the whole
     * purchase, exactly as before. Set, and every answer in this block is
     * namespaced by `answerKey` so N blocks can share one question id without
     * overwriting each other.
     */
    attendeeIndex?: number
}

/**
 * Controlled, presentational registration-questions form. Extracted from
 * CheckoutClient and lazy-loaded so the ~60% of checkouts that never require
 * approval / custom questions don't ship this code. The parent still owns
 * `regAnswers` and feeds it to the payment flow — behavior is unchanged.
 */
export function RegistrationQuestionsCard({ eventId, registrationQuestions, regAnswers, setRegAnswers, requireApproval, tierOnly, bare, attendeeIndex }: Props) {
    const fields = (
            <div className="space-y-5">
                {registrationQuestions.map((q) => {
                    // `ak` addresses this question's ANSWER, `fid` its DOM node.
                    // Both carry the attendee index when there is one; see
                    // attendee-answer-key.ts for why they are not the same string.
                    const ak = answerKey(q.id, attendeeIndex)
                    const fid = fieldId(q.id, attendeeIndex)
                    return (
                    <div key={ak} className="space-y-2">
                        {isSectionBlock(q) ? (
                            <h4 className="text-base font-semibold tracking-tight">{q.label}</h4>
                        ) : (
                            <Label htmlFor={fid}>
                                {q.label}
                                {q.is_required && <span className="text-destructive ml-1">*</span>}
                            </Label>
                        )}
                        <QuestionHelp text={q.help_text} imageUrl={q.help_image_url} />

                        {hasOptionImages(q.option_images) && q.options
                            && ['single_choice', 'dropdown', 'multi_choice'].includes(q.question_type) && (
                            <OptionImagePicker
                                options={q.options}
                                images={q.option_images as Record<string, string>}
                                multiple={q.question_type === 'multi_choice'}
                                value={q.question_type === 'multi_choice'
                                    ? (Array.isArray(regAnswers[ak]) ? regAnswers[ak] : [])
                                    : (regAnswers[ak] ?? '')}
                                onChange={(v) => setRegAnswers(prev => ({ ...prev, [ak]: v }))}
                            />
                        )}

                        {!hasOptionImages(q.option_images) && q.question_type === 'dropdown' && q.options && (
                            <select
                                id={fid}
                                value={regAnswers[ak] ?? ''}
                                onChange={(e) => setRegAnswers(prev => ({ ...prev, [ak]: e.target.value }))}
                                className="w-full rounded-md border border-input bg-muted/30 px-3 py-2 text-sm ring-offset-background focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                            >
                                <option value="">Choose…</option>
                                {q.options.map((opt) => <option key={opt} value={opt}>{opt}</option>)}
                            </select>
                        )}

                        {q.question_type === 'date' && (
                            <Input
                                id={fid}
                                type="date"
                                value={regAnswers[ak] ?? ''}
                                onChange={(e) => setRegAnswers(prev => ({ ...prev, [ak]: e.target.value }))}
                                className="bg-muted/30"
                            />
                        )}

                        {q.question_type === 'file' && (
                            <RegistrationFileInput
                                eventId={eventId}
                                questionId={q.id}
                                value={regAnswers[ak] ?? ''}
                                onChange={(v) => setRegAnswers(prev => ({ ...prev, [ak]: v }))}
                            />
                        )}
                        {(q.question_type === 'short_text' || q.question_type === 'url' || q.question_type === 'social_profile' || q.question_type === 'company') && (
                            <Input
                                id={fid}
                                placeholder={
                                    q.question_type === 'url' ? 'https://...'
                                    : q.question_type === 'social_profile' ? '@username'
                                    : q.question_type === 'company' ? 'Company name'
                                    : ''
                                }
                                value={regAnswers[ak] ?? ''}
                                onChange={(e) => setRegAnswers(prev => ({ ...prev, [ak]: e.target.value }))}
                                className="bg-muted/30"
                            />
                        )}
                        {q.question_type === 'long_text' && (
                            <textarea
                                id={fid}
                                rows={3}
                                className="w-full rounded-md border border-input bg-muted/30 px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                                value={regAnswers[ak] ?? ''}
                                onChange={(e) => setRegAnswers(prev => ({ ...prev, [ak]: e.target.value }))}
                            />
                        )}
                        {!hasOptionImages(q.option_images) && q.question_type === 'single_choice' && q.options && (
                            <div className="space-y-2">
                                {q.options.map((opt) => (
                                    <Label key={opt} className="flex items-center gap-3 cursor-pointer font-normal">
                                        <input
                                            type="radio"
                                            name={fid}
                                            value={opt}
                                            checked={regAnswers[ak] === opt}
                                            onChange={() => setRegAnswers(prev => ({ ...prev, [ak]: opt }))}
                                            className="h-4 w-4 text-primary"
                                        />
                                        {opt}
                                    </Label>
                                ))}
                            </div>
                        )}
                        {!hasOptionImages(q.option_images) && q.question_type === 'multi_choice' && q.options && (
                            <div className="space-y-2">
                                {q.options.map((opt) => (
                                    <Label key={opt} className="flex items-center gap-3 cursor-pointer font-normal">
                                        <input
                                            type="checkbox"
                                            checked={Array.isArray(regAnswers[ak]) && regAnswers[ak].includes(opt)}
                                            onChange={(e) => {
                                                const current: string[] = Array.isArray(regAnswers[ak]) ? regAnswers[ak] : []
                                                setRegAnswers(prev => ({
                                                    ...prev,
                                                    [ak]: e.target.checked
                                                        ? [...current, opt]
                                                        : current.filter(v => v !== opt)
                                                }))
                                            }}
                                            className="h-4 w-4 rounded text-primary"
                                        />
                                        {opt}
                                    </Label>
                                ))}
                            </div>
                        )}
                        {q.question_type === 'checkbox' && (
                            <Label className="flex items-center gap-3 cursor-pointer font-normal">
                                <input
                                    type="checkbox"
                                    checked={!!regAnswers[ak]}
                                    onChange={(e) => setRegAnswers(prev => ({ ...prev, [ak]: e.target.checked }))}
                                    className="h-4 w-4 rounded text-primary"
                                />
                                {q.label}
                            </Label>
                        )}
                    </div>
                    )
                })}
                {requireApproval && (
                    <div className="flex items-start gap-2 text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg p-3">
                        <span className="text-base leading-none">⏳</span>
                        <p>This event requires organizer approval. After submitting, you&apos;ll be notified by email when your registration is reviewed.</p>
                    </div>
                )}
            </div>
    )

    if (bare) return fields

    return (
        <Card className="border-border/50 shadow-xs">
            <CardHeader>
                <CardTitle className="flex items-center gap-2 text-primary">
                    <ClipboardList className="w-5 h-5" />
                    {tierOnly ? 'A few more details' : 'Registration Questions'}
                </CardTitle>
                <CardDescription>
                    {tierOnly
                        ? 'These apply to the ticket you picked.'
                        : requireApproval
                            ? 'The organizer requires approval for this event. Please answer the questions below.'
                            : 'Please answer the following questions to complete your registration.'}
                </CardDescription>
            </CardHeader>
            <CardContent>{fields}</CardContent>
        </Card>
    )
}
