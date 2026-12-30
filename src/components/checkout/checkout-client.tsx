'use client'

import { useState, useRef, useEffect, useMemo, memo } from 'react'
import { normalizeEmail, emailFormatError, suggestEmail } from '@/lib/email/validate'
import dynamic from 'next/dynamic'
import Image from 'next/image'
import { createClient } from '@/lib/supabase/client'
import { trackEventInteraction } from '@/lib/analytics/track-event'
import { JoinHangHutPrompt } from '@/components/checkout/join-hanghut-prompt'
import { getStoredAttribution } from '@/lib/tracking'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card'
import { Separator } from '@/components/ui/separator'
import { Calendar, MapPin, Ticket, ShieldCheck, Loader2, ArrowRight, Lock, Mail, Phone, User, LogIn, Crown, Tag, Info } from 'lucide-react'
import { format } from 'date-fns'
import { useToast } from '@/hooks/use-toast'
import { useRouter, useSearchParams } from 'next/navigation'
import { Badge } from '@/components/ui/badge'

import { validatePromoCode } from '@/lib/organizer/promo-actions'
import { subscribeGuestToNewsletter } from '@/lib/marketing/actions'
import { hexToHsl } from '@/lib/utils'
import { resolvePlatformPct, resolveFixedFee, computePassedFees } from '@/lib/payment/platform-fees'
import { CheckCircle2, ClipboardList, Armchair } from 'lucide-react'
import { formatEventShortWithEnd } from '@/lib/datetime'
import { useSeatHoldTimer, SeatHoldTimer } from '@/components/events/seat-hold-timer'
import { visibleQuestions, tierOnlyQuestions, isSectionBlock } from '@/lib/events/question-visibility'
import { answerKey } from '@/lib/events/attendee-answer-key'
import {
    answersToFormState,
    fetchResumableRegistration,
    forgetRegistration,
    rememberRegistration,
    rememberedRegistrationId,
    rememberedPresaleToken,
} from '@/lib/events/resume-registration'
import type { TermsDocument } from '@/lib/legal/terms-documents'
import { PLATFORM_TERMS_VERSION } from '@/lib/legal/terms-version'

// Conditionally rendered (approval/invite events or events with custom questions),
// so it's code-split: normal checkouts never load this chunk. Default SSR keeps
// the form server-rendered (no flash) when it IS shown.
const RegistrationQuestionsCard = dynamic(
    () => import('./registration-questions-card').then(m => m.RegistrationQuestionsCard)
)

/**
 * One person's fields, memoised so typing in one does not re-render the rest.
 *
 * THE PROBLEM THIS SOLVES. Every answer on the page lives in a single
 * `regAnswers` object held by CheckoutClient, so each keystroke replaces that
 * object and re-renders every input mounted under it. That was invisible while
 * a question was asked once per order — two inputs. It is not invisible now: a
 * tier admitting 11 people, bought twice, is 22 people and 44 controlled
 * inputs, all re-rendering on every letter typed. On a mid-range phone that is
 * felt as lag, in the middle of checkout, right before the pay button.
 *
 * The comparator reads the shared object but compares only THIS slot's values,
 * so a change to person 7 re-renders person 7 alone. Everything else it depends
 * on is already stable: `questions` is a useMemo, `setRegAnswers` is a setState
 * function, and the index and event id do not move.
 *
 * Note the `questions.every(...)`: comparing the whole `regAnswers` object by
 * reference would never match, and comparing it deeply would cost more than the
 * render it saves.
 */
const AttendeeSlotFields = memo(
    function AttendeeSlotFields({ eventId, questions, regAnswers, setRegAnswers, attendeeIndex }: {
        eventId: string
        questions: any[]
        regAnswers: Record<string, any>
        setRegAnswers: React.Dispatch<React.SetStateAction<Record<string, any>>>
        attendeeIndex: number
    }) {
        return (
            <RegistrationQuestionsCard
                eventId={eventId}
                registrationQuestions={questions}
                regAnswers={regAnswers}
                setRegAnswers={setRegAnswers}
                requireApproval={false}
                attendeeIndex={attendeeIndex}
                bare
            />
        )
    },
    (prev, next) =>
        prev.eventId === next.eventId
        && prev.attendeeIndex === next.attendeeIndex
        && prev.setRegAnswers === next.setRegAnswers
        // Compare the question LIST BY ID, not by reference.
        //
        // `attendeeQuestions` derives from `questionsToAsk`, whose useMemo
        // depends on regAnswers -- it has to, because a conditional question
        // appears or disappears based on an answer. So it is a brand new array
        // on every keystroke, and `prev.questions === next.questions` would be
        // false every single time, defeating this memo entirely and leaving the
        // lag exactly where it was. Ids are what actually matter here: if the
        // same questions are on screen in the same order, this block does not
        // need to re-render.
        && prev.questions.length === next.questions.length
        && prev.questions.every((q, i) => q.id === next.questions[i].id)
        && prev.questions.every(q => {
            const k = answerKey(q.id, prev.attendeeIndex)
            return prev.regAnswers[k] === next.regAnswers[k]
        })
)

interface RegistrationQuestion {
    id: string
    label: string
    question_type: 'short_text' | 'long_text' | 'single_choice' | 'multi_choice' | 'checkbox' | 'social_profile' | 'url' | 'company' | 'file' | 'date' | 'dropdown' | 'section'
    options: string[] | null
    is_required: boolean
    display_order: number
    help_text?: string | null
    help_image_url?: string | null
    depends_on_question_id?: string | null
    depends_on_values?: string[] | null
    tier_ids?: string[] | null
    option_images?: Record<string, string> | null
    /** Ask this once per TICKET rather than once per order. */
    per_attendee?: boolean | null
    /** Per-person question the buyer answers only for THEMSELVES; friends fill theirs in later. */
    answer_later?: boolean | null
    /** Marks the auto-created attendee Name / Email fields. */
    system_role?: 'attendee_name' | 'attendee_email' | null
}

interface SubscriberDiscount {
    has_discount: boolean
    discount_type?: 'fixed_price' | 'percentage'
    discount_value?: number
    original_price?: number
    discounted_price?: number
    max_tickets?: number
}

interface CheckoutClientProps {
    event: any
    quantity: number
    user: any
    tier: {
        id: string | null
        name: string
        price: number
        quantity_total: number
        quantity_sold: number
        /** People admitted by ONE ticket. 1 normally; 8 for a "Table - 8 Pax". */
        admits_count?: number | null
    }
    customTos?: string | null
    /** Additional, separately-accepted documents (waiver, privacy consent, …). */
    termsDocuments?: TermsDocument[]
    organizerName?: string
    registrationQuestions?: RegistrationQuestion[]
    subscriberDiscount?: SubscriberDiscount | null
    selectedSeatIds?: string[]
    /** Display labels for the held seats (section / row / number). */
    selectedSeats?: { id: string; label: string; row: string; seat: number; section: string }[]
    /** How the picker arranged them: 'row' = together, else the split shape. */
    seatArrangement?: { together: string; split: number[] } | null
    /**
     * Multi-night seated events: the night these seats are for, already checked
     * by the checkout page. Null on every other order, which then sends no
     * occurrence_id and takes exactly the path it always has.
     */
    night?: { id: string; label: string } | null
    /** Server-resolved approved registration for this buyer (returning approved users). */
    approvedRegistrationId?: string | null
    /** Organizer's heading over the per-person questions. Default "Who is coming?". */
    attendeeHeading?: string | null
}

export function CheckoutClient({ event, quantity, user, tier, customTos, termsDocuments = [], organizerName, registrationQuestions = [], subscriberDiscount = null, selectedSeatIds = [], selectedSeats = [], seatArrangement = null, night = null, approvedRegistrationId: serverApprovedRegistrationId = null, attendeeHeading = null }: CheckoutClientProps) {
    const router = useRouter()
    const searchParams = useSearchParams()
    const { toast } = useToast()
    const [isLoading, setIsLoading] = useState(false)

    // Embed mode detection — force guest checkout if embedded
    const isEmbed = searchParams.get('embed') === 'true'
    const effectiveUser = isEmbed ? null : user

    // Registration state.
    // Invite-only events ride the same registration/approval path: submit_event_request
    // returns 'approved' for invited emails (pre-cleared) and 'pending' for request-to-join.
    const requireApproval = event.require_approval === true || event.invite_only === true
    const hasQuestions = registrationQuestions.length > 0
    const sortedQuestions = useMemo(
        () => [...registrationQuestions].sort((a, b) => a.display_order - b.display_order),
        [registrationQuestions]
    )
    const [regAnswers, setRegAnswers] = useState<Record<string, any>>({})
    const [registrationPending, setRegistrationPending] = useState(false)
    // Only the SERVER-resolved value is trusted on first render.
    //
    // The remembered id now lives in localStorage rather than sessionStorage, so
    // it survives the tab closing — and that means it can be days old and have
    // been released to 'cancelled' by expire_stale_registrations() in the
    // meantime (161 such rows exist right now). Trusting it outright would skip
    // the question step AND carry a cancelled registration through payment,
    // filing a real paying attendee as cancelled, where the organizer's roster
    // hides them.
    //
    // So the unsafe default is inverted: questions are shown until the server
    // confirms the id is reusable. Confirmation is one fast call and the
    // answers are prefilled either way, so the worst case is the behaviour
    // this page already had.
    const [approvedRegistrationId, setApprovedRegistrationId] = useState<string | null>(
        serverApprovedRegistrationId
    )

    useEffect(() => {
        if (serverApprovedRegistrationId) return
        const remembered = rememberedRegistrationId(event.id)
        if (!remembered) return
        let cancelled = false
        void (async () => {
            const resumed = await fetchResumableRegistration(createClient(), event.id, remembered)
            if (cancelled || !resumed) return
            // Prefill regardless of whether the row itself can be reused —
            // saving the typing is the point, and a fresh row will hold them.
            // `prev` wins so nothing the buyer has already typed is clobbered.
            setRegAnswers(prev => ({ ...answersToFormState(resumed), ...prev }))
            const reusable =
                (resumed.status === 'approved' || resumed.status === 'auto_approved')
                && !resumed.consummated
            if (reusable) setApprovedRegistrationId(resumed.registration_id)
            else forgetRegistration(event.id)
        })()
        return () => { cancelled = true }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [event.id, serverApprovedRegistrationId])

    /**
     * The questions THIS page asks.
     *
     * A buyer who already registered answered everything the register step could
     * show them — everything except the questions scoped to a ticket tier, which
     * that step could not know about because the tier hadn't been picked yet.
     * Those are asked here, and only those.
     *
     * A buyer who has not registered (approval events, or a direct checkout
     * link) gets the full set that applies to their tier.
     */
    const questionsToAsk = useMemo(() => {
        const all = visibleQuestions(sortedQuestions, regAnswers, tier.id)
        if (!approvedRegistrationId) return all

        // The buyer already registered, so normally only the questions that
        // depend on the ticket they just picked are asked again here.
        //
        // PER-ATTENDEE QUESTIONS ARE THE EXCEPTION, and they have to be. The
        // register step runs on the event page, before a quantity exists, so it
        // can only ever collect ONE answer. A question asked once per ticket
        // therefore cannot be finished there -- checkout is the first and only
        // place that knows there are four tickets. Leaving them out here is how
        // a non-tier-scoped per-ticket question (an attendee's name, say) would
        // silently collect one answer for a party of four.
        const tierOnly = tierOnlyQuestions(sortedQuestions, regAnswers, tier.id)
        const seen = new Set(tierOnly.map(q => q.id))
        const perAttendeeExtras = all.filter(q => q.per_attendee && !seen.has(q.id))
        return [...tierOnly, ...perAttendeeExtras]
            .sort((a, b) => a.display_order - b.display_order)
    }, [approvedRegistrationId, sortedQuestions, regAnswers, tier.id])

    /**
     * Order-level vs per-ticket.
     *
     * A per-attendee question is asked once for every ticket in the order --
     * a festival wants each holder's own drink choice, not one for the group.
     * 72% of orders are a single ticket, where the two are identical, so the
     * split has to collapse to exactly today's behaviour at quantity 1: with
     * one ticket there is one block, and it reads the same as it always did.
     *
     * A section header is never per-attendee: it takes no answer, so repeating
     * it per ticket would just print the same heading N times.
     */
    const orderQuestions = useMemo(
        () => questionsToAsk.filter(q => !q.per_attendee || isSectionBlock(q)),
        [questionsToAsk]
    )
    const attendeeQuestions = useMemo(
        () => questionsToAsk.filter(q => q.per_attendee && !isSectionBlock(q)),
        [questionsToAsk]
    )
    /**
     * How many PEOPLE this order is for, which is not the same as how many
     * tickets.
     *
     * A tier called "Table - 8 Pax" sells one ticket that admits eight. Until
     * ticket_tiers.admits_count existed, that 8 lived only in the tier's NAME
     * and nothing could act on it, so a table booking asked for one name and
     * the organizer got one name for eight people.
     *
     * Defaults to 1, so an ordinary tier behaves exactly as it always has.
     */
    const admitsPerTicket = Math.max(1, Number(tier.admits_count ?? 1) || 1)
    const attendeeCount = Math.max(1, quantity) * admitsPerTicket

    /** 1..N. One slot per PERSON attending on this order. */
    const attendeeSlots = useMemo(
        () => Array.from({ length: attendeeCount }, (_, i) => i + 1),
        [attendeeCount]
    )

    /**
     * The per-person questions asked for ONE slot.
     *
     * "Let guests fill this in later" (answer_later): the buyer answers it for
     * person 1 -- themselves -- and every other ticket's holder fills in their
     * own through the link the buyer gets after paying. Only on one-person
     * tickets: on a table (admits > 1) everyone shares one ticket and one link,
     * so the whole party is still asked here.
     */
    const questionsForSlot = (idx: number) =>
        idx === 1 || admitsPerTicket > 1
            ? attendeeQuestions
            : attendeeQuestions.filter(q => !q.answer_later)
    const anyAnsweredLater = admitsPerTicket === 1 && attendeeSlots.length > 1
        && attendeeQuestions.some(q => q.answer_later)

    /**
     * Ticket 1 inherits whatever the register step already collected.
     *
     * Without this, a buyer who answered "Drink: Beer" on the event page would
     * be shown an empty "Ticket 1 of 4 — Drink" at checkout and have to answer
     * the same question again. The register step's single answer is exactly
     * ticket 1's, so it is seeded rather than re-asked.
     *
     * Settles after one pass: the guard only writes a slot that is still
     * undefined, and an unchanged object is returned by reference so no further
     * render is triggered.
     */
    useEffect(() => {
        if (attendeeQuestions.length === 0) return
        setRegAnswers(prev => {
            let changed = false
            const next = { ...prev }
            for (const q of attendeeQuestions) {
                const slot = answerKey(q.id, 1)
                const existing = prev[q.id]
                if (next[slot] === undefined && existing !== undefined && existing !== '') {
                    next[slot] = existing
                    changed = true
                }
            }
            return changed ? next : prev
        })
    }, [attendeeQuestions])


    /** Serialise an answer the way registration_answers stores it. */
    const answerText = (v: any): string =>
        Array.isArray(v) ? JSON.stringify(v)
            : typeof v === 'boolean' ? String(v)
                : v == null ? ''
                    : String(v)

    // Promo Code State
    const [promoCodeInput, setPromoCodeInput] = useState('')
    const [appliedPromo, setAppliedPromo] = useState<{ code: string, discountAmount: number } | null>(null)
    const [promoError, setPromoError] = useState('')
    const [showPromo, setShowPromo] = useState(false) // UI: collapse promo behind a toggle

    // UI-only: lets the mobile pay bar nudge the buyer to the terms checkboxes
    const termsRef = useRef<HTMLDivElement>(null)

    const [guestDetails, setGuestDetails] = useState({
        name: '',
        email: '',
        phone: ''
    })

    /**
     * "That's me" — fills one person's name and email from the buyer's own.
     *
     * Eight people on a table means up to sixteen fields before the pay button,
     * and the buyer is nearly always one of the eight. Typing their own name
     * again is the most obviously pointless of those sixteen, so it gets one
     * tap. Only offered on the first slot: guessing that person 4 is the buyer
     * would be wrong seven times out of eight.
     *
     * Finds the fields by system_role, never by label, because an organizer can
     * rename them and a hand-written question called "Name" is not one of these.
     */
    const buyerName = effectiveUser
        ? (effectiveUser.user_metadata?.full_name || '')
        : guestDetails.name
    const buyerEmail = effectiveUser ? (effectiveUser.email || '') : guestDetails.email
    const canUseBuyerDetails = Boolean(buyerName || buyerEmail)
        && attendeeQuestions.some(q => q.system_role === 'attendee_name' || q.system_role === 'attendee_email')

    const fillSlotFromBuyer = (idx: number) => {
        setRegAnswers(prev => {
            const next = { ...prev }
            for (const q of attendeeQuestions) {
                if (q.system_role === 'attendee_name' && buyerName) {
                    next[answerKey(q.id, idx)] = buyerName
                }
                if (q.system_role === 'attendee_email' && buyerEmail) {
                    next[answerKey(q.id, idx)] = buyerEmail
                }
            }
            return next
        })
    }

    // [NEW] Terms & Newsletter State
    const [termsAccepted, setTermsAccepted] = useState(false)
    const [organizerTermsAccepted, setOrganizerTermsAccepted] = useState(false)
    // One tick per additional document, keyed by document id. Separate state
    // rather than a single boolean precisely because the point of these is that
    // a waiver is affirmed on its own, not folded into a blanket acceptance.
    const [acceptedDocs, setAcceptedDocs] = useState<Record<string, boolean>>({})
    const [openDocId, setOpenDocId] = useState<string | null>(null)

    const requiredDocs = termsDocuments.filter(d => d.is_required !== false)
    const missingDocs = requiredDocs.filter(d => !acceptedDocs[d.id as string])
    const [showOrganizerTos, setShowOrganizerTos] = useState(false)
    const [newsletterSubscribed, setNewsletterSubscribed] = useState(false)

    // ── Seat hold countdown ───────────────────────────────────────────────────
    // Reads the SAME picker session id, so the countdown continues here instead
    // of restarting.
    //
    // This block is the ONLY thing stopping a buyer paying on a lapsed hold, so
    // it has to be right. assign_seats_to_intent does NOT rescue us: it rejects
    // seats held by a different session, but never checks that the buyer's own
    // hold is still alive — it is not even given the picker session id. So an
    // expired buyer whose seats nobody else claimed sails straight through and
    // takes seats that were legitimately released back to the pool.
    //
    // Gate on the hook's `expired`, never on `secondsLeft === 0`: once a hold
    // lapses get_seat_hold_expiry filters it out and secondsLeft goes null, and
    // `null === 0` is false — which fails OPEN on exactly the case we are
    // guarding against.
    const [seatSessionId, setSeatSessionId] = useState<string | null>(null)
    useEffect(() => {
        if (selectedSeatIds.length === 0) return
        setSeatSessionId(sessionStorage.getItem('hh_seat_session'))
    }, [selectedSeatIds.length])

    // Release the seats if the buyer leaves checkout WITHOUT going to pay.
    //
    // Until now only the picker did this, so closing the tab on the payment step
    // held the seats for the full TTL — and on a map where a section is one couch
    // that is a whole section dark for a quarter of an hour.
    //
    // Guarded two ways, because releasing a seat out from under someone who IS
    // paying would be far worse than holding one too long:
    //  1. leavingToPayRef is set immediately before every redirect to Xendit or
    //     the success page, so the successful path never releases.
    //  2. It targets the PICKER session, and assign_seats_to_intent re-keys the
    //     hold to the intent id the moment an intent is created — so once payment
    //     is genuinely under way this cannot match anything even if it did fire.
    const leavingToPayRef = useRef(false)
    useEffect(() => () => {
        if (leavingToPayRef.current || selectedSeatIds.length === 0) return
        const sid = typeof window !== 'undefined' ? sessionStorage.getItem('hh_seat_session') : null
        if (!sid) return
        try {
            const payload = JSON.stringify({ sessionId: sid, seatIds: selectedSeatIds })
            navigator.sendBeacon('/api/seat-map/release', new Blob([payload], { type: 'application/json' }))
        } catch { /* best-effort; the TTL still backstops it */ }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [])

    // Explicit cancel. This is the PRIMARY way seats get released when a buyer
    // backs out, because the unmount beacon below is not a mechanism you can rely
    // on: React only runs cleanup on client-side unmount, so it never fires on a
    // tab close, a full page navigation, or a phone backgrounding the browser.
    // Worse, this page had no cancel control at all, so the only ways out were
    // exactly the ones the beacon cannot see — and the seats sat held for the
    // rest of their TTL.
    //
    // Awaited on purpose: the release must land before we navigate away, or we
    // are back to relying on teardown.
    const [cancelling, setCancelling] = useState(false)
    const cancelAndLeave = async () => {
        setCancelling(true)
        const sid = typeof window !== 'undefined' ? sessionStorage.getItem('hh_seat_session') : null
        if (sid && selectedSeatIds.length > 0) {
            try {
                await fetch('/api/seat-map/release', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ sessionId: sid, seatIds: selectedSeatIds }),
                })
            } catch { /* fall through — the TTL still backstops it */ }
        }
        leavingToPayRef.current = true   // released already; don't double-fire on unmount
        router.push(`/events/${event.id}`)
    }

    const { secondsLeft: holdSecondsLeft, expired: seatHoldExpired } = useSeatHoldTimer(
        seatSessionId,
        selectedSeatIds.length,
    )

    // Fee Logic — resolve the partner's platform rate from the single source of
    // truth (uses `??` so a deliberate 0% / ₱0 stays 0, and ignores pricing_model
    // so web + webhook agree on one predicate).
    const organizer = event.organizer || {}
    // Two independent pass-through toggles: the ₱15 booking fee and the 2% commission
    // can each be charged to the attendee or absorbed by the organizer.
    const passFixed = organizer.pass_fixed_to_customer === true
    const passPercentage = organizer.pass_percentage_to_customer === true
    const platformPct = resolvePlatformPct(
        organizer.custom_percentage != null ? Number(organizer.custom_percentage) : null
    )
    const fixedFeePerTicket = resolveFixedFee(
        organizer.fixed_fee_per_ticket != null ? Number(organizer.fixed_fee_per_ticket) : null
    )

    const isFree = tier.price === 0
    const subtotal = tier.price * quantity

    // Subscriber discount — applies to max_tickets (default 1), price diff per qualifying ticket
    const subscriberSaving = subscriberDiscount?.has_discount && !isFree
        ? (Number(subscriberDiscount.original_price) - Number(subscriberDiscount.discounted_price)) *
          Math.min(quantity, subscriberDiscount.max_tickets ?? 1)
        : 0

    const discount = (appliedPromo ? appliedPromo.discountAmount : 0) + subscriberSaving
    const net = Math.max(subtotal - discount, 0)

    // The portion of the platform take the customer covers, per the two toggles.
    // Computed on the post-discount net so it matches the Xendit PLATFORM fee the
    // backend charges. Processing is NEVER passed to the customer.
    const passed = isFree
        ? { pctPortion: 0, fixedPortion: 0, total: 0 }
        : computePassedFees({
            net,
            quantity,
            pct: platformPct,
            fixedFeePerTicket,
            passPercentage,
            passFixed,
        })
    const platformFee = passed.pctPortion
    const fixedFeeTotal = passed.fixedPortion
    const processingFee = 0 // always absorbed by the organizer

    const totalFees = passed.total
    const total = subtotal + totalFees

    // Typo guards on the buyer's email. This field is how a ticket reaches its
    // owner, and until now nothing checked it: `gmail.con` is a valid address,
    // just not a real one, and 31 paid orders bounced because of that class of
    // slip. The suggestion is offered, never applied for them.
    const [emailError, setEmailError] = useState<string | null>(null)
    const [emailSuggestion, setEmailSuggestion] = useState<string | null>(null)
    // The address the buyer has explicitly said is right despite the
    // suggestion. Holding the ADDRESS rather than a boolean matters: edit the
    // email afterwards and the acknowledgement no longer applies to what is in
    // the box, so the check runs again.
    const [emailTypoAck, setEmailTypoAck] = useState<string | null>(null)

    const handleGuestChange = (field: string, value: string) => {
        setGuestDetails(prev => ({ ...prev, [field]: value }))
        // Clear while typing — nagging mid-word is how people abandon a form.
        if (field === 'email') { setEmailError(null); setEmailSuggestion(null); setEmailTypoAck(null) }
    }

    const checkEmail = () => {
        const raw = guestDetails.email
        if (!raw.trim()) { setEmailError(null); setEmailSuggestion(null); return }
        const err = emailFormatError(raw)
        setEmailError(err)
        setEmailSuggestion(err ? null : suggestEmail(raw))
    }

    const applySuggestion = () => {
        if (!emailSuggestion) return
        setGuestDetails(prev => ({ ...prev, email: emailSuggestion }))
        setEmailSuggestion(null)
        setEmailError(null)
        setEmailTypoAck(null)
    }

    /** "No, it's correct." Records the exact address so the buyer is asked
     *  once, not on every attempt — and is asked again if they edit it. */
    const keepTypedEmail = () => {
        setEmailTypoAck(normalizeEmail(guestDetails.email))
        setEmailSuggestion(null)
    }

    const applyPromo = async () => {
        setPromoError('')
        setIsLoading(true)
        // Pass the tier: a code scoped to specific tiers cannot be judged
        // without it, and the server will refuse at the gate anyway. Telling
        // them here means they can switch ticket instead of hitting a 400.
        const result = await validatePromoCode(event.id, promoCodeInput, subtotal, tier.id || null, quantity)
        setIsLoading(false)

        if (result.error) {
            setPromoError(result.appOnly ? 'APP_ONLY' : result.error)
            setAppliedPromo(null)
        } else if (result.success) {
            setAppliedPromo({
                code: result.code!,
                discountAmount: result.discountAmount!
            })
            toast({ title: "Promo Code Applied", description: `You saved ₱${result.discountAmount}` })
        }
    }

    const removePromo = () => {
        setAppliedPromo(null)
        setPromoCodeInput('')
        setPromoError('')
    }

    const handlePayment = async () => {
        // Seats already released server-side — proceeding would either fail in
        // assign_seats_to_intent or silently assign DIFFERENT seats than the ones
        // on screen. Send the buyer back to re-pick instead.
        if (seatHoldExpired) {
            toast({
                title: "Seat hold expired",
                description: "Your seats were released and may have been taken. Please choose your seats again.",
                variant: "destructive"
            })
            return
        }

        // STRICT PROTOCOL: Name, Email, and Phone are REQUIRED
        if (!effectiveUser && (!guestDetails.name || !guestDetails.email || !guestDetails.phone)) {
            toast({
                title: "All Fields Required",
                description: "Name, Email, and Phone are required for ticket delivery.",
                variant: "destructive"
            })
            return
        }

        // A structurally broken address can't be fixed later — the ticket has
        // nowhere to go.
        if (!effectiveUser) {
            const err = emailFormatError(guestDetails.email)
            if (err) {
                setEmailError(err)
                toast({ title: 'Check your email address', description: err, variant: 'destructive' })
                return
            }

            // A SUSPECTED typo now requires an answer rather than being
            // dismissible by ignoring it. This used to be a hint the buyer
            // could walk straight past, and 25 addresses in our own data are
            // `gmail.con` and friends — every one a paid ticket delivered
            // nowhere. We still never rewrite what they typed: "it's correct"
            // is always available and always honoured.
            const typed = normalizeEmail(guestDetails.email)
            const sugg = suggestEmail(typed)
            if (sugg && emailTypoAck !== typed) {
                setEmailSuggestion(sugg)
                toast({
                    title: 'Check your email address',
                    description: `Did you mean ${sugg}? Your ticket is sent to this address.`,
                    variant: 'destructive',
                })
                return
            }
        }

        // One normalized copy for everything sent onward, so a pasted
        // "Name <addr>" or a stray trailing bracket never reaches the DB.
        const guestPayload = effectiveUser
            ? undefined
            : { ...guestDetails, email: normalizeEmail(guestDetails.email) }
        if (guestPayload && guestPayload.email !== guestDetails.email) {
            setGuestDetails(prev => ({ ...prev, email: guestPayload.email }))
        }

        // [NEW] Validate Terms Validation
        if (!termsAccepted) {
            toast({
                title: "Terms Required",
                description: "You must accept the HangHut Terms of Service to proceed.",
                variant: "destructive"
            })
            return
        }

        if (missingDocs.length > 0) {
            toast({
                title: 'Please accept all required documents',
                description: `Still to accept: ${missingDocs.map(d => d.title).join(', ')}.`,
                variant: 'destructive',
            })
            termsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
            return
        }

        if (customTos && !organizerTermsAccepted) {
            toast({
                title: "Organizer Terms Required",
                description: `You must accept ${organizerName || 'the organizer'}'s terms to proceed.`,
                variant: "destructive"
            })
            return
        }

        // Validate required registration questions. Only the ones actually on
        // screen — a question hidden by its tier or its condition was never
        // asked, so it cannot be missing.
        if (questionsToAsk.length > 0) {
            const isEmpty = (val: any) =>
                val === undefined || val === null || val === '' ||
                (Array.isArray(val) && val.length === 0)

            for (const q of orderQuestions) {
                if (q.is_required && !isSectionBlock(q) && isEmpty(regAnswers[q.id])) {
                    toast({
                        title: "Required Field Missing",
                        description: `"${q.label}" is required.`,
                        variant: "destructive"
                    })
                    return
                }
            }

            // Per-attendee questions are required for EVERY ticket, and the
            // message has to say which one -- "\"Drink\" is required" on a
            // 4-ticket order leaves the buyer hunting through four identical
            // blocks for the one they missed.
            for (const idx of attendeeSlots) {
                for (const q of questionsForSlot(idx)) {
                    if (q.is_required && isEmpty(regAnswers[answerKey(q.id, idx)])) {
                        toast({
                            title: "Required Field Missing",
                            description: attendeeSlots.length > 1
                                ? `"${q.label}" is required for ticket ${idx} of ${attendeeSlots.length}.`
                                : `"${q.label}" is required.`,
                            variant: "destructive"
                        })
                        return
                    }
                }
            }
        }

        // [Workaround] Subscribe directly via server action since Edge Function might miss it
        if (newsletterSubscribed && event.organizer_id) {
            const email = effectiveUser?.email || guestPayload!.email
            const name = effectiveUser ? (effectiveUser.user_metadata?.full_name || effectiveUser.email) : guestDetails.name

            // Execute in background
            subscribeGuestToNewsletter(event.organizer_id, email, name, event.id).catch(err =>
                console.error("Subscription background task failed:", err)
            )
        }

        setIsLoading(true)
        const supabase = createClient()

        try {
            // ── STEP 1: For require_approval events, call submit_event_request first ──
            // Skip if user is returning with an already-approved registration_id
            let registrationId = approvedRegistrationId

            // Also when the event does NOT require approval but still asks
            // questions and we have no registration to attach them to.
            //
            // Sinadya-style flow: the buyer normally registers on the event page
            // and checkout finds that registration in sessionStorage. When it
            // can't — a new tab, another device, cleared storage — checkout
            // re-asks every question, and this branch used to be skipped because
            // require_approval was false. The answers were collected and then
            // silently dropped on the floor: no registration existed to hold
            // them, so nothing was written. Calling the RPC here creates the
            // registration (auto_approved for a no-approval event) AND enforces
            // the required questions server-side, tier-scoped ones included.
            const needsRegistration = requireApproval || questionsToAsk.length > 0
            if (needsRegistration && !registrationId) {
                // submit_event_request enforces required questions server-side
                // and knows nothing about attendee slots, so a per-attendee
                // question is represented here by TICKET 1's answer. That keeps
                // the server-side required check honest (it would otherwise
                // refuse an order whose answers are all in the per-attendee
                // slots) and leaves a sensible order-level value -- ticket 1 is
                // the buyer in practice. The full per-ticket set is written
                // immediately after, in step 1b.
                const answers = questionsToAsk
                    .filter(q => !isSectionBlock(q))
                    .map(q => ({
                        question_id: q.id,
                        answer: (q.per_attendee
                            ? regAnswers[answerKey(q.id, 1)]
                            : regAnswers[q.id]) ?? null,
                    }))

                const { data: regResult, error: regError } = await supabase.rpc('submit_event_request', {
                    p_event_id: event.id,
                    p_answers: answers,
                    p_tier_id: tier.id || null,
                    p_guest_email: guestPayload?.email ?? null,
                    p_guest_name: guestPayload?.name ?? null,
                })

                if (regError) {
                    const msg = regError.message || ''
                    if (msg.includes('already registered')) {
                        toast({ title: "Already Registered", description: "You have already submitted a registration for this event.", variant: "destructive" })
                    } else if (msg.includes('has closed')) {
                        // P0006 — the pre-registration list is shut. The generic
                        // branch below would have titled this "Registration
                        // Failed", which reads like our bug rather than the
                        // organizer's deadline.
                        toast({ title: "Registration closed", description: "The organizer has closed the list for this event.", variant: "destructive" })
                    } else if (msg.includes('Required questions not answered')) {
                        toast({ title: "Required Fields Missing", description: "Please answer all required questions.", variant: "destructive" })
                    } else {
                        toast({ title: "Registration Failed", description: msg || "Please try again.", variant: "destructive" })
                    }
                    setIsLoading(false)
                    return
                }

                if (regResult?.status === 'pending') {
                    // Organizer must approve before payment — stop here
                    setRegistrationPending(true)
                    setIsLoading(false)
                    return
                }

                // auto_approved — proceed to checkout with the registration_id
                registrationId = regResult?.registration_id || null
                // Remember it durably. A buyer who registers HERE (direct
                // checkout link, new tab, cleared storage) and then drops out
                // at the payment screen was previously forgotten the moment
                // the tab closed, and got the whole form again on return.
                if (registrationId) rememberRegistration(event.id, registrationId)
            }

            // ── STEP 1b: Attach the tier's own answers ──
            // Tier-scoped questions are asked HERE, after the ticket is picked,
            // so they arrive after the registration already exists. They go in
            // through upsert_registration_answers rather than a second
            // submit_event_request: that call deletes every existing answer
            // before rewriting, which would throw away everything the register
            // step collected.
            // Order-level tier questions: one row each, no attendee_index.
            const tierAnswers: Array<{ question_id: string; answer: string; attendee_index?: number }> =
                questionsToAsk
                    .filter(q => !isSectionBlock(q) && (q.tier_ids ?? []).length > 0 && !q.per_attendee)
                    .map(q => ({ question_id: q.id, answer: answerText(regAnswers[q.id]) }))
                    .filter(a => a.answer.trim() !== '')

            // Per-attendee questions: one row per ticket, carrying its position.
            //
            // Sent for EVERY per-attendee question, tier-scoped or not. The
            // order-level branch above is restricted to tier-scoped questions
            // because the others were already saved by submit_event_request /
            // the register step -- but a per-attendee question has N-1 answers
            // that no earlier call could possibly have stored, so it always
            // needs this pass.
            for (const idx of attendeeSlots) {
                for (const q of questionsForSlot(idx)) {
                    const answer = answerText(regAnswers[answerKey(q.id, idx)])
                    if (answer.trim() === '') continue
                    tierAnswers.push({ question_id: q.id, answer, attendee_index: idx })
                }
            }

            // Gated on registrationId ALONE. It used to also require
            // approvedRegistrationId, which is null on a fresh checkout (direct
            // link, new tab): STEP 1 creates the registration in this same call,
            // so this pass was skipped and guests 2..N's per-attendee answers
            // were silently dropped. Running it after STEP 1 cannot duplicate
            // anything: upsert_registration_answers replaces per
            // (question_id, attendee_index). Found by the app team, #413.
            if (registrationId && tierAnswers.length > 0) {
                const { error: answerError } = await supabase.rpc('upsert_registration_answers', {
                    p_registration_id: registrationId,
                    p_answers: tierAnswers,
                })
                // Non-fatal: the buyer has paid intent and a valid registration.
                // Losing a shirt size is a support conversation, not a reason to
                // block the sale.
                if (answerError) console.error('upsert_registration_answers failed', answerError)
            }

            // ── STEP 2: Create purchase intent ──
            // We do NOT release the picker's holds here any more.
            //
            // This used to release them first, because an older assign_seats_to_intent
            // could not tell the buyer's own hold from a competitor's and so rejected
            // their own seats. That is no longer true, and the release had become
            // actively harmful: assign_seats_to_intent now VERIFIES the buyer still
            // holds every named seat under p_session_id and raises SEATS_EXPIRED if
            // not — so releasing first destroyed the exact evidence the check demands,
            // and every seated checkout that reached it failed with SEATS_EXPIRED.
            //
            // The RPC is self-sufficient: its availability scan already ignores holds
            // belonging to p_session_id ("not a competitor with itself"), and it
            // deletes the picker hold itself before re-holding the seat under the
            // intent id — atomically, in one statement, with no unheld window at all.
            //
            // Read the session id straight from sessionStorage rather than the
            // hydrated state below. If that state had not populated yet the payload
            // omitted seat_session_id, which silently SKIPPED the server-side hold
            // check — failing open on precisely the case it exists to catch.
            const seatSessionForIntent = selectedSeatIds.length > 0
                ? ((typeof window !== 'undefined' ? sessionStorage.getItem('hh_seat_session') : null) ?? seatSessionId)
                : null

            const requestPayload: any = {
                event_id: event.id,
                quantity: quantity,
                tier_id: tier.id || undefined,
                seat_ids: selectedSeatIds.length > 0 ? selectedSeatIds : undefined,
                // The picker session that holds these seats. The server needs it to
                // verify the buyer STILL holds them — assign_seats_to_intent can
                // otherwise only see whether someone ELSE does, which lets a buyer
                // on a lapsed hold take seats already released back to the pool.
                seat_session_id: seatSessionForIntent || undefined,
                // Multi-night: the night the seats were held for. Only with
                // seats -- a GA ticket is not tied to a night. Undefined on every
                // single-night order, so the payload is unchanged for them.
                occurrence_id: night && selectedSeatIds.length > 0 ? night.id : undefined,
                guest_details: guestPayload,
                promo_code: appliedPromo ? appliedPromo.code : undefined,
                subscribed_to_newsletter: newsletterSubscribed,
                registration_id: registrationId || undefined,
                // Presale early-access link, stashed by the event page when the
                // buyer arrived from the on-sale email. Undefined on every
                // ordinary sale, and ignored by the server unless the event
                // actually has a presale. Most pre-registrants never need it —
                // they are matched on the email they signed up with — this is
                // for the one who checks out under a different address.
                presale_token: rememberedPresaleToken(event.id) || undefined,
                // First-touch acquisition attribution → stored on the intent, then
                // copied to the transaction on payment (revenue-by-channel).
                attribution: getStoredAttribution() || undefined,
                // Which client made the sale. Without this an app order is indistinguishable
                // from a web one in purchase_intents, so "how much revenue does the app
                // drive?" has no answer. Whitelisted server-side; anything else stores NULL.
                source: 'web',
                // The buyer was shown a typo suggestion and chose to keep what
                // they typed. Without this the server cannot tell "a human
                // confirmed it" from "a client that never checked", and it has
                // to assume the worse of the two.
                email_confirmed: !effectiveUser && emailTypoAck === normalizeEmail(guestDetails.email),
                // What the buyer ticked. Only the ACT of accepting is reported —
                // the server resolves and stores the terms text itself, because a
                // snapshot this client could author would prove nothing.
                terms: {
                    platform_accepted: termsAccepted,
                    platform_version: PLATFORM_TERMS_VERSION,
                    organizer_accepted: customTos ? organizerTermsAccepted : false,
                    // Ids only. The server resolves each document's title and
                    // body and snapshots those itself — a snapshot authored here
                    // would be exactly as forgeable as the platform one, and for
                    // a waiver that matters more, not less.
                    accepted_document_ids: termsDocuments
                        .filter(d => acceptedDocs[d.id as string])
                        .map(d => d.id),
                },
                // [NEW] Fee Metadata for Edge Function
                metadata: {
                    pass_fixed: passFixed,
                    pass_percentage: passPercentage,
                    commission_rate: platformPct / 100,
                    fixed_fee_per_ticket: fixedFeePerTicket,
                    calculated_fees: {
                        platform_fee: platformFee,
                        fixed_fee: fixedFeeTotal,
                        processing_fee: processingFee,
                        total_fees: totalFees
                    },
                    // Subscriber discount flag — edge function must independently verify
                    // via get_subscriber_event_discount(event_id) RPC. Do NOT trust the
                    // client-sent amount; re-calculate server-side (Option B).
                    has_subscriber_discount: subscriberDiscount?.has_discount ?? false,
                },
                success_url: `${window.location.origin}/checkout/success`,
                failure_url: `${window.location.origin}/events/${event.id}`
            }

            const headers = !effectiveUser
                ? { Authorization: `Bearer ${process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY}` }
                : undefined

            console.log('🔵 [CHECKOUT] Calling create-purchase-intent with payload:', requestPayload)
            if (headers) console.log('🔵 [CHECKOUT] Using explicit headers for Guest:', headers)

            trackEventInteraction(event.id, 'checkout_started')

            const { data: okData, error } = await supabase.functions.invoke('create-purchase-intent', {
                body: requestPayload,
                headers: headers
            })
            let data = okData

            console.log('🔵 [CHECKOUT] Edge Function Response:', { data, error })

            if (error) {
                // supabase-js treats EVERY non-2xx as an error and leaves `data`
                // null, while the function answers its refusals (SEATS_EXPIRED,
                // SEATS_UNAVAILABLE, REGISTRATION_PENDING ... all 4xx) with a
                // JSON body naming the code. Without reading that body here, the
                // per-code handling below never ran and buyers got a generic
                // "Edge Function returned a non-2xx status code" instead of
                // "your seat hold expired". The body is on error.context (the
                // raw Response).
                let refusal: any = null
                try {
                    const ctx = (error as any)?.context
                    if (ctx && typeof ctx.json === 'function') refusal = await ctx.json()
                } catch { /* not JSON: fall through to the generic error */ }
                if (refusal && refusal.success === false && refusal.error) {
                    data = refusal
                } else {
                    console.error('🔴 [CHECKOUT] Edge Function Error:', error)
                    throw new Error(error.message || 'Payment initiation failed')
                }
            }

            if (!data) {
                console.error('🔴 [CHECKOUT] No data received from Edge Function')
                throw new Error('No response from payment service')
            }

            console.log('🔵 [CHECKOUT] Response data:', data)

            if (!data.success) {
                // Handle approval-specific 403 error codes gracefully
                const code = data.error?.code
                if (code === 'REGISTRATION_PENDING') {
                    setRegistrationPending(true)
                    setIsLoading(false)
                    return
                } else if (code === 'REGISTRATION_REQUIRED') {
                    toast({ title: "Registration Required", description: "Please complete the registration form to proceed.", variant: "destructive" })
                    setIsLoading(false)
                    return
                } else if (code === 'REGISTRATION_REJECTED') {
                    toast({ title: "Registration Not Approved", description: "Your registration for this event was not approved.", variant: "destructive" })
                    setIsLoading(false)
                    return
                } else if (code === 'REGISTRATION_INVALID' || code === 'REGISTRATION_NOT_APPROVED') {
                    toast({ title: "Registration Invalid", description: "Your registration could not be verified. Please try again.", variant: "destructive" })
                    setApprovedRegistrationId(null)
                    setIsLoading(false)
                    return
                } else if (code === 'SEATS_EXPIRED') {
                    // Distinct from SEATS_UNAVAILABLE on purpose: the seats may
                    // well still be free, the buyer just no longer has a claim on
                    // them. Telling them "unavailable" here would be a lie they
                    // can disprove by looking at the map.
                    toast({
                        title: "Your seat hold expired",
                        description: "We released your seats after the timer ran out. Pick again — they may still be free.",
                        variant: "destructive",
                    })
                    setTimeout(() => router.push(`/events/${event.id}`), 1500)
                    setIsLoading(false)
                    return
                } else if (code === 'SEATS_UNAVAILABLE') {
                    toast({
                        title: "Seats no longer available",
                        description: selectedSeatIds.length > 0
                            ? "Someone grabbed one of your seats. Pick again from the updated map."
                            : "Not enough seats together in this category. Try a smaller quantity.",
                        variant: "destructive",
                    })
                    // Back to the event page so the buyer can reselect with fresh availability
                    setTimeout(() => router.push(`/events/${event.id}`), 1500)
                    setIsLoading(false)
                    return
                }
                console.error('🔴 [CHECKOUT] Edge Function returned success=false:', data.error)
                throw new Error(data.error?.message || 'Failed to create order')
            }

            if (data.data?.free) {
                // Free ticket — already confirmed, go straight to success
                console.log('✅ [CHECKOUT] Free ticket confirmed, redirecting to success')
                leavingToPayRef.current = true
                const successUrl = `${window.location.origin}/checkout/success?intent_id=${data.data.intent_id}`
                if (isEmbed && window.self !== window.top) {
                    window.parent.postMessage({ type: 'HANGHUT_REDIRECT_PARENT', url: successUrl }, '*')
                } else {
                    window.location.href = successUrl
                }
            } else if (data.data?.payment_url) {
                console.log('✅ [CHECKOUT] Payment URL received, redirecting to:', data.data.payment_url)
                leavingToPayRef.current = true

                // If we're inside an embed iframe, ask the parent window to redirect
                if (isEmbed && window.self !== window.top) {
                    window.parent.postMessage({
                        type: 'HANGHUT_REDIRECT_PARENT',
                        url: data.data.payment_url,
                    }, '*')
                } else {
                    window.location.href = data.data.payment_url
                }
            } else {
                console.error('🔴 [CHECKOUT] No payment_url in response:', data)
                throw new Error('No payment URL received')
            }

        } catch (error: any) {
            console.error('🔴 [CHECKOUT] Checkout Error:', error)
            toast({
                title: "Checkout Failed",
                description: error.message || "Please try again later.",
                variant: "destructive"
            })
            setIsLoading(false)
        }
    }

    // Pay trigger used by both the desktop button and the mobile fixed bar.
    // handlePayment remains the single source of truth for validation; this only
    // adds a scroll-to-terms nicety when the buyer taps Pay from the mobile bar
    // without the (off-screen) terms checkbox in view.
    const handlePayClick = () => {
        if (!termsAccepted || (customTos && !organizerTermsAccepted) || missingDocs.length > 0) {
            termsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
        }
        handlePayment()
    }

    // Theme Logic
    const themeStyle = event.theme_color ? {
        '--primary': hexToHsl(event.theme_color),
        '--ring': hexToHsl(event.theme_color),
    } as React.CSSProperties : undefined;

    // Pending approval state — show confirmation and stop
    if (registrationPending) {
        return (
            <div className="flex flex-col items-center justify-center min-h-[400px] gap-6 text-center" style={themeStyle}>
                <div className="rounded-full bg-amber-100 p-6">
                    <ClipboardList className="w-12 h-12 text-amber-600" />
                </div>
                <div className="space-y-2">
                    <h2 className="text-2xl font-bold">Registration Submitted!</h2>
                    <p className="text-muted-foreground max-w-sm">
                        Your registration for <span className="font-semibold">{event.title}</span> has been submitted and is awaiting organizer approval.
                    </p>
                    <p className="text-sm text-muted-foreground">
                        You&apos;ll receive an email once your registration is approved.
                    </p>
                </div>
                <Button variant="outline" onClick={() => window.location.href = `/events/${event.id}`}>
                    Back to Event
                </Button>
            </div>
        )
    }

    return (
        <div style={themeStyle}>
            {/* pb-28 on mobile clears the fixed pay bar. Left = actions (fills the
                space), right = a COMPACT sticky summary so the pay button stays
                above the fold on desktop. */}
            <div className="grid grid-cols-1 lg:grid-cols-5 gap-6 lg:gap-8 pb-28 lg:pb-0">
            <div className="lg:col-span-3 space-y-6">

                {/* Seat hold countdown — same session id the picker held under, so
                    this continues that timer rather than starting a new one. */}
                {selectedSeatIds.length > 0 && (
                    <div className="space-y-3">
                        <SeatHoldTimer
                            secondsLeft={holdSecondsLeft}
                            label="Your seats are held for"
                        />
                        {selectedSeats.length > 0 && (() => {
                            const byRow = new Map<string, number[]>()
                            selectedSeats.forEach(s => { const a = byRow.get(s.row) ?? []; a.push(s.seat); byRow.set(s.row, a) })
                            const arrangement = seatArrangement
                                ? seatArrangement.together === 'row' ? 'Seats are together'
                                : seatArrangement.together === 'split_row' ? `Same row, in ${seatArrangement.split.join(' + ')}`
                                : seatArrangement.together === 'stacked' ? `${seatArrangement.split.join(' + ')}, one row in front of the other`
                                : seatArrangement.together === 'scattered' ? 'Not together'
                                : null
                                : null
                            return (
                                <div className="rounded-xl border bg-primary/5 border-primary/20 p-4">
                                    <p className="text-sm font-semibold flex items-center gap-2 mb-2">
                                        <Armchair className="h-4 w-4 text-primary" />
                                        Your seats — {selectedSeats[0].section}
                                    </p>
                                    {night && (
                                        <p className="text-sm font-semibold flex items-center gap-2 mb-2">
                                            <Calendar className="h-4 w-4 text-primary" />
                                            {night.label}
                                        </p>
                                    )}
                                    <div className="space-y-0.5">
                                        {[...byRow.entries()].map(([row, nums]) => (
                                            <p key={row} className="text-sm">
                                                <span className="font-medium">Row {row}</span>
                                                <span className="text-muted-foreground"> · {nums.length === 1 ? 'seat' : 'seats'} {nums.sort((a, b) => a - b).join(', ')}</span>
                                            </p>
                                        ))}
                                    </div>
                                    {arrangement && <p className="text-xs text-muted-foreground mt-2">{arrangement}</p>}
                                    <button
                                        type="button"
                                        onClick={cancelAndLeave}
                                        disabled={cancelling}
                                        className="mt-3 text-xs text-primary underline underline-offset-2 hover:opacity-80 disabled:opacity-50"
                                    >
                                        {cancelling ? 'Releasing your seats…' : 'Change seats'}
                                    </button>
                                </div>
                            )
                        })()}
                        {selectedSeats.length === 0 && (
                            <button
                                type="button"
                                onClick={cancelAndLeave}
                                disabled={cancelling}
                                className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground disabled:opacity-50"
                            >
                                {cancelling ? 'Releasing your seats…' : 'Cancel and release my seats'}
                            </button>
                        )}
                    </div>
                )}

                {/* 1. Account / Guest Info */}
                <Card className="border-border/50 shadow-xs">
                    <CardHeader>
                        <CardTitle className="flex items-center gap-2 text-primary">
                            <User className="w-5 h-5" />
                            {effectiveUser ? 'Your Information' : 'Guest Checkout'}
                        </CardTitle>
                        <CardDescription>
                            {effectiveUser ? 'Tickets will be sent to your registered email.' : 'Enter your details to receive tickets.'}
                        </CardDescription>
                    </CardHeader>
                    <CardContent className="space-y-4">
                        {effectiveUser ? (
                            <div className="flex items-center p-4 bg-muted/30 rounded-lg border border-border/50">
                                <div className="h-10 w-10 rounded-full bg-primary/10 flex items-center justify-center mr-4">
                                    <span className="font-bold text-primary">{effectiveUser.email?.charAt(0).toUpperCase()}</span>
                                </div>
                                <div>
                                    <p className="font-medium">{effectiveUser.email}</p>
                                    <p className="text-sm text-muted-foreground flex items-center gap-1">
                                        <Badge variant="secondary" className="text-xs">Authenticated</Badge>
                                    </p>
                                </div>
                            </div>
                        ) : (
                            <div className="grid gap-4">
                                <div className="grid sm:grid-cols-2 gap-4">
                                    <div className="space-y-2">
                                        <Label htmlFor="name">Full Name <span className="text-destructive">*</span></Label>
                                        <Input
                                            id="name"
                                            placeholder="Juan Cruz"
                                            value={guestDetails.name}
                                            onChange={(e) => handleGuestChange('name', e.target.value)}
                                            className="bg-muted/30"
                                        />
                                    </div>
                                    <div className="space-y-2">
                                        <Label htmlFor="email">Email Address <span className="text-destructive">*</span></Label>
                                        <Input
                                            id="email"
                                            type="email"
                                            inputMode="email"
                                            autoComplete="email"
                                            placeholder="juan@example.com"
                                            value={guestDetails.email}
                                            onChange={(e) => handleGuestChange('email', e.target.value)}
                                            onBlur={checkEmail}
                                            aria-invalid={!!emailError}
                                            aria-describedby={emailError ? 'email-error' : emailSuggestion ? 'email-suggestion' : undefined}
                                            className={emailError ? 'bg-muted/30 border-destructive' : 'bg-muted/30'}
                                        />
                                        {emailError && (
                                            <p id="email-error" className="text-xs text-destructive">{emailError}</p>
                                        )}
                                        {!emailError && emailSuggestion && (
                                            <div id="email-suggestion" className="rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-2 space-y-1.5">
                                                <p className="text-xs text-foreground">
                                                    Did you mean{' '}
                                                    <span className="font-semibold">{emailSuggestion}</span>?
                                                </p>
                                                <div className="flex flex-wrap gap-2">
                                                    <button
                                                        type="button"
                                                        onClick={applySuggestion}
                                                        className="rounded border border-input bg-background px-2 py-1 text-xs font-medium hover:bg-muted"
                                                    >
                                                        Use {emailSuggestion}
                                                    </button>
                                                    <button
                                                        type="button"
                                                        onClick={keepTypedEmail}
                                                        className="rounded px-2 py-1 text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
                                                    >
                                                        No, it&apos;s correct
                                                    </button>
                                                </div>
                                            </div>
                                        )}
                                        {!emailError && !emailSuggestion && emailTypoAck && (
                                            <p className="text-xs text-muted-foreground">
                                                Using <span className="font-medium text-foreground">{emailTypoAck}</span> as typed.
                                            </p>
                                        )}
                                        <p className="text-xs text-muted-foreground">Your ticket is sent here.</p>
                                    </div>
                                </div>
                                <div className="space-y-2">
                                    <Label htmlFor="phone">Phone Number <span className="text-destructive">*</span></Label>
                                    <Input
                                        id="phone"
                                        placeholder="+63 912 345 6789"
                                        value={guestDetails.phone}
                                        onChange={(e) => handleGuestChange('phone', e.target.value)}
                                        className="bg-muted/30"
                                    />
                                </div>
                            </div>
                        )}
                    </CardContent>
                </Card>

                {/* Join prompt — guests only, never for someone already signed in,
                    and deliberately placed AFTER their details and BEFORE the pay
                    card: visible while they are still reading, gone from the path
                    once they are paying. */}
                {!effectiveUser && <JoinHangHutPrompt eventId={event.id} />}

                {/* Registration Questions — hidden when the buyer already answered
                    them in the pre-checkout Register step (approvedRegistrationId set) */}
                {orderQuestions.length > 0 && (
                    <RegistrationQuestionsCard
                        eventId={event.id}
                        registrationQuestions={orderQuestions}
                        regAnswers={regAnswers}
                        setRegAnswers={setRegAnswers}
                        requireApproval={requireApproval && attendeeQuestions.length === 0}
                        tierOnly={!!approvedRegistrationId}
                    />
                )}

                {/* One block per ticket.
                    At quantity 1 the heading says "Your ticket" rather than
                    "Ticket 1 of 1", which would read as a bug to the 72% of
                    buyers who only ever see one. */}
                {attendeeQuestions.length > 0 && (
                    <Card className="border-border/50 shadow-xs">
                        <CardHeader>
                            <CardTitle className="flex items-center gap-2 text-primary">
                                <ClipboardList className="w-5 h-5" />
                                {/* Never "A few more details": the ORDER-level card above
                                    already uses that title, and two identical headings
                                    stacked on one page is what the buyer actually sees. */}
                                {attendeeHeading?.trim() || 'Who is coming?'}
                            </CardTitle>
                            <CardDescription>
                                {attendeeSlots.length > 1
                                    ? (admitsPerTicket > 1
                                        ? `This admits ${attendeeSlots.length} people. Please give each person's details.`
                                        : anyAnsweredLater
                                            ? `You're buying ${attendeeSlots.length} tickets. Fill in your own details. After you pay, you'll get a link for each friend to fill in theirs.`
                                            : `You're buying ${attendeeSlots.length} tickets. Please answer for each one.`)
                                    : 'Details for the person attending.'}
                            </CardDescription>
                        </CardHeader>
                        <CardContent className="space-y-6">
                            {attendeeSlots.map((idx) => (
                                <div
                                    key={idx}
                                    className={attendeeSlots.length > 1
                                        ? 'rounded-lg border border-border/60 bg-muted/20 p-4 space-y-4'
                                        : 'space-y-4'}
                                >
                                    {attendeeSlots.length > 1 && (
                                        <p className="text-sm font-semibold">
                                            {admitsPerTicket > 1 ? 'Person' : 'Ticket'} {idx} of {attendeeSlots.length}
                                            {/* Seat is per TICKET, not per person. With eight
                                                people on one table ticket, person 3 is still on
                                                ticket 1 -- indexing seats by the person number
                                                would label them with someone else's seat. */}
                                            {selectedSeats?.[Math.floor((idx - 1) / admitsPerTicket)]?.label
                                                ? ` · Seat ${selectedSeats[Math.floor((idx - 1) / admitsPerTicket)].label}`
                                                : ''}
                                            {admitsPerTicket > 1 && quantity > 1
                                                ? ` · ${tier.name || 'Ticket'} ${Math.floor((idx - 1) / admitsPerTicket) + 1}`
                                                : ''}
                                            {idx === 1 && canUseBuyerDetails && (
                                                <button
                                                    type="button"
                                                    onClick={() => fillSlotFromBuyer(1)}
                                                    className="ml-2 text-xs font-medium text-primary underline underline-offset-2 hover:no-underline"
                                                >
                                                    That&apos;s me — use my details
                                                </button>
                                            )}
                                        </p>
                                    )}
                                    {questionsForSlot(idx).length > 0 ? (
                                        <AttendeeSlotFields
                                            eventId={event.id}
                                            questions={questionsForSlot(idx)}
                                            regAnswers={regAnswers}
                                            setRegAnswers={setRegAnswers}
                                            attendeeIndex={idx}
                                        />
                                    ) : (
                                        <p className="text-sm text-muted-foreground">
                                            Your friend fills this in. You&apos;ll get their link after you pay.
                                        </p>
                                    )}
                                </div>
                            ))}
                            {requireApproval && (
                                <div className="flex items-start gap-2 text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg p-3">
                                    <span className="text-base leading-none">⏳</span>
                                    <p>This event requires organizer approval. After submitting, you&apos;ll be notified by email when your registration is reviewed.</p>
                                </div>
                            )}
                        </CardContent>
                    </Card>
                )}

                {/* 2. Promo + Terms — moved out of the summary so the summary stays
                    short and the pay button is reachable without scrolling. */}
                <Card className="border-border/50 shadow-xs">
                    <CardHeader>
                        <CardTitle className="flex items-center gap-2 text-primary text-lg">
                            <ClipboardList className="w-5 h-5" />
                            Confirm &amp; Pay
                        </CardTitle>
                    </CardHeader>
                    <CardContent className="space-y-4">
                        {/* Promo Code — collapsed behind a toggle to reduce clutter */}
                        <div>
                            {!appliedPromo && !showPromo ? (
                                <button
                                    type="button"
                                    onClick={() => setShowPromo(true)}
                                    className="flex items-center gap-1.5 text-sm text-primary hover:underline"
                                >
                                    <Tag className="h-3.5 w-3.5" /> Have a promo code?
                                </button>
                            ) : (
                                <div className="flex gap-2">
                                    <Input
                                        placeholder="Promo Code"
                                        value={promoCodeInput}
                                        onChange={(e) => setPromoCodeInput(e.target.value.toUpperCase())}
                                        disabled={!!appliedPromo || isLoading}
                                        autoFocus
                                    />
                                    {appliedPromo ? (
                                        <Button variant="outline" onClick={removePromo} disabled={isLoading}>
                                            Remove
                                        </Button>
                                    ) : (
                                        <Button variant="secondary" onClick={applyPromo} disabled={!promoCodeInput || isLoading}>
                                            Apply
                                        </Button>
                                    )}
                                </div>
                            )}
                            {promoError === 'APP_ONLY' ? (
                                <div className="mt-2 flex items-start gap-2 text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg p-3">
                                    <span className="text-lg leading-none">📱</span>
                                    <div>
                                        <p className="font-semibold">App-Exclusive Code</p>
                                        <p className="text-xs text-amber-700 mt-0.5">This promo code can only be redeemed through the HangHut app. <a href="https://apps.apple.com/ph/app/hanghut-social-hangouts/id6764278827" target="_blank" rel="noopener noreferrer" className="underline font-medium">Download the app</a> to use it.</p>
                                    </div>
                                </div>
                            ) : promoError ? (
                                <p className="text-xs text-destructive mt-2">{promoError}</p>
                            ) : null}
                            {appliedPromo && (
                                <div className="mt-2 flex justify-between text-sm text-green-600 bg-green-50 p-2 rounded border border-green-200">
                                    <span>Discount applied ({appliedPromo.code})</span>
                                    <span>-₱{discount.toLocaleString()}</span>
                                </div>
                            )}
                        </div>

                        <Separator />

                        {/* Terms & Newsletter Checkboxes */}
                        <div ref={termsRef} className="space-y-3 scroll-mt-24">
                            <Label className="flex items-start gap-3 cursor-pointer">
                                <input
                                    type="checkbox"
                                    checked={termsAccepted}
                                    onChange={(e) => setTermsAccepted(e.target.checked)}
                                    className="mt-1 h-4 w-4 rounded border-primary text-primary focus:ring-primary"
                                />
                                <span className="text-sm">
                                    I accept the <a href="/terms" target="_blank" className="underline text-primary hover:text-primary/80">HangHut Terms of Service</a>
                                    <span className="text-destructive">*</span>
                                </span>
                            </Label>

                            {customTos && (
                                <div className="space-y-1.5">
                                    <Label className="flex items-start gap-3 cursor-pointer">
                                        <input
                                            type="checkbox"
                                            checked={organizerTermsAccepted}
                                            onChange={(e) => setOrganizerTermsAccepted(e.target.checked)}
                                            className="mt-1 h-4 w-4 rounded border-primary text-primary focus:ring-primary"
                                        />
                                        <span className="text-sm">
                                            I accept <button type="button" onClick={() => setShowOrganizerTos(!showOrganizerTos)} className="underline text-primary hover:text-primary/80">{organizerName || 'Organizer'}&apos;s Terms &amp; Conditions</button>
                                            <span className="text-destructive">*</span>
                                        </span>
                                    </Label>
                                    {showOrganizerTos && (
                                        <div className="ml-7 p-3 rounded-lg bg-muted/50 border border-border/50 text-xs text-muted-foreground max-h-72 overflow-y-auto whitespace-pre-wrap">
                                            {customTos}
                                        </div>
                                    )}
                                </div>
                            )}

                            {/* Additional documents, each affirmed on its own. A waiver
                                bundled under a generic terms tick is a weaker record than
                                one the buyer accepted separately, which is the whole
                                reason these are not merged into customTos. */}
                            {termsDocuments.map(doc => {
                                const id = doc.id as string
                                const open = openDocId === id
                                const required = doc.is_required !== false
                                return (
                                    <div key={id} className="space-y-1.5">
                                        <Label className="flex items-start gap-3 cursor-pointer">
                                            <input
                                                type="checkbox"
                                                checked={!!acceptedDocs[id]}
                                                onChange={e => setAcceptedDocs(prev => ({ ...prev, [id]: e.target.checked }))}
                                                className="mt-1 h-4 w-4 rounded border-primary text-primary focus:ring-primary"
                                            />
                                            <span className="text-sm">
                                                I accept{' '}
                                                <button
                                                    type="button"
                                                    onClick={() => setOpenDocId(open ? null : id)}
                                                    className="underline text-primary hover:text-primary/80 text-left"
                                                >
                                                    {doc.title}
                                                </button>
                                                {required && <span className="text-destructive">*</span>}
                                            </span>
                                        </Label>
                                        {open && (
                                            <div className="ml-7 p-3 rounded-lg bg-muted/50 border border-border/50 text-xs text-muted-foreground max-h-72 overflow-y-auto whitespace-pre-wrap">
                                                {doc.body}
                                            </div>
                                        )}
                                    </div>
                                )
                            })}

                            <Label className="flex items-start gap-3 cursor-pointer">
                                <input
                                    type="checkbox"
                                    checked={newsletterSubscribed}
                                    onChange={(e) => setNewsletterSubscribed(e.target.checked)}
                                    className="mt-1 h-4 w-4 rounded border-primary text-primary focus:ring-primary"
                                />
                                <span className="text-sm text-muted-foreground">
                                    Subscribe to news & event updates from the organizer
                                </span>
                            </Label>
                        </div>

                        {/* Desktop pay button lives here, right under the terms it gates */}
                        <Button
                            className="hidden lg:flex w-full h-12 text-lg font-semibold shadow-md hover:shadow-lg transition-all mt-1"
                            onClick={handlePayClick}
                            disabled={isLoading || seatHoldExpired}
                        >
                            {isLoading ? (
                                <>
                                    <Loader2 className="mr-2 h-5 w-5 animate-spin" />
                                    Processing...
                                </>
                            ) : (
                                (total - discount) <= 0 ? (
                                    <>
                                        Get Free Tickets
                                        <ArrowRight className="ml-2 h-5 w-5" />
                                    </>
                                ) : (
                                    <>
                                        Pay ₱{(total - discount).toLocaleString()}
                                        <ArrowRight className="ml-2 h-5 w-5" />
                                    </>
                                )
                            )}
                        </Button>
                        {(total - discount) > 0 && (
                            <p className="hidden lg:flex text-xs text-center text-muted-foreground items-center justify-center gap-1">
                                <ShieldCheck className="w-3 h-3" />
                                Secure payment processed by Xendit
                            </p>
                        )}
                    </CardContent>
                </Card>
            </div>

            {/* Compact sticky Order Summary */}
            <div className="lg:col-span-2">
                <div className="sticky top-24">
                    <Card className="border-border/50 shadow-lg border-t-4 border-t-primary overflow-hidden">
                        <CardHeader className="bg-muted/20 py-4">
                            <CardTitle className="flex items-center gap-2 text-base">
                                <Ticket className="w-5 h-5" />
                                Order Summary
                            </CardTitle>
                        </CardHeader>
                        <CardContent className="pt-5 space-y-4">
                            {/* Compact event row: small poster thumbnail + details */}
                            <div className="flex gap-3">
                                {event.cover_image_url && (
                                    <div className="relative w-20 h-24 shrink-0 overflow-hidden rounded-lg border border-border/50 shadow-xs">
                                        <Image
                                            src={event.cover_image_url}
                                            alt={event.title}
                                            fill
                                            priority
                                            sizes="80px"
                                            className="object-cover"
                                        />
                                    </div>
                                )}
                                <div className="min-w-0 space-y-1.5">
                                    <h3 className="font-semibold leading-tight line-clamp-2">{event.title}</h3>
                                    <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                                        <Calendar className="w-3.5 h-3.5 text-primary shrink-0" />
                                        <span className="line-clamp-1">
                                            {(() => {
                                                try {
                                                    // A night order is for ONE night, not the whole run.
                                                    if (night) return night.label
                                                    return event.start_datetime
                                                        ? formatEventShortWithEnd(event.start_datetime, event.end_datetime)
                                                        : 'Date TBA'
                                                } catch (e) {
                                                    return event.start_datetime || 'Date TBA'
                                                }
                                            })()}
                                        </span>
                                    </div>
                                    <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                                        <MapPin className="w-3.5 h-3.5 text-primary shrink-0" />
                                        <span className="line-clamp-1">{event.venue_name}</span>
                                    </div>
                                </div>
                            </div>

                            <Separator />

                            <div className="space-y-2">
                                {/* WHICH ticket, not just how many.
                                 *
                                 * This line read "Tickets (2x)" and nothing else on
                                 * the page named the tier, so a buyer had no way to
                                 * confirm what they were about to pay for. On a
                                 * multi-session event that is not cosmetic: tiers are
                                 * where the showtime lives (there is no per-tier start
                                 * time yet), so "7PM Show" IS the thing being bought,
                                 * and its absence is how a room full of buyers on a
                                 * two-show comedy night believed they held the 2PM
                                 * ticket. It also matters when checkout is reached
                                 * with no tierId at all, because the server quietly
                                 * defaults to the first on-sale tier — a silent
                                 * assignment the buyer should at least be able to see.
                                 */}
                                <div className="flex items-start justify-between gap-3 text-sm">
                                    <span className="min-w-0">
                                        <span className="block font-medium text-foreground break-words">
                                            {tier.name || 'General Admission'}
                                        </span>
                                        <span className="text-xs text-muted-foreground">
                                            ₱{tier.price.toLocaleString()} × {quantity}
                                        </span>
                                    </span>
                                    <span className="font-medium shrink-0">₱{subtotal.toLocaleString()}</span>
                                </div>
                                {selectedSeatIds.length > 0 && (
                                    <div className="flex justify-between text-sm">
                                        <span className="text-muted-foreground">Seats</span>
                                        <span className="font-medium text-primary text-right">
                                            {selectedSeatIds.length} selected
                                            <span className="block text-[11px] font-normal text-muted-foreground">confirmed at payment</span>
                                        </span>
                                    </div>
                                )}
                                {totalFees > 0 && !isFree && (
                                    <div className="flex justify-between text-sm text-muted-foreground">
                                        <span
                                            className="flex items-center gap-1 cursor-help"
                                            title="A small per-ticket fee that helps run the platform and cover secure payment processing."
                                        >
                                            Booking Fee
                                            <Info className="h-3 w-3 opacity-60" />
                                        </span>
                                        <span>+₱{totalFees.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                                    </div>
                                )}
                                {/* Subscriber discount line item */}
                                {subscriberDiscount?.has_discount && !isFree && subscriberSaving > 0 && (
                                    <div className="flex justify-between text-sm text-primary">
                                        <span className="flex items-center gap-1.5">
                                            <Crown className="h-3.5 w-3.5" />
                                            Subscriber discount
                                        </span>
                                        <span className="font-medium">-₱{subscriberSaving.toLocaleString()}</span>
                                    </div>
                                )}
                                {appliedPromo && (
                                    <div className="flex justify-between text-sm text-green-600">
                                        <span>Promo ({appliedPromo.code})</span>
                                        <span className="font-medium">-₱{appliedPromo.discountAmount.toLocaleString()}</span>
                                    </div>
                                )}
                            </div>

                            <Separator />

                            <div className="flex justify-between items-center">
                                <span className="font-semibold text-base">Total</span>
                                <span className="font-bold text-2xl text-primary">₱{(total - discount).toLocaleString()}</span>
                            </div>
                        </CardContent>
                    </Card>
                </div>
            </div>
            </div>

            {/* Mobile fixed pay bar — always reachable, mirrors the desktop CTA */}
            <div className="lg:hidden fixed bottom-0 inset-x-0 z-50 border-t border-border bg-background/95 backdrop-blur-sm supports-[backdrop-filter]:bg-background/80 px-4 py-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] shadow-[0_-4px_20px_rgba(0,0,0,0.08)]" style={themeStyle}>
                {/* The tier is named here as well as in the Order Summary, because
                    on mobile this grid is one column: the summary renders BELOW the
                    entire form, so a buyer can complete and pay from this bar
                    without ever scrolling to it. This is the last thing they see
                    before committing, so it is where a wrong-session purchase
                    actually gets caught. Truncated on purpose — a long tier name
                    must never wrap and push the pay button off-screen. */}
                <p className="mb-1.5 flex items-center gap-1.5 text-[11px] text-muted-foreground">
                    <Ticket className="h-3 w-3 shrink-0 text-primary" />
                    <span className="truncate">{tier.name || 'General Admission'} × {quantity}</span>
                </p>
                <div className="flex items-center gap-3">
                    <div className="flex flex-col leading-tight">
                        <span className="text-[11px] text-muted-foreground">Total</span>
                        <span className="font-bold text-lg text-primary">₱{(total - discount).toLocaleString()}</span>
                    </div>
                    <Button className="flex-1 h-12 text-base font-semibold" onClick={handlePayClick} disabled={isLoading || seatHoldExpired}>
                        {isLoading ? (
                            <><Loader2 className="mr-2 h-5 w-5 animate-spin" />Processing...</>
                        ) : (total - discount) <= 0 ? (
                            <>Get Free Tickets<ArrowRight className="ml-2 h-5 w-5" /></>
                        ) : (
                            <>Pay ₱{(total - discount).toLocaleString()}<ArrowRight className="ml-2 h-5 w-5" /></>
                        )}
                    </Button>
                </div>
            </div>
        </div>
    )
}
