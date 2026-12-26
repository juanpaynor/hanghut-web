'use client'

import {
    createContext,
    useCallback,
    useContext,
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
} from 'react'
import { createPortal } from 'react-dom'
import { usePathname, useRouter } from 'next/navigation'
import { motion, useReducedMotion } from 'motion/react'
import { ArrowLeft, ArrowRight, Compass, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogTitle,
} from '@/components/ui/dialog'
import { createClient } from '@/lib/supabase/client'
import { cn } from '@/lib/utils'
import { TOUR_DESKTOP, TOUR_MOBILE, findGuide, type GuideStep } from './guides'

/**
 * Coach marks for the organizer dashboard: the one-time welcome tour and the
 * "Walk me through it" guides started from the Help panel.
 *
 * WHO SEES THE TOUR: everyone, once. "Seen" is stored on the auth user
 * (user_metadata.organizer_tour_seen_at), not in localStorage alone, so an
 * organizer who dismissed it on their laptop is not greeted again on their
 * phone. No table, no migration: it is a per-person UI flag, and the only
 * thing a user can do by editing their own copy is see or skip a tour.
 * localStorage is kept as well, because the layout reads the flag on the
 * server and a soft navigation right after dismissing would otherwise still
 * have the old answer.
 *
 * WHY GUIDES SURVIVE NAVIGATION: the provider sits in the dashboard layout,
 * which stays mounted across client navigations, and the active guide is also
 * written to sessionStorage so a full reload can offer to pick it back up.
 *
 * The engine never fights the person. It navigates only when a step is
 * entered with Next/Back. If they wander off to some other page themselves,
 * the guide parks as a small "Continue" pill instead of dragging them back.
 */

export const SUPPORT_OPEN_EVENT = 'hh:support:open'
const SEEN_META_KEY = 'organizer_tour_seen_at'
const ACTIVE_KEY = 'hh:guide-active'
const TOUR_ID = 'tour'

type Active = {
    id: string
    title: string
    steps: GuideStep[]
    idx: number
}

type GuideContextValue = {
    startTour: () => void
    startGuide: (id: string) => void
    running: boolean
}

const GuideContext = createContext<GuideContextValue | null>(null)

/** Null outside the organizer dashboard, so shared components can call it safely. */
export function useGuide() {
    return useContext(GuideContext)
}

function seenLocalKey(userId: string) {
    return `hh:tour-seen:${userId}`
}

function isDesktop() {
    return typeof window !== 'undefined' && window.matchMedia('(min-width: 768px)').matches
}

/** First match that is actually on screen (the sidebar exists twice on phones). */
function findVisible(target: string): HTMLElement | null {
    const all = document.querySelectorAll<HTMLElement>(`[data-tour="${target}"]`)
    for (const el of Array.from(all)) {
        if (el.getClientRects().length > 0) {
            const r = el.getBoundingClientRect()
            if (r.width > 0 && r.height > 0) return el
        }
    }
    return null
}

function tourSteps(): GuideStep[] {
    const base = isDesktop() ? TOUR_DESKTOP : TOUR_MOBILE
    // Drop stops this person cannot see (a finance user has no My Events), so
    // "Step 2 of 5" never counts a stop that will not appear. The Help button
    // is kept regardless: it may be mid-animation when the tour is replayed
    // from the Help panel itself.
    return base.filter(
        (s) => !s.target || s.target === 'help-button' || document.querySelector(`[data-tour="${s.target}"]`),
    )
}

export function GuideProvider({
    userId,
    businessName,
    tourSeen,
    children,
}: {
    userId: string
    businessName: string
    tourSeen: boolean
    children: React.ReactNode
}) {
    const router = useRouter()
    const pathname = usePathname()
    const [mounted, setMounted] = useState(false)
    const [welcome, setWelcome] = useState(false)
    const [active, setActive] = useState<Active | null>(null)
    // Path we pushed and are waiting to arrive at. While set, a path mismatch
    // means "loading", not "the person went somewhere else".
    const navTarget = useRef<string | null>(null)
    // Which way we were moving, so a skipped optional step keeps going that way.
    const direction = useRef<1 | -1>(1)

    useEffect(() => setMounted(true), [])

    // ---- first-login welcome ----------------------------------------------
    useEffect(() => {
        if (tourSeen) return
        try {
            if (localStorage.getItem(seenLocalKey(userId))) return
        } catch { /* private mode: fall through and show it */ }
        // A beat after paint, so the dashboard is visible behind it and the
        // modal reads as an introduction to the page rather than a wall.
        const t = setTimeout(() => setWelcome(true), 600)
        return () => clearTimeout(t)
    }, [tourSeen, userId])

    const markSeen = useCallback(() => {
        try { localStorage.setItem(seenLocalKey(userId), '1') } catch { /* ignore */ }
        // Best effort. If it fails they see the welcome once more on another
        // device, which is the harmless direction to fail in.
        void createClient()
            .auth.updateUser({ data: { [SEEN_META_KEY]: new Date().toISOString() } })
            .catch(() => {})
    }, [userId])

    // ---- running a guide --------------------------------------------------
    const persist = useCallback((a: Active | null) => {
        try {
            if (a) sessionStorage.setItem(ACTIVE_KEY, JSON.stringify({ id: a.id, idx: a.idx }))
            else sessionStorage.removeItem(ACTIVE_KEY)
        } catch { /* ignore */ }
    }, [])

    const enter = useCallback(
        (a: Active, idx: number, dir: 1 | -1 = 1) => {
            if (idx < 0) idx = 0
            if (idx >= a.steps.length) {
                setActive(null)
                persist(null)
                return
            }
            direction.current = dir
            const step = a.steps[idx]
            const next = { ...a, idx }
            if (step.path && window.location.pathname !== step.path) {
                navTarget.current = step.path
                router.push(step.path)
            } else {
                navTarget.current = null
            }
            setActive(next)
            persist(next)
        },
        [router, persist],
    )

    const stop = useCallback(() => {
        navTarget.current = null
        setActive(null)
        persist(null)
    }, [persist])

    const startTour = useCallback(() => {
        const steps = tourSteps()
        if (steps.length === 0) return
        enter({ id: TOUR_ID, title: 'Tour', steps, idx: 0 }, 0)
    }, [enter])

    const startGuide = useCallback(
        (id: string) => {
            const g = findGuide(id)
            if (!g) return
            enter({ id: g.id, title: g.title, steps: g.steps, idx: 0 }, 0)
        },
        [enter],
    )

    // Pick a guide back up after a full reload. It comes back parked (the
    // "Continue" pill) unless they are already on the right page.
    useEffect(() => {
        try {
            const raw = sessionStorage.getItem(ACTIVE_KEY)
            if (!raw) return
            const { id, idx } = JSON.parse(raw) as { id: string; idx: number }
            if (id === TOUR_ID) {
                sessionStorage.removeItem(ACTIVE_KEY)
                return
            }
            const g = findGuide(id)
            if (g && idx >= 0 && idx < g.steps.length) {
                setActive({ id: g.id, title: g.title, steps: g.steps, idx })
            }
        } catch { /* ignore */ }
    }, [])

    const ctx: GuideContextValue = { startTour, startGuide, running: active !== null }

    return (
        <GuideContext.Provider value={ctx}>
            {children}

            <Dialog
                open={welcome}
                onOpenChange={(o) => {
                    if (!o) {
                        setWelcome(false)
                        markSeen()
                    }
                }}
            >
                <DialogContent className="max-w-md gap-0 overflow-hidden p-0">
                    <div className="bg-primary/[0.06] px-6 pb-5 pt-7 dark:bg-primary/10">
                        <div className="mb-4 flex h-11 w-11 items-center justify-center rounded-2xl bg-primary text-primary-foreground shadow-sm">
                            <Compass className="h-5 w-5" />
                        </div>
                        <DialogTitle className="font-headline text-2xl leading-tight text-balance">
                            Welcome to HangHut, {businessName}
                        </DialogTitle>
                        <DialogDescription className="mt-2 text-sm">
                            Want a quick look around? It takes about a minute.
                        </DialogDescription>
                    </div>
                    <div className="space-y-5 px-6 py-5">
                        <ul className="space-y-2.5 text-sm">
                            {[
                                ['Where your events live', 'and how to make one'],
                                ['Where your money is', 'and how to get it to your bank'],
                                ['Where to get help', 'any time you’re stuck'],
                            ].map(([a, b]) => (
                                <li key={a} className="flex items-start gap-2.5">
                                    <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-primary" />
                                    <span>
                                        <span className="font-medium">{a}</span>{' '}
                                        <span className="text-muted-foreground">{b}</span>
                                    </span>
                                </li>
                            ))}
                        </ul>
                        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                            <Button
                                variant="ghost"
                                onClick={() => {
                                    setWelcome(false)
                                    markSeen()
                                }}
                            >
                                I’ll explore on my own
                            </Button>
                            <Button
                                autoFocus
                                onClick={() => {
                                    setWelcome(false)
                                    markSeen()
                                    // Let the dialog's exit animation and focus
                                    // return finish before measuring the sidebar.
                                    setTimeout(startTour, 250)
                                }}
                            >
                                Show me around
                            </Button>
                        </div>
                        <p className="text-xs text-muted-foreground">
                            You can replay this anytime from Help → Take the tour.
                        </p>
                    </div>
                </DialogContent>
            </Dialog>

            {mounted && active &&
                createPortal(
                    <GuideOverlay
                        key={active.id}
                        active={active}
                        pathname={pathname}
                        navTarget={navTarget}
                        direction={direction}
                        onEnter={enter}
                        onStop={stop}
                    />,
                    document.body,
                )}
        </GuideContext.Provider>
    )
}

/* ------------------------------------------------------------------ */
/* Overlay: spotlight + bubble + parked pill                           */
/* ------------------------------------------------------------------ */

type Box = { top: number; left: number; width: number; height: number }
type Status = 'waiting' | 'shown' | 'away'

const PAD = 6
const GAP = 14
const EDGE = 12

function sameBox(a: Box | null, b: Box | null) {
    if (!a || !b) return a === b
    return (
        Math.abs(a.top - b.top) < 0.5 &&
        Math.abs(a.left - b.left) < 0.5 &&
        Math.abs(a.width - b.width) < 0.5 &&
        Math.abs(a.height - b.height) < 0.5
    )
}

function GuideOverlay({
    active,
    pathname,
    navTarget,
    direction,
    onEnter,
    onStop,
}: {
    active: Active
    pathname: string | null
    navTarget: React.MutableRefObject<string | null>
    direction: React.MutableRefObject<1 | -1>
    onEnter: (a: Active, idx: number, dir?: 1 | -1) => void
    onStop: () => void
}) {
    const reduce = useReducedMotion()
    const isTour = active.id === TOUR_ID
    const step = active.steps[active.idx]
    const total = active.steps.length
    const last = active.idx === total - 1

    const [status, setStatus] = useState<Status>('waiting')
    const [el, setEl] = useState<HTMLElement | null>(null)
    const [box, setBox] = useState<Box | null>(null)
    const [vp, setVp] = useState({ w: 0, h: 0 })
    const [bubble, setBubble] = useState({ w: 320, h: 180 })
    // State, not a ref: the bubble mounts a frame or two after status flips
    // (it waits for the target to be measured), and each step remounts it.
    // Effects keyed on the node run exactly when there is a node to measure.
    const [bubbleNode, setBubbleNode] = useState<HTMLDivElement | null>(null)
    const nextRef = useRef<HTMLButtonElement>(null)

    // ---- resolve the step: right page? target present? ----
    useEffect(() => {
        setEl(null)
        setBox(null)

        if (step.path && pathname !== step.path) {
            if (navTarget.current === step.path) {
                setStatus('waiting')
                return
            }
            // They navigated on their own. If it is where the guide was about
            // to send them anyway (pressing Create Event), move on with them.
            const nxt = active.steps[active.idx + 1]
            if (nxt?.path && nxt.path === pathname) {
                onEnter(active, active.idx + 1, 1)
                return
            }
            setStatus('away')
            return
        }
        navTarget.current = null

        if (!step.target) {
            setStatus('shown')
            return
        }

        setStatus('waiting')
        let cancelled = false
        const started = Date.now()
        // Pages stream in and tabs mount late, so poll briefly rather than
        // giving up on the first frame.
        const tick = () => {
            if (cancelled) return
            const found = findVisible(step.target!)
            if (found) {
                const r = found.getBoundingClientRect()
                if (r.top < 0 || r.bottom > window.innerHeight) {
                    found.scrollIntoView({ block: 'center', behavior: reduce ? 'auto' : 'smooth' })
                }
                setEl(found)
                setStatus('shown')
                return
            }
            if (Date.now() - started > 2500) {
                if (step.optional) {
                    const dir = direction.current
                    const to = active.idx + dir
                    // Backing past the start lands on step 0 going forward.
                    onEnter(active, to < 0 ? 0 : to, to < 0 ? 1 : dir)
                    return
                }
                setStatus('shown') // centred fallback rather than a stuck guide
                return
            }
            timer = window.setTimeout(tick, 120)
        }
        let timer = window.setTimeout(tick, 0)
        return () => {
            cancelled = true
            window.clearTimeout(timer)
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [active.idx, active.id, pathname])

    // ---- follow the target as the page scrolls, resizes, or reflows ----
    useEffect(() => {
        if (!el) return
        let raf = 0
        let prev: Box | null = null
        const loop = () => {
            if (!el.isConnected) {
                // Re-rendered out from under us (a tab switch, a stream).
                const again = step.target ? findVisible(step.target) : null
                if (again) setEl(again)
                return
            }
            const r = el.getBoundingClientRect()
            const next = { top: r.top, left: r.left, width: r.width, height: r.height }
            if (!sameBox(prev, next)) {
                prev = next
                setBox(next)
            }
            setVp((v) => (v.w === window.innerWidth && v.h === window.innerHeight ? v : { w: window.innerWidth, h: window.innerHeight }))
            raf = requestAnimationFrame(loop)
        }
        raf = requestAnimationFrame(loop)
        return () => cancelAnimationFrame(raf)
    }, [el, step.target])

    useEffect(() => {
        const onResize = () => setVp({ w: window.innerWidth, h: window.innerHeight })
        onResize()
        window.addEventListener('resize', onResize)
        return () => window.removeEventListener('resize', onResize)
    }, [])

    // Measure the bubble so placement uses its real height (copy varies).
    useLayoutEffect(() => {
        const node = bubbleNode
        if (!node) return
        const measure = () => {
            const w = node.offsetWidth
            const h = node.offsetHeight
            setBubble((b) => (b.w === w && b.h === h ? b : { w, h }))
        }
        measure()
        const ro = new ResizeObserver(measure)
        ro.observe(node)
        return () => ro.disconnect()
    }, [bubbleNode])

    // Move focus to Next so keyboard users land in the bubble. preventScroll,
    // or focusing would yank the page away from the thing being pointed at.
    useEffect(() => {
        if (bubbleNode) nextRef.current?.focus({ preventScroll: true })
    }, [bubbleNode])

    const next = useCallback(() => {
        if (step.clickOnNext && el) {
            // Radix tabs activate on mousedown, plain buttons on click; send both.
            el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }))
            el.click()
        }
        onEnter(active, active.idx + 1, 1)
    }, [active, el, onEnter, step.clickOnNext])

    const back = useCallback(() => onEnter(active, active.idx - 1, -1), [active, onEnter])

    // Keyboard: Esc always leaves. Arrows only on the tour; a guide runs while
    // the person is typing into a form, where arrows belong to the text box.
    useEffect(() => {
        if (status !== 'shown') return
        const onKey = (e: KeyboardEvent) => {
            if (e.key === 'Escape') {
                e.preventDefault()
                onStop()
                return
            }
            if (!isTour) return
            if (e.key === 'ArrowRight') next()
            if (e.key === 'ArrowLeft' && active.idx > 0) back()
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
    }, [status, isTour, next, back, onStop, active.idx])

    // ---- parked ----
    if (status === 'away') {
        return (
            <div className="fixed bottom-6 left-6 z-[60] md:left-[15.5rem]">
                <div className="flex items-center gap-2 rounded-full border bg-card py-1.5 pl-4 pr-1.5 text-sm shadow-lg">
                    <Compass className="h-4 w-4 shrink-0 text-primary" />
                    <span className="max-w-[12rem] truncate">
                        <span className="text-muted-foreground">Guide paused · </span>
                        <span className="font-medium">{active.title}</span>
                    </span>
                    <Button size="sm" className="h-7 rounded-full px-3" onClick={() => onEnter(active, active.idx, 1)}>
                        Continue
                    </Button>
                    <button
                        type="button"
                        onClick={onStop}
                        aria-label="End guide"
                        className="rounded-full p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                    >
                        <X className="h-3.5 w-3.5" />
                    </button>
                </div>
            </div>
        )
    }

    if (status === 'waiting') return null
    // Found it but not measured yet: one frame of nothing beats one frame of
    // a full-screen dim with the bubble in the wrong place.
    if (el && !box) return null

    // ---- placement ----
    const vw = vp.w || window.innerWidth
    const vh = vp.h || window.innerHeight
    const bw = bubble.w
    const bh = bubble.h

    let hole: Box | null = null
    if (box) {
        // Clamp to the viewport so a tall card's highlight does not run off
        // screen and leave the bubble nowhere to sit.
        const top = Math.max(box.top - PAD, 4)
        const left = Math.max(box.left - PAD, 4)
        const bottom = Math.min(box.top + box.height + PAD, vh - 4)
        const right = Math.min(box.left + box.width + PAD, vw - 4)
        hole = { top, left, width: Math.max(right - left, 0), height: Math.max(bottom - top, 0) }
    }

    type Side = 'right' | 'left' | 'bottom' | 'top' | 'center'
    let side: Side = 'center'
    let pos = { top: (vh - bh) / 2, left: (vw - bw) / 2 }
    let arrow = 0
    if (hole) {
        const cy = hole.top + hole.height / 2
        const cx = hole.left + hole.width / 2
        const clampY = (y: number) => Math.min(Math.max(y, EDGE), vh - bh - EDGE)
        const clampX = (x: number) => Math.min(Math.max(x, EDGE), vw - bw - EDGE)
        if (hole.left + hole.width + GAP + bw <= vw - EDGE) {
            side = 'right'
            pos = { top: clampY(cy - bh / 2), left: hole.left + hole.width + GAP }
        } else if (hole.left - GAP - bw >= EDGE) {
            side = 'left'
            pos = { top: clampY(cy - bh / 2), left: hole.left - GAP - bw }
        } else if (hole.top + hole.height + GAP + bh <= vh - EDGE) {
            side = 'bottom'
            pos = { top: hole.top + hole.height + GAP, left: clampX(cx - bw / 2) }
        } else if (hole.top - GAP - bh >= EDGE) {
            side = 'top'
            pos = { top: hole.top - GAP - bh, left: clampX(cx - bw / 2) }
        } else {
            // Target fills the screen (a big form card): dock the bubble at
            // the bottom over it, no arrow.
            side = 'center'
            pos = { top: vh - bh - 20, left: clampX(cx - bw / 2) }
        }
        if (side === 'right' || side === 'left') arrow = Math.min(Math.max(cy - pos.top, 18), bh - 18)
        if (side === 'top' || side === 'bottom') arrow = Math.min(Math.max(cx - pos.left, 18), bw - 18)
    }

    const dim = isTour ? 'rgba(10, 9, 30, 0.55)' : 'rgba(10, 9, 30, 0.32)'
    const move = reduce ? undefined : 'top 280ms cubic-bezier(.2,.8,.2,1), left 280ms cubic-bezier(.2,.8,.2,1), width 280ms cubic-bezier(.2,.8,.2,1), height 280ms cubic-bezier(.2,.8,.2,1)'

    return (
        <>
            {/* The tour holds the page still; a guide leaves it usable, since
                the whole point is that they fill the real form as it talks. */}
            {isTour && <div className="fixed inset-0 z-[60]" aria-hidden onClick={(e) => e.stopPropagation()} />}

            {hole ? (
                <div
                    aria-hidden
                    className="pointer-events-none fixed z-[61] rounded-xl ring-2 ring-primary ring-offset-2 ring-offset-transparent"
                    style={{
                        top: hole.top,
                        left: hole.left,
                        width: hole.width,
                        height: hole.height,
                        boxShadow: `0 0 0 9999px ${dim}`,
                        transition: move,
                    }}
                />
            ) : (
                <div aria-hidden className="pointer-events-none fixed inset-0 z-[61]" style={{ background: dim }} />
            )}

            {/* Keyed per step: each bubble mounts fresh (and is measured fresh)
                instead of morphing between copy lengths. */}
            <motion.div
                    key={`${active.id}-${active.idx}`}
                    ref={setBubbleNode}
                    role="dialog"
                    aria-modal={isTour}
                    aria-labelledby="hh-guide-title"
                    aria-describedby="hh-guide-body"
                    initial={reduce ? { opacity: 0 } : { opacity: 0, scale: 0.96 }}
                    animate={{ opacity: 1, scale: 1 }}
                    transition={{ duration: reduce ? 0.1 : 0.18 }}
                    className="fixed z-[62] w-[min(20rem,calc(100vw-1.5rem))] rounded-2xl border bg-card p-4 text-card-foreground shadow-2xl"
                    style={{ top: pos.top, left: pos.left }}
                >
                    {side !== 'center' && (
                        <span
                            aria-hidden
                            className="absolute h-3 w-3 rotate-45 border bg-card"
                            style={
                                side === 'right'
                                    ? { left: -6.5, top: arrow - 6, borderRightColor: 'transparent', borderTopColor: 'transparent' }
                                    : side === 'left'
                                        ? { right: -6.5, top: arrow - 6, borderLeftColor: 'transparent', borderBottomColor: 'transparent' }
                                        : side === 'bottom'
                                            ? { top: -6.5, left: arrow - 6, borderRightColor: 'transparent', borderBottomColor: 'transparent' }
                                            : { bottom: -6.5, left: arrow - 6, borderLeftColor: 'transparent', borderTopColor: 'transparent' }
                            }
                        />
                    )}

                    <div className="mb-1.5 flex items-start justify-between gap-3">
                        <p className="text-[11px] font-semibold uppercase tracking-wider text-primary">
                            {isTour ? `Step ${active.idx + 1} of ${total}` : `${active.title} · ${active.idx + 1} of ${total}`}
                        </p>
                        <button
                            type="button"
                            onClick={onStop}
                            aria-label={isTour ? 'Skip tour' : 'End guide'}
                            className="-mr-1 -mt-1 rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                        >
                            <X className="h-4 w-4" />
                        </button>
                    </div>

                    <h2 id="hh-guide-title" className="font-headline text-base font-semibold leading-snug text-balance">
                        {step.title}
                    </h2>
                    <p id="hh-guide-body" className="mt-1 text-sm leading-relaxed text-muted-foreground">
                        {step.body}
                    </p>

                    {/* Progress dots: position, not decoration. */}
                    <div className="mt-3 flex gap-1" aria-hidden>
                        {active.steps.map((_, i) => (
                            <span
                                key={i}
                                className={cn(
                                    'h-1 flex-1 rounded-full transition-colors',
                                    i <= active.idx ? 'bg-primary' : 'bg-muted',
                                )}
                            />
                        ))}
                    </div>

                    <div className="mt-3 flex items-center gap-2">
                        {isTour ? (
                            <button
                                type="button"
                                onClick={onStop}
                                className="text-xs font-medium text-muted-foreground hover:text-foreground"
                            >
                                Skip tour
                            </button>
                        ) : (
                            <button
                                type="button"
                                onClick={() => {
                                    onStop()
                                    window.dispatchEvent(new CustomEvent(SUPPORT_OPEN_EVENT, { detail: { view: 'new' } }))
                                }}
                                className="text-xs font-medium text-muted-foreground hover:text-foreground"
                            >
                                I’m stuck
                            </button>
                        )}
                        <div className="ml-auto flex items-center gap-1.5">
                            {active.idx > 0 && (
                                <Button size="sm" variant="ghost" className="h-8 px-2.5" onClick={back}>
                                    <ArrowLeft className="mr-1 h-3.5 w-3.5" /> Back
                                </Button>
                            )}
                            <Button ref={nextRef} size="sm" className="h-8 px-3" onClick={next}>
                                {last ? 'Done' : (
                                    <>Next <ArrowRight className="ml-1 h-3.5 w-3.5" /></>
                                )}
                            </Button>
                        </div>
                    </div>
                </motion.div>
        </>
    )
}
