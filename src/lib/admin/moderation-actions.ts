'use server'

import { createAdminClient } from '@/lib/supabase/admin'
import { requireAdminRole, SUPPORT_STAFF } from '@/lib/admin/require-admin'
import { revalidatePath } from 'next/cache'

/**
 * These actions had NO check at all before 2026-12-27: anyone holding an
 * action id could delete any post, hangout, comment or message by id, and
 * close any report, with the service-role client. Same roles as /admin/reports.
 */
const requireModerator = () => requireAdminRole(SUPPORT_STAFF)

export async function deleteReportedContent(
    targetType: string,
    targetId: string
): Promise<{ success: boolean; error?: string }> {
    const gate = await requireModerator()
    if ('error' in gate) return { success: false, error: gate.error }

    const adminClient = createAdminClient()

    let tableName: string

    switch (targetType) {
        case 'post':
            tableName = 'posts'
            break
        case 'table':
            tableName = 'tables'
            break
        case 'comment':
            tableName = 'comments'
            break
        case 'message':
            tableName = 'messages'
            break
        default:
            return { success: false, error: `Cannot delete content of type: ${targetType}` }
    }

    const { error } = await adminClient
        .from(tableName)
        .delete()
        .eq('id', targetId)

    if (error) {
        console.error('Delete content error:', error)
        return { success: false, error: error.message }
    }

    revalidatePath('/admin/reports')
    return { success: true }
}

export async function resolveReport(
    reportId: string
): Promise<{ success: boolean; error?: string }> {
    const gate = await requireModerator()
    if ('error' in gate) return { success: false, error: gate.error }

    const adminClient = createAdminClient()

    const { error } = await adminClient
        .from('reports')
        .update({ status: 'resolved', updated_at: new Date().toISOString() })
        .eq('id', reportId)

    if (error) {
        console.error('Resolve report error:', error)
        return { success: false, error: error.message }
    }

    revalidatePath('/admin/reports')
    return { success: true }
}

/**
 * Take down a reported Spots review (team_comms #420).
 *
 * A "review" is not its own row: it is the rating, note and photo on one
 * person's spot_saves row (their save of a place). So removing it clears
 * those three fields and KEEPS the save, which is the person's own list.
 * spot_saves_refresh_spot_trg recomputes the spot's counts and cover photo;
 * the friend-notification trigger only watches `status`, so it stays quiet.
 *
 * The photo FILE stays in storage. Only the pointer to it is removed, which
 * is what takes it off every screen.
 */
export async function removeSpotReview(
    saveId: string,
    reportId: string
): Promise<{ success: boolean; error?: string }> {
    const gate = await requireModerator()
    if ('error' in gate) return { success: false, error: gate.error }

    const adminClient = createAdminClient()

    const { data: before } = await adminClient
        .from('spot_saves')
        .select('id, user_id, spot_id, rating, note, photo_url')
        .eq('id', saveId)
        .maybeSingle()
    if (!before) return { success: false, error: 'This review no longer exists' }

    // .select() so a filtered-out update cannot report success writing nothing.
    const { data: updated, error } = await adminClient
        .from('spot_saves')
        .update({ rating: null, note: null, photo_url: null })
        .eq('id', saveId)
        .select('id')
    if (error) {
        console.error('Remove spot review error:', error)
        return { success: false, error: error.message }
    }
    if (!updated?.length) return { success: false, error: 'Nothing was removed' }

    // Audit trail, with what was removed: once nulled it is gone from the row.
    await adminClient.from('admin_actions').insert({
        admin_id: gate.userId,
        action_type: 'remove_spot_review',
        target_user_id: before.user_id,
        reason: 'Reported spot review removed',
        metadata: {
            report_id: reportId,
            spot_save_id: saveId,
            spot_id: before.spot_id,
            removed: { rating: before.rating, note: before.note, photo_url: before.photo_url },
        },
    })

    await adminClient
        .from('reports')
        .update({ status: 'resolved', updated_at: new Date().toISOString() })
        .eq('id', reportId)

    revalidatePath('/admin/reports')
    return { success: true }
}
