import type { Metadata } from 'next'
import { headers } from 'next/headers'
import { redirect } from 'next/navigation'
import Image from 'next/image'
import Link from 'next/link'
import { QRCodeSVG } from 'qrcode.react'
import { createClient } from '@/lib/supabase/server'
import { platformOrigin } from '@/lib/events/urls'
import { APP_STORE_URL, platformFromUserAgent, playStoreUrl } from '@/lib/app-store-links'
import { StoreButtons } from '@/components/landing/store-buttons'
import { IpadRedirect } from './ipad-redirect'
import { CaptureAttribution } from '@/components/tracking/track-view'

/**
 * hanghut.com/app — ONE link for "download the app".
 *
 *   iPhone / iPad  → App Store
 *   Android        → Google Play
 *   anything else  → this page: a QR code (which points back here, so the
 *                    phone that scans it lands in the right store) plus both
 *                    store buttons.
 *
 * Optional ?ref=<referral code>: logged as an 'app_download' click against that
 * influencer link (same RPC the store buttons use), and passed to Play as the
 * install referrer. Unknown codes are ignored by the RPC.
 *
 * Dynamic because the answer depends on the visitor's device.
 */
export const dynamic = 'force-dynamic'

export const metadata: Metadata = {
    title: 'Get the HangHut app',
    description: 'Download HangHut for iPhone or Android. Find events near you, keep your tickets in your pocket.',
}

const REF_RE = /^[A-Za-z0-9_-]{1,64}$/
const SPOT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export default async function AppLinkPage({
    searchParams,
}: {
    searchParams: Promise<{ ref?: string | string[]; spot?: string | string[] }>
}) {
    const h = await headers()
    const ua = h.get('user-agent')
    const sp = await searchParams

    // Rescue spot links the app minted before /spots existed (#425): it sent
    // hanghut.com/download?spot=<uuid>, which next.config 308s to /app?spot=<uuid>.
    // Send those to the spot's own page. Only a well-formed uuid; anything else
    // falls through to the normal download page.
    const rawSpot = Array.isArray(sp.spot) ? sp.spot[0] : sp.spot
    if (rawSpot && SPOT_ID_RE.test(rawSpot)) redirect(`/spots/${rawSpot.toLowerCase()}`)
    const rawRef = Array.isArray(sp.ref) ? sp.ref[0] : sp.ref
    const ref = rawRef && REF_RE.test(rawRef) ? rawRef : null
    const platform = platformFromUserAgent(ua)

    // Count the download tap for the influencer, but only when we are actually
    // sending them to a store. A desktop visit is counted later, if and when
    // they tap a store button (StoreButtons does that from stored attribution).
    if (ref && platform !== 'other') {
        try {
            const supabase = await createClient()
            await supabase.rpc('track_referral_click', {
                p_code: ref,
                p_referrer: h.get('referer'),
                p_user_agent: ua,
                p_kind: 'app_download',
            })
        } catch {
            // A broken metric must never block the download.
        }
    }

    if (platform === 'ios') redirect(APP_STORE_URL)
    if (platform === 'android') redirect(playStoreUrl(ref))

    const qrTarget = `${platformOrigin()}/app${ref ? `?ref=${ref}` : ''}`

    return (
        <main className="landing-theme flex min-h-dvh items-center justify-center px-6 py-16">
            <IpadRedirect />
            {/* Stores ?ref so a desktop visitor's store-button tap is still credited. */}
            <CaptureAttribution surface="landing" />
            <div className="flex w-full max-w-md flex-col items-center gap-8 text-center">
                <Link href="/" aria-label="HangHut home" className="relative block h-14 w-14">
                    <Image src="/logo_transparent.png" alt="HangHut" fill sizes="56px" className="object-contain" />
                </Link>

                <div className="space-y-3">
                    <h1 className="lp-display text-4xl leading-tight text-[var(--lp-text)] md:text-5xl">
                        Get the HangHut app
                    </h1>
                    <p className="text-lg text-[var(--lp-muted)]">
                        Point your phone camera at the code. It opens the right store for your phone.
                    </p>
                </div>

                <div className="rounded-3xl border border-[var(--lp-line)] bg-white p-6 shadow-[0_24px_60px_-30px_rgba(23,21,48,0.35)]">
                    <QRCodeSVG value={qrTarget} size={208} level="M" fgColor="#17152f" bgColor="#ffffff" />
                </div>

                <div className="flex w-full items-center gap-4 text-xs uppercase tracking-[0.2em] text-[var(--lp-dim)]">
                    <span className="h-px flex-1 bg-[var(--lp-line)]" />
                    or tap
                    <span className="h-px flex-1 bg-[var(--lp-line)]" />
                </div>

                <StoreButtons variant="solid" />
            </div>
        </main>
    )
}
