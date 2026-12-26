import { cache, type CSSProperties } from 'react'
import { toSocialHref } from '@/lib/social-links'
import { createClient } from '@/lib/supabase/server'
import { notFound } from 'next/navigation'
import Image from 'next/image'
import { PublicEventCard } from '@/components/events/public-event-card'
import { Globe, Instagram, Facebook, Twitter, Calendar, Megaphone, History } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Metadata } from 'next'
import { eventsNotEndedBefore, eventsEndedBefore } from '@/lib/datetime'
import { Inter, Playfair_Display, Space_Mono } from 'next/font/google'
import { Badge } from '@/components/ui/badge'
import { BrandingProvider } from '@/components/storefront/branding-provider'
import { StorefrontHeroVideo } from '@/components/storefront/storefront-hero-video'
import { ProfileActions } from '@/components/storefront/profile-actions'
import { storefrontUrl, platformOrigin } from '@/lib/events/urls'
import { cn, hexToHsl } from '@/lib/utils'
import { sanitize } from '@/lib/sanitize'
import { SectionRenderer } from '@/components/storefront/section-renderer'
import { StorefrontNavbar } from '@/components/storefront/storefront-navbar'
import { SubscriptionSection } from '@/components/storefront/subscription-section'
import { getSubscriptionStatus } from '@/lib/subscriptions/access'
import { sanitizeCustomCss } from '@/lib/storefront-custom-css'
import { getEventThemeCss } from '@/lib/event-themes'
import { StorefrontPreviewBridge } from '@/components/organizer/storefront-preview-bridge'
import { CaptureAttribution } from '@/components/tracking/track-view'
import { getPublicMerch } from '@/lib/merch/public-actions'
import { getPublicBadges } from '@/lib/badges/public-actions'

const inter = Inter({ subsets: ['latin'], variable: '--font-sans' })
const playfair = Playfair_Display({ subsets: ['latin'], variable: '--font-serif' })
const spaceMono = Space_Mono({ weight: '400', subsets: ['latin'], variable: '--font-mono' })

export const revalidate = 60 // ISR: cache for 60 seconds

const getPartnerAndEvents = cache(async (slug: string) => {
    // Browsers ask for /favicon.ico (and bots for /robots.txt-style files) on
    // their own, and this catch-all route used to turn each one into a partner
    // lookup plus a logged error. No partner slug contains a dot, so a dotted
    // "slug" is a file request: skip the database.
    if (slug.includes('.')) return null

    const supabase = await createClient()
    const { data: partner, error } = await supabase
        .from('partners')
        .select('id, business_name, slug, description, profile_photo_url, cover_image_url, social_links, branding, verified, show_membership_tab, subscriptions_enabled, custom_domain, custom_domain_verified')
        .eq('slug', slug)
        .maybeSingle()

    if (error) {
        console.error('[Storefront] Error finding slug:', slug, error)
        return null
    }
    // A slug nobody owns is an ordinary 404, not an error worth logging.
    if (!partner) return null

    const now = new Date().toISOString()
    const showPast = partner.branding?.content?.show_past_events ?? false

    // Parallel fetch for events — subscriber-only events hidden from public listings
    const queries = [
        supabase
            .from('events')
            .select('id, title, description, status, start_datetime, end_datetime, venue_name, address, city, capacity, cover_image_url, ticket_price, event_type, created_at')
            .eq('organizer_id', partner.id)
            .eq('status', 'active')
            .neq('is_subscriber_only', true)
            .neq('invite_only', true)
            // Still-running counts as upcoming. `start_datetime >= now` dropped a
            // multi-day event from its own brand page on day two, while the doors
            // were open — see eventsNotEndedBefore.
            .or(eventsNotEndedBefore(now))
            .order('start_datetime', { ascending: true })
    ]

    if (showPast) {
        queries.push(
            supabase
                .from('events')
                .select('id, title, description, status, start_datetime, end_datetime, venue_name, address, city, capacity, cover_image_url, ticket_price, event_type, created_at')
                .eq('organizer_id', partner.id)
                .eq('status', 'active')
                .neq('is_subscriber_only', true)
                .neq('invite_only', true)
                // The exact complement of the query above. `start_datetime < now`
                // filed a RUNNING event under "past", which is worse than hiding it.
                .or(eventsEndedBefore(now))
                .order('start_datetime', { ascending: false })
                .limit(12)
        )
    }

    const results = await Promise.all(queries)
    const rawUpcoming = results[0]?.data || []
    const past = showPast && results[1] ? (results[1].data || []) : []

    // Batch ticket count — single RPC call instead of N+1 queries
    const allEventIds = [...rawUpcoming, ...past].map((e: any) => e.id)
    let ticketCountMap = new Map<string, number>()

    if (allEventIds.length > 0) {
        const { data: counts } = await supabase.rpc('get_ticket_counts_by_events', {
            p_event_ids: allEventIds
        })
        if (counts) {
            counts.forEach((c: any) => ticketCountMap.set(c.event_id, Number(c.sold_count)))
        }
    }

    const upcoming = rawUpcoming.map((event: any) => ({
        ...event,
        tickets_sold: ticketCountMap.get(event.id) || 0,
    }))

    const enrichedPast = past.map((event: any) => ({
        ...event,
        tickets_sold: ticketCountMap.get(event.id) || 0,
    }))

    // Subscription tiers + published posts
    const [tiersRes, postsRes] = await Promise.all([
        supabase
            .from('subscription_tiers')
            .select('id, name, description, price_monthly')
            .eq('partner_id', partner.id)
            .eq('is_active', true)
            .order('price_monthly', { ascending: true }),
        supabase
            .from('subscription_posts')
            .select('id, title, body, published_at, gated_url, gated_url_label, subscription_tiers(name)')
            .eq('partner_id', partner.id)
            .not('published_at', 'is', null)
            .lte('published_at', new Date().toISOString())
            .order('published_at', { ascending: false })
            .limit(10),
    ])

    // Subscriptions are feature-gated per partner — hide membership content when off.
    const subsOn = (partner as any).subscriptions_enabled === true
    return {
        partner,
        upcoming,
        past: enrichedPast,
        tiers: subsOn ? (tiersRes.data || []) : [],
        posts: subsOn ? (postsRes.data || []) : [],
    }
})

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
    const { slug } = await params
    const data = await getPartnerAndEvents(slug)
    if (!data) return { title: 'Organizer Not Found' }
    // The brand page had NO canonical at all, so a storefront reachable on the
    // apex, a subdomain and a custom domain gave search engines three equal
    // copies and no hint which one the organizer actually wanted. Name it, and
    // name their own domain where they have one.
    const canonical = storefrontUrl(data.partner) ?? undefined
    return {
        title: `${data.partner.business_name} - HangHut`,
        description: data.partner.description || `Browse events by ${data.partner.business_name}`,
        ...(canonical ? { alternates: { canonical } } : {}),
        openGraph: {
            ...(canonical ? { url: canonical } : {}),
            images: data.partner.cover_image_url ? [data.partner.cover_image_url] : [],
        },
        icons: {
            icon: data.partner.branding?.favicon_url || data.partner.profile_photo_url || '/favicon.ico',
        }
    }
}

export default async function StorefrontPage({
    params,
    searchParams,
}: {
    params: Promise<{ slug: string }>
    searchParams: Promise<{ hh_preview?: string; hh_theme?: string; hh_font?: string }>
}) {
    const { slug } = await params
    const sp = await searchParams
    const isPreview = sp.hh_preview === '1'
    const data = await getPartnerAndEvents(slug)

    if (!data) notFound()

    const { partner, upcoming, past, tiers, posts } = data

    // Subscription status for the current viewer (non-blocking, no auth = not subscribed)
    const subscriptionStatus = await getSubscriptionStatus(partner.id).catch(() => ({
        isAuthenticated: false, isActive: false, status: null, subscriptionId: null, tierId: null, tierName: null, currentPeriodEnd: null, cancelledAt: null,
    }))
    const social = partner.social_links || {}
    const branding = partner.branding || {}
    const layout = branding.design?.layout || 'modern'
    const fontPreference = branding.design?.font || 'sans'
    const showFooter = branding.design?.show_footer ?? true
    const enableAnimations = branding.design?.enable_animations ?? true
    const showNavbar = branding.design?.show_navbar ?? 
        (branding.selected_template === 'festival' || branding.selected_template === 'classic' || false)
    const announcement = branding.announcement || {}
    const sortBy = branding.content?.sort_by || 'upcoming'
    const hasSections = Array.isArray(branding.sections) && branding.sections.length > 0

    // ── Merch on the brand page ──
    // getPublicMerch is itself gated on partners.merch_enabled and returns [] when
    // the partner isn't switched on, so this is safe to call unconditionally.
    // Called WITHOUT an eventId: on a storefront the shopper sees everything the
    // brand sells, not one show's table.
    const merch = await getPublicMerch(partner.id)

    // ── Badges on the brand page ──
    // Deliberately NOT auto-appended the way merch is above. Merch is stock the
    // organizer is trying to sell, so hiding it is a bug; badges are a reward
    // programme, and putting one on a public page is a promise. Only fetched when
    // the organizer has actually placed the section.
    const wantsBadges = hasSections
        && branding.sections.some((sec: any) => sec.type === 'badges' && sec.visible !== false)
    const badges = wantsBadges ? await getPublicBadges(partner.id) : []

    // If a partner has merch but hasn't added the section, append it rather than
    // leaving stock invisible. The section builder is opt-in and most partners
    // have never opened it — an organizer who uploads products and sees nothing
    // on their page would reasonably conclude merch is broken. Once they add or
    // reorder a Merch section themselves, their arrangement wins.
    const sections = hasSections
        ? (merch.length > 0 && !branding.sections.some((sec: any) => sec.type === 'merch')
            ? [...branding.sections, { type: 'merch', visible: true, config: { heading: 'Merch' } }]
            : branding.sections)
        : []

    // ── Art-directed theme + custom-CSS skin (shared engine with event pages) ──
    // A theme id restyles the storefront's shared section hooks (data-hh-card etc.)
    // via event-themes.ts; custom CSS is the HelixPay-style escape hatch. In the
    // Settings live-preview iframe (?hh_preview=1) the organizer's unsaved theme
    // arrives as a URL param so it previews on reload. Colours + custom CSS preview
    // live via the postMessage bridge. brandAccent feeds --hh-accent so themes
    // follow the brand colour, exactly like the event page.
    const pageTheme: string = (isPreview && sp.hh_theme) || branding.design?.theme || 'classic'
    const themeCss = getEventThemeCss(pageTheme)
    const storefrontCustomCss = sanitizeCustomCss(branding.custom_css)
    const brandAccent: string = branding.colors?.primary || '#4E47DC'

    // Sort Upcoming Events
    const sortedUpcoming = [...upcoming].sort((a, b) => {
        if (sortBy === 'newest') return new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
        if (sortBy === 'alpha') return a.title.localeCompare(b.title)
        // Default 'upcoming' is already sorted by DB, but safe to retain
        return new Date(a.start_datetime).getTime() - new Date(b.start_datetime).getTime()
    })

    // Font Mapping. Legacy keys (sans/serif/mono) + the new keys that alias to an
    // already-optimised next/font face render via className (no extra webfont
    // request). The five display faces load from Google + apply via inline
    // font-family. In the Settings preview iframe an unsaved pick rides ?hh_font.
    const activeFont: string = (isPreview && sp.hh_font) || fontPreference
    const nextFontClass: Record<string, string> = {
        sans: inter.className, inter: inter.className,
        serif: playfair.className, playfair: playfair.className,
        mono: spaceMono.className,
    }
    const GOOGLE_FONTS: Record<string, { stack: string; url: string }> = {
        outfit:    { stack: "'Outfit', sans-serif",            url: 'https://fonts.googleapis.com/css2?family=Outfit:wght@400;600;700;900&display=swap' },
        grotesk:   { stack: "'Space Grotesk', sans-serif",     url: 'https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@400;600;700&display=swap' },
        cormorant: { stack: "'Cormorant Garamond', serif",     url: 'https://fonts.googleapis.com/css2?family=Cormorant+Garamond:wght@400;600;700&display=swap' },
        dmserif:   { stack: "'DM Serif Display', serif",        url: 'https://fonts.googleapis.com/css2?family=DM+Serif+Display&display=swap' },
        bebas:     { stack: "'Bebas Neue', cursive",            url: 'https://fonts.googleapis.com/css2?family=Bebas+Neue&display=swap' },
    }
    const googleFont = GOOGLE_FONTS[activeFont] || null
    const fontClass = googleFont ? '' : (nextFontClass[activeFont] || inter.className)
    // The shared theme CSS (event-themes.ts) styles headings with var(--font-heading),
    // and the Settings live-preview bridge sets --font-heading/--font-body directly —
    // but this page never defined them, so the preview and the live page disagreed.
    // Define both from the storefront's single font pick.
    const fontStack = googleFont
        ? googleFont.stack
        : (activeFont === 'serif' || activeFont === 'playfair') ? playfair.style.fontFamily
        : (activeFont === 'mono') ? spaceMono.style.fontFamily
        : inter.style.fontFamily
    // Brand colour must drive the PRIMARY token, not just --hh-accent: every
    // bg-primary / text-primary element paints from --primary, so without this the
    // saved page kept the app's default indigo while the preview (which does set it)
    // showed the organizer's colour.
    const brandHsl = hexToHsl(brandAccent)

    // Animation Helpers
    const animate = (delay: string = '') => enableAnimations ? `animate-in fade-in slide-in-from-bottom-4 duration-700 ${delay} fill-mode-both` : ''

    // Storefront mode resolution: honor branding override, else auto-detect from content.
    // When subscriptions are gated off, ignore a 'membership' override so the page
    // doesn't show an empty membership storefront.
    const subsEnabled = (partner as any).subscriptions_enabled === true
    const primaryModeOverride = subsEnabled ? (branding.design?.primary_mode as string | undefined) : undefined
    const hasUpcoming = upcoming.length > 0
    const hasTiers = tiers.length > 0
    const resolvedMode: 'events' | 'membership' | 'hybrid' | 'profile' =
        (primaryModeOverride && primaryModeOverride !== 'auto')
            ? (primaryModeOverride as 'events' | 'membership' | 'hybrid' | 'profile')
            : hasTiers && !hasUpcoming ? 'membership'
            : hasTiers && hasUpcoming ? 'hybrid'
            : hasUpcoming ? 'events'
            : 'profile'

    const stat1 = resolvedMode === 'membership'
        ? { value: tiers.length, label: tiers.length === 1 ? 'Tier' : 'Tiers' }
        : { value: upcoming.length, label: 'Events' }
    const stat2 = resolvedMode === 'membership'
        ? { value: posts.length, label: 'Posts' }
        : resolvedMode === 'hybrid'
        ? { value: tiers.length, label: tiers.length === 1 ? 'Tier' : 'Tiers' }
        : { value: past.length, label: 'Past' }

    // Helper for Social Buttons
    const SocialButtons = () => (
        <div className="flex gap-2 mb-6 justify-center lg:justify-start">
            {social.website && (
                <Button variant="outline" size="icon" className="h-8 w-8 rounded-full hover:text-primary hover:border-primary transition-colors" asChild>
                    <a href={toSocialHref('website', social.website)!} target="_blank" rel="noopener"><Globe className="h-4 w-4" /></a>
                </Button>
            )}
            {social.instagram && (
                <Button variant="outline" size="icon" className="h-8 w-8 rounded-full hover:text-pink-500 hover:border-pink-500 transition-colors" asChild>
                    <a href={toSocialHref('instagram', social.instagram)!} target="_blank" rel="noopener"><Instagram className="h-4 w-4" /></a>
                </Button>
            )}
            {social.facebook && (
                <Button variant="outline" size="icon" className="h-8 w-8 rounded-full hover:text-blue-600 hover:border-blue-600 transition-colors" asChild>
                    <a href={toSocialHref('facebook', social.facebook)!} target="_blank" rel="noopener"><Facebook className="h-4 w-4" /></a>
                </Button>
            )}
            {social.twitter && (
                <Button variant="outline" size="icon" className="h-8 w-8 rounded-full hover:text-sky-500 hover:border-sky-500 transition-colors" asChild>
                    <a href={toSocialHref('twitter', social.twitter)!} target="_blank" rel="noopener"><Twitter className="h-4 w-4" /></a>
                </Button>
            )}
        </div>
    )

    return (
        <BrandingProvider branding={branding}>
            {/* Persist first-touch attribution so events opened from this storefront are credited to it. */}
            <CaptureAttribution surface="storefront" />
            {/* Dynamic Font Class Wrapper */}
            <div
                data-hh-storefront
                data-hh-theme={pageTheme}
                className={cn("min-h-screen bg-background flex flex-col", fontClass)}
                style={{
                    '--hh-accent': brandAccent,
                    '--font-heading': fontStack,
                    '--font-body': fontStack,
                    ...(brandHsl ? { '--primary': brandHsl, '--ring': brandHsl } : {}),
                    ...(googleFont ? { fontFamily: googleFont.stack } : {}),
                } as CSSProperties}
            >
                {/* Webfont for display faces (Inter/Playfair/Mono are next/font, no link). */}
                {googleFont && <link rel="stylesheet" href={googleFont.url} />}
                {/* Art-directed theme CSS, then the custom-CSS skin (skin wins ties),
                    then the live-preview bridge when rendered inside the editor iframe. */}
                {themeCss && <style>{themeCss}</style>}
                {storefrontCustomCss && <style dangerouslySetInnerHTML={{ __html: storefrontCustomCss }} />}
                {isPreview && <StorefrontPreviewBridge />}

                {/* Announcement Bar */}
                {announcement.enabled && announcement.text && (
                    <div className="bg-primary text-primary-foreground px-4 py-3 relative text-center">
                        <p className="text-sm font-medium flex items-center justify-center gap-2">
                            <Megaphone className="h-4 w-4 animate-pulse" />
                            {announcement.link ? (
                                <a href={announcement.link} target="_blank" className="hover:underline underline-offset-4">
                                    {announcement.text}
                                </a>
                            ) : (
                                <span>{announcement.text}</span>
                            )}
                        </p>
                    </div>
                )}

                {/* ─── SECTION-BASED RENDERING ─── */}
                {hasSections ? (
                    <>
                        {showNavbar && (
                            <StorefrontNavbar
                                partner={partner}
                                sections={sections}
                                fontClass={fontClass}
                                isLoggedIn={subscriptionStatus.isAuthenticated}
                            />
                        )}
                        <SectionRenderer
                            sections={sections}
                            partner={partner}
                            events={upcoming}
                            pastEvents={past}
                            merch={merch}
                            badges={badges}
                        />
                        {/* Membership section for section-based storefronts: show unless mode is explicitly events-only */}
                        {hasTiers && resolvedMode !== 'events' && (
                            <div className="container mx-auto px-4 py-12">
                                <SubscriptionSection
                                    tiers={tiers}
                                    postCount={posts.length}
                                    subscriptionStatus={subscriptionStatus as any}
                                    partnerName={partner.business_name}
                                    partnerSlug={partner.slug}
                                />
                            </div>
                        )}
                        <div className="grow" />
                    </>
                ) : (
                <>

                {/* --- MODERN LAYOUT (Default) --- */}
                {layout === 'modern' && (
                    <>
                        {/* Immersive Hero Section */}
                        <div className={cn("relative w-full h-[400px] md:h-[500px] overflow-hidden group", animate())}>
                            {branding.video_url ? (
                                <>
                                    <div className="absolute inset-0 bg-gradient-to-t from-background via-background/20 to-transparent z-10 pointer-events-none" />
                                    <StorefrontHeroVideo videoUrl={branding.video_url} />
                                </>
                            ) : partner.cover_image_url ? (
                                <>
                                    <div className="absolute inset-0 bg-gradient-to-t from-background via-background/20 to-transparent z-10" />
                                    <Image
                                        src={partner.cover_image_url}
                                        alt="Cover"
                                        fill
                                        sizes="100vw"
                                        className="object-cover transition-transform duration-700 ease-out group-hover:scale-105"
                                        priority
                                    />
                                </>
                            ) : (
                                <div className="w-full h-full bg-gradient-to-br from-primary/20 via-background to-background z-0 flex items-center justify-center">
                                    <div className="text-primary/10 font-bold text-9xl select-none tracking-tighter">
                                        {partner.business_name.slice(0, 2).toUpperCase()}
                                    </div>
                                </div>
                            )}
                        </div>

                        {/* Profile Content Container */}
                        <div className="container mx-auto px-4 relative z-20 -mt-32 pb-20 grow">
                            <div className="flex flex-col lg:flex-row gap-8 items-start">

                                {/* Left Column: Brand Identity Card */}
                                <div className={cn("w-full lg:w-[350px] shrink-0 space-y-6", animate('delay-100'))}>
                                    <div className="bg-card/80 backdrop-blur-xl border border-white/10 rounded-3xl p-6 shadow-2xl dark:shadow-none overflow-hidden relative">
                                        <div className="absolute top-0 right-0 w-32 h-32 bg-primary/20 blur-[60px] rounded-full pointer-events-none" />

                                        <div className="relative flex flex-col items-center text-center">
                                            {/* Logo Avatar */}
                                            <div className="w-32 h-32 rounded-full p-1 bg-background shadow-xl mb-4 relative z-10">
                                                <div className="w-full h-full rounded-full overflow-hidden bg-muted flex items-center justify-center">
                                                    {partner.profile_photo_url ? (
                                                        <img
                                                            src={partner.profile_photo_url}
                                                            alt={partner.business_name}
                                                            className="w-full h-full object-cover"
                                                        />
                                                    ) : (
                                                        <span className="text-3xl font-bold text-primary">{partner.business_name.charAt(0)}</span>
                                                    )}
                                                </div>
                                                {partner.verified && (
                                                    <div className="absolute bottom-1 right-1 bg-blue-500 text-white p-1.5 rounded-full ring-4 ring-background" title="Verified Partner">
                                                        <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3} d="M5 13l4 4L19 7" />
                                                        </svg>
                                                    </div>
                                                )}
                                            </div>

                                            <h1 className="text-2xl font-bold tracking-tight mb-1">{partner.business_name}</h1>
                                            <p className="text-sm text-muted-foreground mb-4">@{partner.slug}</p>

                                            <SocialButtons />

                                            <div className="w-full space-y-2">
                                                <ProfileActions shareUrl={storefrontUrl(partner) ?? platformOrigin()} partnerId={partner.id} partnerName={partner.business_name} />
                                            </div>
                                        </div>
                                    </div>

                                    {/* Mini Stats */}
                                    {resolvedMode !== 'profile' && (
                                        <div className={cn("bg-card border rounded-2xl p-4 flex justify-around text-center", animate('delay-200'))}>
                                            <div>
                                                <div className="text-2xl font-bold">{stat1.value}</div>
                                                <div className="text-xs text-muted-foreground uppercase tracking-wider font-semibold">{stat1.label}</div>
                                            </div>
                                            <div className="w-px bg-border my-1" />
                                            <div>
                                                <div className="text-2xl font-bold">{stat2.value}</div>
                                                <div className="text-xs text-muted-foreground uppercase tracking-wider font-semibold">{stat2.label}</div>
                                            </div>
                                        </div>
                                    )}
                                </div>

                                {/* Right Column: Content */}
                                <div className={cn("flex-1 min-w-0 pt-8 lg:pt-0 space-y-8", animate('delay-300'))}>
                                    {(branding.description_html || partner.description) && (
                                        <div className="prose dark:prose-invert max-w-none">
                                            <h2 className="text-3xl font-bold mb-4 bg-clip-text text-transparent bg-gradient-to-r from-foreground to-foreground/60">About Us</h2>
                                            {branding.description_html ? (
                                                <div dangerouslySetInnerHTML={{ __html: sanitize(branding.description_html) }} />
                                            ) : (
                                                <p className="text-lg leading-relaxed text-muted-foreground">{partner.description}</p>
                                            )}
                                        </div>
                                    )}

                                    {/* Membership / hybrid: subscription section leads content */}
                                    {(resolvedMode === 'membership' || resolvedMode === 'hybrid') && (
                                        <SubscriptionSection
                                            tiers={tiers}
                                            postCount={posts.length}
                                            subscriptionStatus={subscriptionStatus as any}
                                            partnerName={partner.business_name}
                                            partnerSlug={partner.slug}
                                        />
                                    )}

                                    {/* Events section: shown for events and hybrid modes */}
                                    {(resolvedMode === 'events' || resolvedMode === 'hybrid') && (
                                        <div className="space-y-8">
                                            <div className="space-y-6">
                                                <div className="flex items-center justify-between">
                                                    <h2 className="text-2xl font-bold flex items-center gap-2">
                                                        <Calendar className="h-6 w-6 text-primary" />
                                                        Upcoming Events
                                                    </h2>
                                                    {sortBy !== 'upcoming' && (
                                                        <Badge variant="outline" className="text-muted-foreground">
                                                            Sorted by {sortBy === 'newest' ? 'Newest' : 'A-Z'}
                                                        </Badge>
                                                    )}
                                                </div>
                                                {sortedUpcoming.length > 0 ? (
                                                    <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                                                        {sortedUpcoming.map((event: any) => (
                                                            <div key={event.id} className={animate('delay-500')}>
                                                                <PublicEventCard event={event} />
                                                            </div>
                                                        ))}
                                                    </div>
                                                ) : (
                                                    <EmptyState partnerName={partner.business_name} />
                                                )}
                                            </div>

                                            {past.length > 0 && (
                                                <div className={cn("space-y-6 pt-8 border-t opacity-80 hover:opacity-100 transition-opacity", animate('delay-700'))}>
                                                    <h2 className="text-xl font-bold text-muted-foreground flex items-center gap-2">
                                                        <History className="h-5 w-5" />
                                                        Past Events
                                                    </h2>
                                                    <div className="grid grid-cols-1 md:grid-cols-2 gap-6 opacity-75">
                                                        {past.map((event: any) => (
                                                            <div key={event.id} className="grayscale hover:grayscale-0 transition-all">
                                                                <PublicEventCard event={event} />
                                                            </div>
                                                        ))}
                                                    </div>
                                                </div>
                                            )}
                                        </div>
                                    )}
                                </div>
                            </div>
                        </div>
                    </>
                )}

                {/* --- CLASSIC LAYOUT --- */}
                {layout === 'classic' && (
                    <>
                        <div className="relative w-full bg-background pb-12">
                            {/* Short Hero */}
                            <div className="relative w-full h-[300px] overflow-hidden group">
                                {branding.video_url ? (
                                    <>
                                        <div className="absolute inset-0 bg-black/40 z-10 pointer-events-none" />
                                        <StorefrontHeroVideo videoUrl={branding.video_url} />
                                    </>
                                ) : partner.cover_image_url ? (
                                    <>
                                        <div className="absolute inset-0 bg-black/40 z-10" />
                                        <Image
                                            src={partner.cover_image_url}
                                            alt="Cover"
                                            fill
                                            sizes="100vw"
                                            className="object-cover blur-xs scale-110"
                                        />
                                    </>
                                ) : (
                                    <div className="w-full h-full bg-primary/10" />
                                )}

                            </div>

                            {/* Centered Profile Info (Moved below hero) */}
                            <div className={cn("relative z-20 flex flex-col items-center justify-center text-center px-4 -mt-16 mb-8", animate('delay-200'))}>
                                <div className="w-32 h-32 rounded-full border-[6px] border-background bg-background overflow-hidden mb-4 shadow-2xl">
                                    {partner.profile_photo_url ? (
                                        <img src={partner.profile_photo_url} className="w-full h-full object-cover" />
                                    ) : (
                                        <div className="w-full h-full bg-muted flex items-center justify-center">
                                            <span className="text-4xl font-bold text-muted-foreground">{partner.business_name.charAt(0)}</span>
                                        </div>
                                    )}
                                </div>
                                <h1 className="text-4xl md:text-5xl font-bold text-foreground mb-3 tracking-tight">{partner.business_name}</h1>

                                <SocialButtons />
                            </div>

                            <div className="container mx-auto px-4 max-w-5xl relative z-30">
                                <div className={cn("bg-card rounded-xl p-8 shadow-xs border space-y-8 min-h-[400px]", animate('delay-300'))}>
                                    {(branding.description_html || partner.description) && (
                                        <div className="text-center max-w-2xl mx-auto space-y-4">
                                            {branding.description_html ? (
                                                <div className="prose dark:prose-invert max-w-none text-left" dangerouslySetInnerHTML={{ __html: sanitize(branding.description_html) }} />
                                            ) : (
                                                <>
                                                    <p className="text-lg text-muted-foreground leading-relaxed">{partner.description}</p>
                                                    <div className="w-16 h-1 bg-primary mx-auto rounded-full" />
                                                </>
                                            )}
                                        </div>
                                    )}

                                    {resolvedMode !== 'profile' && (
                                        <div className="space-y-6">
                                            {(resolvedMode === 'membership' || resolvedMode === 'hybrid') && (
                                                <SubscriptionSection
                                                    tiers={tiers}
                                                    postCount={posts.length}
                                                    subscriptionStatus={subscriptionStatus as any}
                                                    partnerName={partner.business_name}
                                                    partnerSlug={partner.slug}
                                                />
                                            )}
                                            {(resolvedMode === 'events' || resolvedMode === 'hybrid') && (
                                                <>
                                                    <h2 className="text-2xl font-bold text-center">Events</h2>
                                                    {sortedUpcoming.length > 0 ? (
                                                        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
                                                            {sortedUpcoming.map((event: any) => (
                                                                <div key={event.id} className={animate('delay-500')}>
                                                                    <PublicEventCard event={event} />
                                                                </div>
                                                            ))}
                                                        </div>
                                                    ) : (
                                                        <EmptyState partnerName={partner.business_name} />
                                                    )}
                                                </>
                                            )}
                                        </div>
                                    )}

                                    {/* Past Events for Classic */}
                                    {past.length > 0 && (
                                        <div className={cn("space-y-6 pt-8 border-t", animate('delay-700'))}>
                                            <h2 className="text-xl font-bold text-center text-muted-foreground">Past Events</h2>
                                            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6 opacity-75">
                                                {past.map((event: any) => (
                                                    <div key={event.id} className="grayscale hover:grayscale-0 transition-all">
                                                        <PublicEventCard event={event} />
                                                    </div>
                                                ))}
                                            </div>
                                        </div>
                                    )}
                                </div>
                            </div>
                        </div>
                        <div className="grow" /> {/* Spacer */}
                    </>
                )}

                </>) /* end legacy fallback */}


                {/* --- FOOTER --- */}
                {showFooter && (
                    <footer className="border-t bg-muted/30 mt-auto">
                        <div className="container mx-auto px-4 py-8">
                            <div className="flex flex-col md:flex-row justify-between items-center gap-4 text-sm text-muted-foreground">
                                <div className="flex items-center gap-2">
                                    <span className="font-semibold text-foreground">{partner.business_name}</span>
                                    <span>© {new Date().getFullYear()}</span>
                                </div>
                                <div className="flex items-center gap-6">
                                    {social.website && <a href={toSocialHref('website', social.website)!} target="_blank" rel="noopener" className="hover:text-foreground">Website</a>}
                                    {social.instagram && <a href={social.instagram} target="_blank" className="hover:text-foreground">Instagram</a>}
                                    {social.facebook && <a href={social.facebook} target="_blank" className="hover:text-foreground">Facebook</a>}
                                </div>
                                <div className="flex items-center gap-1.5 opacity-60 hover:opacity-100 transition-opacity">
                                    <span>Powered by</span>
                                    <span className="font-bold tracking-tight text-foreground">HangHut</span>
                                </div>
                            </div>
                        </div>
                    </footer>
                )}
            </div>
        </BrandingProvider>
    )
}

function EmptyState({ partnerName }: { partnerName: string }) {
    return (
        <div className="flex flex-col items-center justify-center py-16 px-4 border-2 border-dashed border-muted rounded-3xl bg-muted/10 text-center w-full">
            <div className="w-16 h-16 bg-muted rounded-full flex items-center justify-center mb-4">
                <Calendar className="h-8 w-8 text-muted-foreground" />
            </div>
            <h3 className="text-xl font-semibold mb-1">No Upcoming Events</h3>
            <p className="text-muted-foreground max-w-sm">
                {partnerName} hasn't scheduled any upcoming events yet. Follow them to get notified!
            </p>
        </div>
    )
}
