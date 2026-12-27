import { createClient } from '@/lib/supabase/server'
import { hasVerifiedMfa } from '@/lib/admin/mfa-session'

/**
 * The authorisation check every admin SERVER ACTION must make for itself.
 *
 * Deliberately not a 'use server' module: a file with that directive turns
 * every export into a public endpoint, and this must only ever be called from
 * inside other actions.
 *
 * WHY EACH ACTION NEEDS IT: a server action is a public POST endpoint no
 * matter which page imports it. The /admin layout's redirect protects the
 * admin PAGES; it does nothing for the actions those pages call. Audit of
 * 2026-12-27 found actions that checked nothing (moderation: delete any post,
 * hangout or message) or only "is someone signed in" (push broadcasts: any app
 * user could notify every user; APK releases), all running with the
 * service-role client.
 *
 * The bar is the admin layout's own: signed in, `is_user_admin()` returns a
 * role in `allowed`, and this browser session passed the admin 2FA step.
 * Role lists mirror NAV_PERMISSIONS in components/admin/admin-nav.tsx, so an
 * action is open to exactly the staff who can see its page.
 */

export type AdminRole = 'super_admin' | 'admin' | 'support' | 'finance_admin'

export const ANY_ADMIN: readonly AdminRole[] = ['super_admin', 'admin', 'support', 'finance_admin']
export const ADMINS: readonly AdminRole[] = ['super_admin', 'admin']
export const SUPPORT_STAFF: readonly AdminRole[] = ['super_admin', 'admin', 'support']
export const FINANCE_STAFF: readonly AdminRole[] = ['super_admin', 'admin', 'finance_admin']

export type AdminGate = { userId: string; role: AdminRole } | { error: string }

export async function requireAdminRole(allowed: readonly AdminRole[] = ANY_ADMIN): Promise<AdminGate> {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return { error: 'Not signed in' }

    const { data: role } = await supabase.rpc('is_user_admin')
    if (!role || !allowed.includes(role as AdminRole)) return { error: 'You do not have access to this' }

    if (!(await hasVerifiedMfa(user.id))) return { error: 'Verify your admin code first' }

    return { userId: user.id, role: role as AdminRole }
}
