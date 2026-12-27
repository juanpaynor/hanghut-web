import { createPublicClient } from '@/lib/supabase/public'
import { notFound } from 'next/navigation'
import Link from 'next/link'
import { cache } from 'react'
import type { Metadata } from 'next'
import type { LucideIcon } from 'lucide-react'
import {
    BadgeCheck, Bookmark, Coffee, Footprints, MapPin, Music, ShoppingBag,
    Sparkles, Star, Trees, UtensilsCrossed, Wine,
} from 'lucide-react'
import { StoreButtons } from '@/components/landing/store-buttons'

/**
 * Public landing page for a shared spot — /spots/{id}. Built for team_comms #425.
 *
 * Like /hangouts/{id} and /posts/{id}, this only ever renders for someone
 * WITHOUT the app: with it installed, the OS hands the URL to the app (iOS via
 * the /spots/* entry in src/app/aasa/route.ts).
 *
 * ── The RPC is the privacy gate. Do not read `spots` directly. ────────────────
 * get_public_spot(p_spot_id) is SECURITY DEFINER and deliberately coarse. It
 * returns NULL for a hand-made place with no Google listing (that can be
 * someone's home), and it never returns reviewer names, review text, the
 * address, coordinates, or a user-uploaded cover (cover_url comes back null for
 * those, because user photos are app-only so far). Those omissions are the app
 * team's product decisions, not gaps to fill from here. Ask them first (#425).
 *
 * ── Stock-photo credit is a licence requirement ───────────────────────────────
 * Stock covers (Wikimedia Commons, Mapillary, CC BY-SA) must show photo_credit
 * linked to photo_credit_url whenever they are present. It sits on the photo,
 * the way the app shows it.
 *
 * ── Plain <img>, not next/image ───────────────────────────────────────────────
 * Covers come from thumb.wikimedia.org, api.hanghut.com and, for partner-managed
 * places, wherever the partner hosts. A host missing from next.config
 * remotePatterns makes next/image render nothing, silently. The Wikimedia
 * thumbnails are already sized (960px), so the optimiser buys little here.
 *
 * Per-request (force-dynamic), like /hangouts: the RPC's answer can change after
 * a link is already circulating, and this page's job is to respect it.
 * Indexable: these are real businesses, and #425 says indexing is fine.
 */

export const dynamic = 'force-dynamic'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type SpotCategory = 'cafe' | 'food' | 'bar' | 'nightlife' | 'outdoors' | 'activity' | 'shop' | 'other'

interface PublicSpot {
    id: string
    name: string
    city: string | null
    category: SpotCategory | string | null
    cover_url: string | null
    cover_source: 'venue' | 'stock' | null
    photo_credit: string | null
    photo_credit_url: string | null
    rating_avg: number | null
    rating_count: number | null
    been_count: number | null
    save_count: number | null
    venue: { name: string | null; slug: string | null; avatar_url: string | null; verified: boolean } | null
}

/** Labels exactly as the app shows them (#425). */
const CATEGORY: Record<SpotCategory, { label: string; icon: LucideIcon }> = {
    cafe: { label: 'Café', icon: Coffee },
    food: { label: 'Food', icon: UtensilsCrossed },
    bar: { label: 'Bar', icon: Wine },
    nightlife: { label: 'Nightlife', icon: Music },
    outdoors: { label: 'Outdoors', icon: Trees },
    activity: { label: 'Activity', icon: Sparkles },
    shop: { label: 'Shop', icon: ShoppingBag },
    other: { label: 'Other', icon: MapPin },
}

function categoryOf(spot: PublicSpot) {
    return CATEGORY[(spot.category ?? 'other') as SpotCategory] ?? CATEGORY.other
}

const getSpot = cache(async (id: string): Promise<PublicSpot | null> => {
    // A malformed uuid makes Postgres raise 22P02, which would surface as a 500
    // rather than the 404 we want.
    if (!UUID_RE.test(id)) return null

    const supabase = createPublicClient()
    const { data, error } = await supabase.rpc('get_public_spot', { p_spot_id: id })
    if (error || !data) return null
    return data as PublicSpot
})

/** "★ 4.6 (12)", or null when nobody has rated it yet. */
function ratingText(spot: PublicSpot): string | null {
    if (spot.rating_avg == null || !spot.rating_count) return null
    return `★ ${Number(spot.rating_avg).toFixed(1)} (${spot.rating_count})`
}

function count(n: number | null | undefined, one: string, many: string): string | null {
    if (!n || n <= 0) return null
    return `${n.toLocaleString('en-PH')} ${n === 1 ? one : many}`
}

/** Only http(s) links are rendered as links. The credit URL is stored data. */
function safeHref(url: string | null): string | null {
    if (!url) return null
    try {
        const u = new URL(url)
        return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null
    } catch {
        return null
    }
}

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
    const { id } = await params
    const spot = await getSpot(id)

    if (!spot) return { title: 'Spot not found', robots: { index: false, follow: false } }

    const description = [categoryOf(spot).label, spot.city, ratingText(spot)].filter(Boolean).join(' · ')

    return {
        title: spot.name, // the root layout template appends " | HangHut"
        description,
        alternates: { canonical: `/spots/${spot.id}` },
        openGraph: {
            type: 'website',
            url: `/spots/${spot.id}`,
            siteName: 'HangHut',
            title: spot.name,
            description,
            images: spot.cover_url ? [{ url: spot.cover_url, alt: spot.name }] : [],
        },
        twitter: {
            card: spot.cover_url ? 'summary_large_image' : 'summary',
            title: spot.name,
            description,
            images: spot.cover_url ? [spot.cover_url] : [],
        },
    }
}

export default async function PublicSpotPage({ params }: { params: Promise<{ id: string }> }) {
    const { id } = await params
    const spot = await getSpot(id)

    // NULL covers both "no such id" and "hidden on purpose". Same 404 for both,
    // so the page never confirms that a hidden place exists.
    if (!spot) notFound()

    const cat = categoryOf(spot)
    const CatIcon = cat.icon
    const rating = ratingText(spot)
    const been = count(spot.been_count, 'person has been', 'people have been')
    const saved = count(spot.save_count, 'save', 'saves')
    const creditHref = safeHref(spot.photo_credit_url)
    const venue = spot.venue
    const venueHref = venue?.slug ? `/${venue.slug}` : null

    return (
        <main className="min-h-screen bg-background">
            <div className="mx-auto w-full max-w-2xl px-4 py-8 sm:py-12">

                <article className="overflow-hidden rounded-2xl border border-border bg-card">
                    <div className="relative aspect-[16/9] w-full bg-muted">
                        {spot.cover_url ? (
                            // eslint-disable-next-line @next/next/no-img-element -- see header: any host
                            <img
                                src={spot.cover_url}
                                alt=""
                                className="absolute inset-0 h-full w-full object-cover"
                                fetchPriority="high"
                            />
                        ) : (
                            <div className="absolute inset-0 flex items-center justify-center bg-gradient-to-br from-primary/15 via-muted to-muted">
                                <CatIcon className="h-14 w-14 text-muted-foreground/50" aria-hidden />
                            </div>
                        )}

                        {/* Licence requirement: stock covers show their credit, linked. */}
                        {spot.cover_url && spot.photo_credit && (
                            <div className="absolute bottom-2 right-2 max-w-[85%]">
                                {creditHref ? (
                                    <a
                                        href={creditHref}
                                        target="_blank"
                                        rel="noopener noreferrer nofollow"
                                        className="block truncate rounded-full bg-black/60 px-2.5 py-1 text-[11px] leading-tight text-white backdrop-blur-sm hover:bg-black/75 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                                    >
                                        {spot.photo_credit}
                                    </a>
                                ) : (
                                    <span className="block truncate rounded-full bg-black/60 px-2.5 py-1 text-[11px] leading-tight text-white backdrop-blur-sm">
                                        {spot.photo_credit}
                                    </span>
                                )}
                            </div>
                        )}
                    </div>

                    <div className="p-5">
                        <div className="flex items-center gap-2 text-sm text-muted-foreground">
                            <span className="inline-flex items-center gap-1.5 rounded-full bg-muted px-2.5 py-0.5 text-xs font-medium text-foreground">
                                <CatIcon className="h-3.5 w-3.5" aria-hidden />
                                {cat.label}
                            </span>
                            {spot.city && (
                                <span className="inline-flex min-w-0 items-center gap-1">
                                    <MapPin className="h-3.5 w-3.5 shrink-0" aria-hidden />
                                    <span className="truncate">{spot.city}</span>
                                </span>
                            )}
                        </div>

                        {/* Plain text from the DB, rendered as text, never as HTML. */}
                        <h1 className="mt-3 text-2xl font-bold leading-tight text-balance">{spot.name}</h1>

                        <dl className="mt-4 flex flex-wrap gap-x-5 gap-y-2 text-sm">
                            <div className="flex items-center gap-1.5">
                                <Star className={`h-4 w-4 shrink-0 ${rating ? 'fill-amber-400 text-amber-400' : 'text-muted-foreground'}`} aria-hidden />
                                <dt className="sr-only">Rating</dt>
                                <dd className="tabular-nums">
                                    {rating
                                        ? <><span className="font-semibold">{Number(spot.rating_avg).toFixed(1)}</span> <span className="text-muted-foreground">({spot.rating_count} {spot.rating_count === 1 ? 'rating' : 'ratings'})</span></>
                                        : <span className="text-muted-foreground">No ratings yet</span>}
                                </dd>
                            </div>
                            {been && (
                                <div className="flex items-center gap-1.5">
                                    <Footprints className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                                    <dt className="sr-only">Visits</dt>
                                    <dd className="tabular-nums">{been}</dd>
                                </div>
                            )}
                            {saved && (
                                <div className="flex items-center gap-1.5">
                                    <Bookmark className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                                    <dt className="sr-only">Saves</dt>
                                    <dd className="tabular-nums">{saved}</dd>
                                </div>
                            )}
                        </dl>

                        {/* A partner manages this place: link to their HangHut page. */}
                        {venue?.name && (
                            <div className="mt-5 border-t border-border pt-5">
                                {venueHref ? (
                                    <Link href={venueHref} className="group flex items-center gap-3 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                                        <VenueRow venue={venue} />
                                    </Link>
                                ) : (
                                    <div className="flex items-center gap-3"><VenueRow venue={venue} /></div>
                                )}
                            </div>
                        )}
                    </div>
                </article>

                {/* Reviews, saving and "been here" all live in the app. */}
                <section className="mt-8 rounded-2xl border border-border bg-muted/30 p-6 text-center">
                    <h2 className="text-lg font-semibold">See what people say about {spot.name}</h2>
                    <p className="mx-auto mt-1 max-w-sm text-sm text-muted-foreground">
                        Reviews, photos and who&apos;s been here are in the HangHut app.
                    </p>
                    {/* /app sends each phone to its own store, which shows "Open" when
                        HangHut is already installed. A same-site link back to /spots
                        would not open the app: iOS ignores universal links tapped on
                        the domain they belong to. */}
                    <Link
                        href="/app"
                        className="mt-5 inline-flex h-11 items-center justify-center rounded-full bg-primary px-6 text-sm font-semibold text-primary-foreground hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                    >
                        Open in HangHut
                    </Link>
                    <StoreButtons className="mt-5 justify-center" />
                </section>
            </div>
        </main>
    )
}

function VenueRow({ venue }: { venue: NonNullable<PublicSpot['venue']> }) {
    const name = venue.name ?? ''
    return (
        <>
            <div className="relative h-10 w-10 shrink-0 overflow-hidden rounded-full bg-muted">
                {venue.avatar_url ? (
                    // eslint-disable-next-line @next/next/no-img-element -- partner-hosted, any host
                    <img src={venue.avatar_url} alt="" className="h-full w-full object-cover" />
                ) : (
                    <div className="flex h-full w-full items-center justify-center text-sm font-semibold text-muted-foreground">
                        {name.charAt(0).toUpperCase()}
                    </div>
                )}
            </div>
            <div className="min-w-0">
                <div className="text-xs text-muted-foreground">Managed by</div>
                <div className="flex items-center gap-1.5">
                    <span className="truncate font-semibold group-hover:underline">{name}</span>
                    {venue.verified && <BadgeCheck className="h-4 w-4 shrink-0 text-primary" aria-label="Verified" />}
                </div>
            </div>
        </>
    )
}
