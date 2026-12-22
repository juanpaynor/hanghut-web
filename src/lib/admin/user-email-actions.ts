'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { emailFormatError, normalizeEmail } from '@/lib/email/validate'

/**
 * Admin: change a user's LOGIN email.
 *
 * Changing someone's email is an account-takeover lever (new email → "forgot
 * password" → owns the account), so:
 *   - only super_admin / admin may do it (not support / finance_admin)
 *   - only a super_admin may change ANOTHER ADMIN's email
 *   - a reason is required and every change lands in admin_actions (the
 *     /admin/audit page) with the old and new address
 *
 * The write goes to auth.users (the real login). The `on_auth_user_email_updated`
 * trigger then copies it onto public.users — but that trigger SWALLOWS a
 * unique_violation and leaves the profile on the old address, so we check for a
 * clash up front and re-read the profile afterwards instead of trusting it.
 *
 * Past guest orders/tickets are keyed by the email typed at checkout, not by
 * this account, so they are NOT moved by this.
 */
export async function adminChangeUserEmail(
    userId: string,
    newEmailRaw: string,
    reason: string,
): Promise<{ success: true; email: string } | { success: false; error: string }> {
    const supabase = await createClient()
    const { data: { user: me } } = await supabase.auth.getUser()
    if (!me) return { success: false, error: 'Not signed in' }

    const { data: myRole } = await supabase.rpc('is_user_admin')
    if (myRole !== 'super_admin' && myRole !== 'admin') {
        return { success: false, error: 'Only admins can change a user email' }
    }

    if (!reason.trim()) return { success: false, error: 'Please give a reason' }

    const newEmail = normalizeEmail(newEmailRaw).toLowerCase() // auth stores lowercase
    const formatError = emailFormatError(newEmail)
    if (formatError) return { success: false, error: formatError }

    const admin = createAdminClient()

    const { data: target, error: targetError } = await admin
        .from('users')
        .select('id, email, is_admin')
        .eq('id', userId)
        .maybeSingle()
    if (targetError) return { success: false, error: targetError.message }
    if (!target) return { success: false, error: 'User not found' }

    if (target.is_admin && myRole !== 'super_admin' && target.id !== me.id) {
        return { success: false, error: "Only a super admin can change another admin's email" }
    }

    const oldEmail = target.email as string | null
    if (oldEmail && oldEmail.toLowerCase() === newEmail) {
        return { success: false, error: 'That is already their email' }
    }

    // Clash check (case-insensitive) before touching the login.
    const { data: clash } = await admin
        .from('users')
        .select('id')
        .ilike('email', newEmail.replace(/[\\%_]/g, (c) => `\\${c}`))
        .neq('id', userId)
        .limit(1)
    if (clash && clash.length > 0) {
        return { success: false, error: 'Another account already uses that email' }
    }

    // email_confirm: true = switch now, no "confirm your new email" round trip.
    const { error: authError } = await admin.auth.admin.updateUserById(userId, {
        email: newEmail,
        email_confirm: true,
    })
    if (authError) {
        const msg = /already|exists|registered/i.test(authError.message)
            ? 'Another account already uses that email'
            : authError.message
        return { success: false, error: msg }
    }

    // Make sure the profile row followed (the trigger can silently skip).
    const { data: after } = await admin
        .from('users')
        .select('email')
        .eq('id', userId)
        .maybeSingle()
    if (after?.email !== newEmail) {
        const { error: syncError } = await admin
            .from('users')
            .update({ email: newEmail })
            .eq('id', userId)
            .select('id')
        if (syncError) {
            return {
                success: false,
                error: `Login email changed, but the profile copy did not update: ${syncError.message}`,
            }
        }
    }

    const { error: logError } = await admin.from('admin_actions').insert({
        admin_id: me.id,
        action_type: 'change_email',
        target_user_id: userId,
        reason: reason.trim(),
        metadata: { old_email: oldEmail, new_email: newEmail, admin_role: myRole },
    })
    if (logError) console.error('[adminChangeUserEmail] audit insert failed', logError)

    revalidatePath(`/admin/users/${userId}`)
    revalidatePath('/admin/users')
    return { success: true, email: newEmail }
}
