'use server'

import { createClient } from '@/lib/supabase/server'

/**
 * Paper-ticket distribution: thin server layer over the dist_* RPCs.
 *
 * Every rule (who may do what, how many units are free, whether a ticket is
 * asleep) lives in the database. These actions add nothing but friendly text.
 * They must use the USER session client, never the admin client: the RPCs
 * read auth.uid() to decide the caller's role.
 *
 * Never log a code. The QR credential is the ticket; a log line holding it is
 * a copy of the ticket.
 */

export type PaperMethod = 'CASH' | 'TERMINAL' | 'BANK'

export type DistResult<T> = ({ ok: true; replayed?: boolean } & T) | { ok: false; code: string; message: string }

const FRIENDLY: Record<string, string> = {
    NOT_SIGNED_IN: 'You are signed out. Sign in again.',
    FORBIDDEN: 'Your role is not allowed to do this.',
    DISTRIBUTION_DISABLED: 'Paper tickets are not turned on for this event.',
    DISTRIBUTION_PAUSED: 'Paper ticket selling is paused for this event.',
    BAD_QUANTITY: 'Pick between 1 and 500 tickets.',
    NOT_ENOUGH: 'Not enough tickets left in this tier.',
    NOT_ENOUGH_POOL: 'Not enough free ticket slots on this event.',
    NOT_SUPPORTED: 'Paper tickets work for single-night general admission events only.',
    TIER_NOT_FOUND: 'That ticket tier was not found on this event.',
    BAD_SELECTION: 'Pick between 1 and 500 tickets to void.',
    NOT_FOUND: 'Not found, or you cannot see it.',
    INVALID_CODE: 'This is not a HangHut paper ticket.',
    WRONG_EVENT: 'This ticket is for a different event.',
    VOIDED: 'This paper ticket was voided. Do not sell it.',
    ALREADY_USED: 'This ticket was already used at the door.',
    ALREADY_ACTIVATED: 'This ticket was already sold.',
    PRICE_CHANGED: 'The price changed. Scan the ticket again.',
    BAD_METHOD: 'Pick cash, card or transfer.',
    REASON_REQUIRED: 'Write a short reason (3 letters or more).',
    SELECTION_CHANGED: 'Some of those tickets changed. Nothing was voided. Reload and try again.',
    STATE_DRIFT: 'Something is out of sync on this ticket. Nothing was saved. Tell HangHut support.',
    REQUEST_ID_REUSED: 'This was a different request. Try again.',
    IN_PROGRESS: 'Still saving the first try. Wait a moment, then retry.',
}

/** Database messages are already written for people, so they win (they carry
 *  specifics like "Only 2 left"). FRIENDLY fills in when there is none. */
function fail(code: string, message?: string): { ok: false; code: string; message: string } {
    return { ok: false, code, message: message || FRIENDLY[code] || 'Something went wrong.' }
}

/** Postgres exceptions come back as "CODE: text". Pull the code out. */
function fromError(err: { message?: string } | null): { ok: false; code: string; message: string } {
    const raw = err?.message ?? ''
    const m = raw.match(/^([A-Z_]{4,}):/)
    if (m) return fail(m[1], FRIENDLY[m[1]])
    if (/sold_plus_allocated/.test(raw)) return fail('NOT_ENOUGH', FRIENDLY.NOT_ENOUGH)
    return fail('UNKNOWN', 'Could not save. Check the connection and try again.')
}

async function call<T>(fn: string, args: Record<string, unknown>): Promise<DistResult<T>> {
    const supabase = await createClient()
    const { data, error } = await supabase.rpc(fn, args)
    if (error) return fromError(error)
    const res = data as any
    if (!res || res.ok !== true) return fail(res?.code ?? 'UNKNOWN', res?.message)
    return res as DistResult<T>
}

// ── Types (mirror the JSON the SQL returns) ─────────────────────────────────

export interface DistTier {
    tier_id: string
    name: string
    price_minor: number
    total: number
    sold: number
    allocated: number
    in_flight: number
    available_online: number
    paper_sold: number
}

export interface DistBatch {
    batch_id: string
    batch_no: number
    tier_id: string
    tier_name: string
    quantity: number
    created_at: string
    created_by_name: string | null
    inactive: number
    active_unused: number
    checked_in: number
    voided: number
    exports: number
}

export interface DistSummary {
    status: 'enabled' | 'paused'
    role: 'owner' | 'manager' | 'cashier'
    pool_available: number
    tiers: DistTier[]
    paper: { inactive: number; active_unused: number; checked_in: number; sold: number; voided: number; total: number }
    batches: DistBatch[]
}

export type PaperStatus = 'inactive' | 'active' | 'checked_in' | 'voided'

export interface DistBatchTicket {
    physical_ticket_id: string
    serial: string
    status: PaperStatus
    seller_name: string | null
    payment_method: string | null
    activated_at: string | null
    checked_in_at: string | null
    voided_at: string | null
    void_reason: string | null
}

export interface DistBatchDetail {
    batch_id: string
    batch_no: number
    tier_name: string
    quantity: number
    created_at: string
    event_id: string
    tickets: DistBatchTicket[]
}

export interface DistHistoryEntry {
    at: string
    action: string
    actor_name: string | null
    prev_state: string | null
    new_state: string | null
    reason: string | null
    detail: any
    count: number
}

export interface DistPreview {
    physical_ticket_id: string
    serial: string
    event_title: string
    tier_name: string
    face_value_minor: number
    currency: string
    status: 'inactive' | 'active' | 'used' | 'voided'
    activated_at: string | null
    checked_in_at: string | null
    selling_open: boolean
}

// ── Reads ──────────────────────────────────────────────────────────────────

export async function getDistSummary(eventId: string) {
    return call<DistSummary>('dist_summary', { p_event_id: eventId })
}

export async function getDistBatchDetail(batchId: string, status?: PaperStatus | null) {
    return call<DistBatchDetail>('dist_batch_detail', { p_batch_id: batchId, p_status: status ?? null })
}

export async function getDistHistory(eventId: string) {
    return call<{ entries: DistHistoryEntry[] }>('dist_history', { p_event_id: eventId })
}

/** Looks at a scanned code. Records nothing. */
export async function previewPaperTicket(eventId: string, code: string) {
    const clean = (code ?? '').trim()
    if (!clean.startsWith('HHP1-')) return fail('INVALID_CODE', FRIENDLY.INVALID_CODE)
    return call<DistPreview>('dist_preview_sale', { p_event_id: eventId, p_code: clean })
}

// ── Writes (every one takes a requestId so a retry never doubles up) ─────────

export async function createPaperBatch(eventId: string, tierId: string, quantity: number, requestId: string) {
    return call<{
        batch_id: string; batch_no: number; quantity: number
        first_serial: string; last_serial: string; available_online_after: number
    }>('dist_create_batch', {
        p_event_id: eventId, p_tier_id: tierId, p_quantity: Math.trunc(quantity), p_request_id: requestId,
    })
}

export async function activatePaperTicket(
    eventId: string, code: string, expectedPriceMinor: number, method: PaperMethod, requestId: string,
) {
    return call<{ serial: string; tier_name: string; face_value_minor: number; currency: string; activated_at: string }>(
        'dist_activate',
        {
            p_event_id: eventId, p_code: (code ?? '').trim(), p_expected_price_minor: expectedPriceMinor,
            p_payment_method: method, p_request_id: requestId,
        },
    )
}

export async function voidPaperTickets(eventId: string, ids: string[], reason: string, requestId: string) {
    return call<{ released: number; serials: string[] }>('dist_void', {
        p_event_id: eventId, p_physical_ticket_ids: ids, p_reason: reason, p_request_id: requestId,
    })
}
