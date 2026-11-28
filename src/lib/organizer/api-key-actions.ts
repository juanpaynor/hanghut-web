'use server'

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getUserRole } from '@/lib/auth/cached'
import { createHash, randomBytes } from 'crypto'

/**
 * May this caller manage API keys, and for WHICH partner?
 *
 * ── THE BUG THIS CLOSES (found 2026-11-28) ──────────────────────────────────
 *
 * Every function in this file took `partnerId` as an argument, trusted it, and
 * ran against the ADMIN client. Each one is an export of a 'use server' module,
 * which makes it an endpoint any browser can POST to — so
 *
 *     createApiKey('<any partner id>', 'mine')
 *
 * returned a LIVE API KEY for that partner. Not their data: a working
 * credential, which our own docs describe as carrying "full access to its
 * partner's data, including refunds and promo codes".
 *
 * And the id was never secret. `partners` carries a policy literally called
 * "Public can view partners" with USING (true), so every id is readable by
 * anyone. Read an id, call one action, hold a key that can refund another
 * organizer's sales. getApiKeys / revokeApiKey / deleteApiKey were the same
 * shape — a stranger could have silently revoked a partner's keys and broken
 * their integration.
 *
 * The page at /organizer/developers already checks `role === 'owner'`, but a
 * page guard is irrelevant when the action underneath it is callable directly.
 *
 * ── WHY THE ADMIN CLIENT STAYS ──────────────────────────────────────────────
 *
 * It is tempting to "fix" this by switching to the caller's client and letting
 * RLS decide. That would BREAK THE FEATURE OUTRIGHT: verified on prod,
 * `api_keys` has RLS enabled and **zero policies**, so the user client can
 * neither read nor write a single row. The admin client is not the bug — the
 * missing authorization was. So the data path is untouched and nothing new can
 * be blocked by RLS; all that changes is that we now establish WHO is asking
 * before we use it.
 *
 * ── WHY getUserRole, AND WHY NOTHING LEGITIMATE BREAKS ──────────────────────
 *
 * It is the exact gate the page already applies, so every caller who could use
 * this screen a minute ago still can. It returns 'owner' for a partner owner
 * AND for a platform-support (ghost) seat, which keeps staff able to help a
 * client configure their keys — the [[ghost-seat-edge-function-gap]] mistake,
 * not repeated here.
 *
 * NOT EXPORTED: an export of a 'use server' module is a public endpoint, and an
 * authorization helper is the last thing that should become one.
 */
async function authorize(
    partnerId: string,
): Promise<{ partnerId: string } | { error: string }> {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return { error: 'Not authenticated' }

    const role = await getUserRole(user.id)
    if (!role || role.role !== 'owner') {
        return { error: 'Only the account owner can manage API keys.' }
    }

    // The caller's argument is CHECKED, never trusted. Refusing a mismatch
    // rather than silently substituting the real one keeps a genuine bug
    // visible instead of making it act on the wrong partner quietly.
    if (partnerId && partnerId !== role.partnerId) {
        return { error: 'Only the account owner can manage API keys.' }
    }

    return { partnerId: role.partnerId }
}

/**
 * List API keys for the current partner (only shows prefix, never the full key)
 */
export async function getApiKeys(partnerId: string) {
    const auth = await authorize(partnerId)
    if ('error' in auth) return { keys: [], error: auth.error }

    const supabase = createAdminClient()

    const { data, error } = await supabase
        .from('api_keys')
        .select('id, key_prefix, name, is_active, created_at, last_used_at')
        .eq('partner_id', auth.partnerId)
        .order('created_at', { ascending: false })

    if (error) {
        return { keys: [], error: error.message }
    }

    return { keys: data || [], error: null }
}

/**
 * Generate a new API key. Returns the raw key ONCE.
 */
export async function createApiKey(partnerId: string, name: string = 'Default') {
    const auth = await authorize(partnerId)
    if ('error' in auth) return { key: null, rawKey: null, error: auth.error }

    const supabase = createAdminClient()

    // Limit to 5 active keys per partner
    const { count } = await supabase
        .from('api_keys')
        .select('*', { count: 'exact', head: true })
        .eq('partner_id', auth.partnerId)
        .eq('is_active', true)

    if ((count || 0) >= 5) {
        return { key: null, rawKey: null, error: 'Maximum of 5 active API keys allowed' }
    }

    const randomPart = randomBytes(16).toString('hex')
    const rawKey = `hh_live_${randomPart}`
    const prefix = rawKey.substring(0, 12)
    const keyHash = createHash('sha256').update(rawKey).digest('hex')

    const { data, error } = await supabase
        .from('api_keys')
        .insert({
            partner_id: auth.partnerId,
            key_prefix: prefix,
            key_hash: keyHash,
            name: name.trim() || 'Default',
        })
        .select('id, key_prefix, name, created_at')
        .single()

    if (error) {
        return { key: null, rawKey: null, error: error.message }
    }

    return { key: data, rawKey, error: null }
}

/**
 * Revoke (deactivate) an API key
 */
export async function revokeApiKey(partnerId: string, keyId: string) {
    const auth = await authorize(partnerId)
    if ('error' in auth) return { success: false, error: auth.error }

    const supabase = createAdminClient()

    // Still scoped by partner_id as well as id: authorization says WHICH partner
    // this caller is, and the filter makes another partner's key id a no-op
    // rather than a cross-tenant delete.
    const { data, error } = await supabase
        .from('api_keys')
        .update({ is_active: false })
        .eq('id', keyId)
        .eq('partner_id', auth.partnerId)
        .select('id')

    if (error) {
        return { success: false, error: error.message }
    }
    // .select() on purpose: an update matching no row returns error === null, so
    // without this the action reports success having written nothing
    // ([[silent-success-no-select]]).
    if (!data || data.length === 0) {
        return { success: false, error: 'That key no longer exists.' }
    }

    return { success: true, error: null }
}

/**
 * Delete an API key permanently
 */
export async function deleteApiKey(partnerId: string, keyId: string) {
    const auth = await authorize(partnerId)
    if ('error' in auth) return { success: false, error: auth.error }

    const supabase = createAdminClient()

    const { data, error } = await supabase
        .from('api_keys')
        .delete()
        .eq('id', keyId)
        .eq('partner_id', auth.partnerId)
        .select('id')

    if (error) {
        return { success: false, error: error.message }
    }
    if (!data || data.length === 0) {
        return { success: false, error: 'That key no longer exists.' }
    }

    return { success: true, error: null }
}
