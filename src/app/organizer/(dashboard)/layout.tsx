import { createClient } from '@/lib/supabase/server'
import { redirect } from 'next/navigation'
import Link from 'next/link'
import { Button } from '@/components/ui/button'
import { Briefcase } from 'lucide-react'
import { getAuthUser, getPartner, getUserRole } from '@/lib/auth/cached'
import type { UserRole } from '@/lib/auth/cached'
import { OrganizerSidebar, OrganizerMobileNav } from '@/components/organizer/organizer-sidebar'
import { GuideProvider } from '@/components/organizer/guide/guide-provider'
import { SupportWidget } from '@/components/support/support-widget'
import { OrganizerThemeProvider, ORGANIZER_THEME_SCRIPT } from '@/components/organizer/organizer-theme'
import { storefrontUrl } from '@/lib/events/urls'
import type { Viewport } from 'next'
// Role-based nav visibility matrix
const NAV_PERMISSIONS: Record<string, UserRole['role'][]> = {
    dashboard:    ['owner', 'manager', 'finance', 'marketing'],
    events:       ['owner', 'manager'],
    payouts:      ['owner', 'finance'],
    advertising:  ['owner', 'finance'],
    email:        ['owner', 'marketing'],
    team:         ['owner'],
    scanner:      ['owner', 'manager', 'scanner'],
    settings:     ['owner', 'manager'],
    developers:   ['owner'],
    embed:        ['owner', 'marketing'],
    verification: ['owner'],
}


/**
 * The ONE place that opts back out of the root's `only light`.
 *
 * The dashboard has a real dark mode (own provider, `.dark` on <html>), so it
 * must declare both schemes or the browser renders native scrollbars, form
 * controls and autofill light-on-dark. Everything else under the root stays
 * `only light` -- see src/app/layout.tsx for why.
 */
export const viewport: Viewport = { colorScheme: 'light dark' }

export function hasAccess(section: string, role: UserRole['role']): boolean {
    return NAV_PERMISSIONS[section]?.includes(role) ?? false
}

export default async function OrganizerLayout({
    children,
}: {
    children: React.ReactNode
}) {
    const { user } = await getAuthUser()
    if (!user) redirect('/organizer/login')

    // Resolve partner + role in parallel (was sequential). getPartner now also
    // returns custom_domain / subscriptions_enabled, so the separate partners
    // query below is gone — one partners read instead of three.
    const [partner, userRole] = await Promise.all([
        getPartner(user.id),
        getUserRole(user.id),
    ])

    if (!partner) {
        return (
            <div className="min-h-screen bg-background flex items-center justify-center p-4">
                <div className="max-w-md text-center space-y-4">
                    <Briefcase className="h-16 w-16 mx-auto text-primary" />
                    <h1 className="text-2xl font-bold">Partner Access Required</h1>
                    <p className="text-muted-foreground">
                        You don&apos;t have a partner account. Apply to become an organizer or ask your team admin to invite you.
                    </p>
                    <Button onClick={async () => {
                        'use server'
                        const supabase = await createClient()
                        await supabase.auth.signOut()
                        redirect('/organizer/login')
                    }}>
                        Back to Login
                    </Button>
                </div>
            </div>
        )
    }

    const role = userRole?.role ?? 'scanner'
    const isVerified = true

    // Storefront link derives from partner fields fetched above (no extra query).
    // This was the ONE place in the product that already preferred the custom
    // domain -- the logic now lives in @/lib/events/urls so every other link
    // builder reads the same answer instead of reinventing it wrongly.
    const pf = partner as any
    const storefrontLink = storefrontUrl(partner)

    const capabilities: string[] = pf.capabilities ?? ['organizer']

    const navProps = {
        role,
        isVerified,
        businessName: partner.business_name,
        partnerSlug: partner.slug ?? null,
        storefrontUrl: storefrontLink,
        capabilities,
        subscriptionsEnabled: pf.subscriptions_enabled === true,
        merchEnabled: pf.merch_enabled === true,
    }

    // Everyone sees the welcome tour once, existing organizers included. The
    // flag lives on the auth user so it follows them across devices; see
    // guide-provider.tsx for why there is no table behind it.
    const tourSeen = Boolean(user.user_metadata?.organizer_tour_seen_at)

    return (
        <OrganizerThemeProvider>
            {/* Applies the stored theme before this subtree paints. Inlined here
                rather than in the root layout so it only ever runs for the
                dashboard -- the public site is light-only. */}
            <script dangerouslySetInnerHTML={{ __html: ORGANIZER_THEME_SCRIPT }} />
        <GuideProvider userId={user.id} businessName={partner.business_name} tourSeen={tourSeen}>
        <div className="min-h-screen bg-background flex">
            {/* Sidebar */}
            <OrganizerSidebar {...navProps} />

            {/* Main content — offset by sidebar width on md+ */}
            <div className="flex-1 min-w-0 md:ml-56">
                {/* Mobile top bar */}
                <header className="md:hidden flex items-center justify-between gap-3 px-4 py-3 border-b bg-card sticky top-0 z-30">
                    <OrganizerMobileNav {...navProps} />
                    <Link href="/organizer" className="mr-auto">
                        <div className="bg-primary px-3 py-1.5 rounded transform -rotate-1">
                            <span className="font-headline font-bold text-sm text-primary-foreground">HANGHUT</span>
                        </div>
                    </Link>
                    <span className="text-sm font-medium truncate max-w-[140px]">{partner.business_name}</span>
                </header>

                <main className="p-6 md:p-8">
                    {children}
                </main>
            </div>

            {/* Support is available from anywhere in the dashboard, which is the
                point: the moment an organizer needs help is the moment they are
                already stuck on a specific screen, not a moment later on a
                contact page they have to go find. */}
            <SupportWidget role={role} />
        </div>
        </GuideProvider>
        </OrganizerThemeProvider>
    )
}
