import type { UserRole } from '@/lib/auth/cached'
import { DEFAULT_FIXED_FEE, DEFAULT_PLATFORM_PCT } from '@/lib/payment/platform-fees'
import { DISBURSEMENT_FEE_TOTAL } from '@/lib/organizer/payout-constants'

const TRANSFER_FEE = `₱${DISBURSEMENT_FEE_TOTAL.toFixed(2)}`

/**
 * Every coach-mark sequence in the organizer dashboard, the first-login tour
 * included. A guide is just data: the engine in guide-provider.tsx walks it.
 *
 * Targets are `data-tour="..."` attributes, not CSS classes or ids, so a
 * restyle cannot silently break a guide. Grep for the attribute before renaming
 * anything that carries one.
 *
 * A step with no `target` shows its bubble in the middle of the screen. A step
 * marked `optional` is skipped when its target is missing or hidden (the event
 * preview only exists on wide screens, the verification form disappears while a
 * submission is being reviewed). A required step whose target never appears
 * falls back to the middle of the screen rather than stalling the guide.
 */

export type Role = UserRole['role']

export type GuideStep = {
    /** Page the step lives on. The guide navigates there when the step is entered. */
    path?: string
    /** data-tour attribute of the element to spotlight. */
    target?: string
    title: string
    body: string
    optional?: boolean
    /** Click the target when the person presses Next (opens a tab, for example). */
    clickOnNext?: boolean
}

export type Guide = {
    id: string
    title: string
    /** One line shown in the Help panel. */
    blurb: string
    minutes: number
    roles: Role[]
    steps: GuideStep[]
}

/* ------------------------------------------------------------------ */
/* The tour                                                            */
/* ------------------------------------------------------------------ */

/**
 * Desktop tour: one stop per sidebar area that matters on day one. Stops whose
 * nav item this person cannot see (a finance user has no My Events) are dropped
 * before the tour starts, so the step count never lies.
 */
export const TOUR_DESKTOP: GuideStep[] = [
    {
        target: 'nav-dashboard',
        title: 'Your home base',
        body: 'Your next show, today’s sales, and anything that needs you. Start every day here.',
    },
    {
        target: 'nav-events',
        title: 'This is where your events live',
        body: 'Create an event, sell tickets, see who’s coming, and check people in.',
    },
    {
        target: 'nav-payouts',
        title: 'Your money',
        body: 'See what you’ve earned and send it to your bank.',
    },
    {
        target: 'nav-customers',
        title: 'Your buyers',
        body: 'Everyone who bought a ticket from you. Next to it, Email lets you invite them back to your next show.',
    },
    {
        target: 'help-button',
        title: 'Help is always here',
        body: 'Step-by-step guides, quick answers, and a way to message us. You can replay this tour from here too.',
    },
]

/** Phones have no sidebar, so the tour points at the menu button instead. */
export const TOUR_MOBILE: GuideStep[] = [
    {
        target: 'nav-menu',
        title: 'Everything is in this menu',
        body: 'Your events, payouts, customers and settings all live here.',
    },
    {
        target: 'help-button',
        title: 'Help is always here',
        body: 'Step-by-step guides, quick answers, and a way to message us.',
    },
]

/* ------------------------------------------------------------------ */
/* Guided tasks ("Walk me through it")                                 */
/* ------------------------------------------------------------------ */

export const GUIDES: Guide[] = [
    {
        id: 'first-event',
        title: 'Create my first event',
        blurb: 'From a blank page to tickets on sale.',
        minutes: 3,
        roles: ['owner', 'manager'],
        steps: [
            {
                path: '/organizer/events',
                target: 'events-create',
                title: 'Start here',
                body: 'Press Create Event. The guide follows you to the next page.',
            },
            {
                path: '/organizer/events/create',
                target: 'event-steps',
                title: 'One step at a time',
                body: 'Your event is split into a few short steps. Fill them in order, or tap any step to jump to it.',
            },
            {
                path: '/organizer/events/create',
                target: 'event-basics',
                title: 'Name it and add a cover',
                body: 'A clear name and a good cover photo sell more tickets than anything else on the page.',
            },
            {
                path: '/organizer/events/create',
                target: 'event-preview',
                title: 'This is what buyers see',
                body: 'The preview updates as you type, so you always know how your page looks.',
                optional: true,
            },
            {
                path: '/organizer/events/create',
                title: 'Publish when you’re ready',
                body: 'The last step has the Publish button. Not ready for the public? Publish it as unlisted, and only people with the link can see it.',
            },
        ],
    },
    {
        id: 'verify',
        title: 'Get verified',
        blurb: 'Unlocks GCash and card payments.',
        minutes: 5,
        roles: ['owner'],
        steps: [
            {
                path: '/organizer/verification',
                target: 'verify-methods',
                title: 'Why verify',
                body: 'Some payment methods work right away. GCash and cards switch on after you’re verified.',
            },
            {
                path: '/organizer/verification',
                target: 'verify-agreement',
                title: 'Sign the agreement',
                body: 'Our payment provider needs this signed before it can check your business.',
                optional: true,
            },
            {
                path: '/organizer/verification',
                target: 'verify-form',
                title: 'Fill this in and submit',
                body: 'Have your TIN and the owner’s ID ready. After you submit, checks usually take a few business days, and we email you when it’s done.',
                optional: true,
            },
        ],
    },
    {
        id: 'payouts',
        title: 'Set up payouts',
        blurb: 'Add your bank so you can get paid.',
        minutes: 2,
        roles: ['owner', 'finance'],
        steps: [
            {
                path: '/organizer/payouts',
                target: 'payouts-wallet',
                title: 'Your balance',
                body: 'Money from ticket sales lands here once the payment provider releases it.',
            },
            {
                path: '/organizer/payouts',
                target: 'payouts-request',
                title: 'Send it to your bank',
                body: `When there’s money available, enter an amount here. Each payout has a ${TRANSFER_FEE} bank transfer fee.`,
            },
            {
                path: '/organizer/payouts',
                target: 'payouts-bank-tab',
                title: 'First, add your bank',
                body: 'Press Next and we’ll open Bank Settings for you.',
                clickOnNext: true,
            },
            {
                path: '/organizer/payouts',
                target: 'payouts-bank-form',
                title: 'Add your bank account',
                body: 'Add the account you want paid into. You can also choose here who pays the HangHut fee: you or your buyers.',
            },
        ],
    },
    {
        id: 'door',
        title: 'Check people in at the door',
        blurb: 'Scan tickets and sell at the door.',
        minutes: 2,
        roles: ['owner', 'manager'],
        steps: [
            {
                target: 'nav-scanner',
                title: 'Scan tickets',
                body: 'Open the Scanner on your phone at the door and scan the QR code on each ticket. Anyone on your team can use it.',
            },
            {
                target: 'nav-box-office',
                title: 'Sell at the door',
                body: 'Walk-up buyers? Sell them a ticket here, cash or otherwise. Door sales have no HangHut fee.',
                optional: true,
            },
            {
                target: 'nav-checkin',
                title: 'Check-in desk',
                body: 'For free events: guests type their name and email on a tablet and they’re in.',
                optional: true,
            },
        ],
    },
]

/* ------------------------------------------------------------------ */
/* Quick answers                                                       */
/* ------------------------------------------------------------------ */

/**
 * Short answers to the questions support hears most. Written from what the
 * code actually does, so check the source before changing a number here:
 * fees in lib/payment/platform-fees.ts, settlement days in lib/utils/settlement.ts,
 * the transfer fee in lib/organizer/payout-constants.ts.
 */
export const QUICK_ANSWERS: { q: string; a: string; keywords?: string }[] = [
    {
        q: 'When do I get paid?',
        a: `After each sale, the payment provider holds the money for a few business days: about 2 for GCash, Maya and other e-wallets, and 5 for cards. Then it shows as available in Payouts, and you can send it to your bank any time. Each payout has a ${TRANSFER_FEE} transfer fee.`,
        keywords: 'payout money withdraw bank settle settlement',
    },
    {
        q: 'What does HangHut charge?',
        a: `₱${DEFAULT_FIXED_FEE} per ticket plus ${DEFAULT_PLATFORM_PCT}% of the ticket price. You choose who pays each part, you or the buyer, in Payouts → Bank Settings. The payment provider’s own processing fee is always paid by you. Free tickets cost nothing.`,
        keywords: 'fee fees price pricing commission booking charge cost',
    },
    {
        q: 'How do buyers get their tickets?',
        a: 'By email, right after they pay. Each ticket has a QR code you scan at the door. They can also see their tickets in the HangHut app.',
        keywords: 'ticket email qr buyer attendee receive',
    },
    {
        q: 'Where do I see who bought tickets?',
        a: 'Open the event in My Events to see everyone coming to that show. Customers shows everyone who has ever bought from you.',
        keywords: 'attendees buyers guest list customers registrations',
    },
    {
        q: 'Can I test without selling to the public?',
        a: 'Yes. Publish your event as unlisted. It works like a normal event, but only people with the link can find it.',
        keywords: 'test unlisted private hidden',
    },
]

export function guidesFor(role: Role): Guide[] {
    return GUIDES.filter((g) => g.roles.includes(role))
}

export function findGuide(id: string): Guide | undefined {
    return GUIDES.find((g) => g.id === id)
}
