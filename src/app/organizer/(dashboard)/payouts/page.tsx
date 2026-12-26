import { getAuthUser, getPartnerId, getUserRole } from '@/lib/auth/cached'
import { createClient } from '@/lib/supabase/server'
import { redirect } from 'next/navigation'
import { Card } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { DollarSign, TrendingUp, Clock, Settings, Wallet, FileText, DoorOpen, ReceiptText } from 'lucide-react'
import { StatementsPanel } from '@/components/organizer/payouts/statements-panel'
import { format } from 'date-fns'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { BankSettingsForm } from '@/components/organizer/payouts/bank-settings-form'
import { FeeSettingsCard } from '@/components/organizer/payouts/fee-settings-card'
import { resolvePlatformPct, resolveFixedFee } from '@/lib/payment/platform-fees'
import { RequestPayoutCard } from '@/components/organizer/payouts/request-payout-card'
import { PayoutHistoryItem } from '@/components/organizer/payouts/payout-history-item'
import { TransactionsHistory } from '@/components/organizer/payouts/transactions-history'
import { PayoutsDateFilter } from '@/components/organizer/payouts/payouts-date-filter'
import { WalletCard } from '@/components/organizer/payouts/wallet-card'
import { SettlementSync } from '@/components/organizer/payouts/settlement-sync'
import { getSettlementInfo } from '@/lib/utils/settlement'
import { getWalletInfo } from '@/lib/organizer/wallet-actions'
import Link from 'next/link'
import { SearchInput } from '@/components/ui/search-input'
import { PaginationControls } from '@/components/ui/pagination-controls'

export const dynamic = 'force-dynamic'

async function getPayoutStats(partnerId: string) {
    const supabase = await createClient()

    // Get all completed earnings (Lifetime for Balance) — event tickets AND
    // experience bookings (separate ledger, partner's host_payout).
    const [{ data: transactions }, { data: expTransactions }, { data: merchTransactions }, { data: refundedIntents }] = await Promise.all([
        // Settlement fields come along so earnings can be split into money that has
        // actually landed vs money Xendit is still holding. Counting an unsettled
        // card sale as "available to withdraw" is a lie: cards settle T+5.
        // 'refunded' rows are included deliberately: they carry a NEGATIVE
        // organizer_payout, so they net earnings down here and — because they share the
        // sale's purchase_intent_id — they also net down `unsettledEarnings` under the
        // same settlement verdict. That second part is what stops a partly-refunded,
        // not-yet-settled sale from subtracting its full value twice and showing a
        // negative balance.
        supabase
            .from('transactions')
            .select('organizer_payout, created_at, purchase_intent_id, purchase_intent:purchase_intents(payment_method, settlement_status, estimated_settlement_time, settled_at)')
            .eq('partner_id', partnerId)
            .in('status', ['completed', 'refunded']),
        supabase
            .from('experience_transactions')
            .select('host_payout')
            .eq('partner_id', partnerId)
            // App-team contract: count completed AND refunded — refund rows carry a
            // negative host_payout so they net the earnings down.
            .in('status', ['completed', 'refunded']),
        // Merch — separate ledger keyed by organizer_id; same completed/refunded rule.
        supabase
            .from('merch_transactions')
            .select('organizer_payout')
            .eq('organizer_id', partnerId)
            .in('status', ['completed', 'refunded']),
        // EVENT refunds — LEGACY FALLBACK ONLY. request-refund now writes a proper
        // negative reversal row, which the query above already counts. This exists for
        // refunds taken before that shipped, which set `refunded_amount` and nothing else.
        // It is applied per-intent below, and only where no reversal row exists, because
        // counting both would subtract the same refund twice.
        supabase
            .from('purchase_intents')
            .select('id, refunded_amount, event:events!inner(organizer_id)')
            .eq('event.organizer_id', partnerId)
            .gt('refunded_amount', 0),
    ])

    // Intents whose refund is already represented by a reversal row in the ledger.
    const reversedIntentIds = new Set(
        (transactions || [])
            .filter((t: any) => Number(t.organizer_payout) < 0 && t.purchase_intent_id)
            .map((t: any) => t.purchase_intent_id)
    )

    // Note this subtracts the GROSS refund, whereas a reversal row subtracts the
    // organizer's proportional share. The fallback therefore reads slightly pessimistic
    // — the correct direction to be wrong in, and it disappears per intent as soon as a
    // reversal row exists for it.
    const eventRefunds = (refundedIntents || []).reduce(
        (sum: number, r: any) => (reversedIntentIds.has(r.id) ? sum : sum + Number(r.refunded_amount || 0)),
        0
    )

    const ticketEarnings = transactions?.reduce((sum, t) => sum + Number(t.organizer_payout), 0) || 0

    // Ticket money Xendit hasn't released yet. Real settlement data wins; absent
    // that, getSettlementInfo falls back to a holiday-aware T+N estimate with a
    // safety buffer, so this leans conservative rather than promising money early.
    const unsettledEarnings = (transactions || []).reduce((sum, t: any) => {
        const intent = Array.isArray(t.purchase_intent) ? t.purchase_intent[0] : t.purchase_intent
        const info = getSettlementInfo(t.created_at, intent?.payment_method, {
            status: intent?.settlement_status,
            etaTime: intent?.estimated_settlement_time,
            settledAt: intent?.settled_at,
        })
        return info.status === 'settled' ? sum : sum + Number(t.organizer_payout)
    }, 0)

    const totalEarnings =
        ticketEarnings +
        (expTransactions?.reduce((sum, t) => sum + Number(t.host_payout), 0) || 0) +
        (merchTransactions?.reduce((sum, t) => sum + Number(t.organizer_payout), 0) || 0) -
        eventRefunds

    // Door takings. Deliberately NOT part of any balance above: the organizer
    // collected this cash themselves, HangHut never held it and charges no fee on
    // it (create_box_office_order writes platform_fee = 0 and no transactions row).
    // It's surfaced only so the payouts page can say where it went — otherwise an
    // organizer reconciling their year finds door money in the event stats and
    // nowhere here, and reasonably reads that as missing revenue.
    const { data: doorIntents } = await supabase
        .from('purchase_intents')
        .select('total_amount, event:events!inner(organizer_id)')
        .eq('source', 'box_office')
        .eq('status', 'completed')
        .eq('event.organizer_id', partnerId)

    const doorCollected = (doorIntents || []).reduce((sum, r: any) => sum + Number(r.total_amount), 0)

    // Get all payouts (Lifetime for Balance)
    const { data: payouts } = await supabase
        .from('payouts')
        .select('amount, status')
        .eq('partner_id', partnerId)

    const completedPayouts = payouts?.filter(p => p.status === 'completed')
        .reduce((sum, p) => sum + Number(p.amount), 0) || 0

    const pendingPayouts = payouts?.filter(p => ['pending_request', 'processing', 'approved'].includes(p.status))
        .reduce((sum, p) => sum + Number(p.amount), 0) || 0

    return {
        totalEarnings,
        completedPayouts,
        pendingPayouts,
        unsettledEarnings,
        doorCollected,
        // Withdrawable = lifetime earnings, minus what's already been paid out or
        // requested, minus what Xendit is still holding.
        availableBalance: totalEarnings - completedPayouts - pendingPayouts - unsettledEarnings,
    }
}

async function getPayoutHistory(partnerId: string, from?: string, to?: string, page: number = 1, pageSize: number = 5) {
    const supabase = await createClient()

    let query = supabase
        .from('payouts')
        .select('id, amount, status, bank_name, requested_at, admin_notes, rejection_reason', { count: 'exact' })
        .eq('partner_id', partnerId)
        .order('created_at', { ascending: false })
        .range((page - 1) * pageSize, page * pageSize - 1)

    if (from) query = query.gte('created_at', from)
    if (to) query = query.lte('created_at', `${to}T23:59:59`)

    const { data: payouts, count } = await query

    return { payouts: payouts || [], count: count || 0 }
}

async function getBankAccounts(partnerId: string) {
    const supabase = await createClient()
    const { data } = await supabase.from('bank_accounts').select('*').eq('partner_id', partnerId).order('is_primary', { ascending: false }).order('created_at', { ascending: false })
    return data || []
}

async function getFeeConfig(partnerId: string) {
    const supabase = await createClient()
    const { data } = await supabase
        .from('partners')
        .select('pass_fixed_to_customer, pass_percentage_to_customer, custom_percentage, fixed_fee_per_ticket')
        .eq('id', partnerId)
        .single()
    return {
        passFixed: data?.pass_fixed_to_customer === true,
        passPercentage: data?.pass_percentage_to_customer === true,
        platformPct: resolvePlatformPct(data?.custom_percentage != null ? Number(data.custom_percentage) : null),
        fixedFee: resolveFixedFee(data?.fixed_fee_per_ticket != null ? Number(data.fixed_fee_per_ticket) : null),
    }
}

async function getTransactions(partnerId: string, from?: string, to?: string, search?: string, page: number = 1, pageSize: number = 10) {
    const supabase = await createClient()

    let queryBuilder = supabase
        .from('transactions')
        .select(`
            id,
            gross_amount,
            organizer_payout,
            platform_fee,
            payment_processing_fee,
            fixed_fee,
            vat,
            status,
            created_at,
            payout_id,
            event:events!inner (
                title
            ),
            purchase_intent:purchase_intents (
                payment_method,
                settlement_status,
                estimated_settlement_time,
                settled_at,
                refunded_amount,
                refunded_at
            )
        `, { count: 'exact' })
        .eq('partner_id', partnerId)
        .order('created_at', { ascending: false })
        .range((page - 1) * pageSize, page * pageSize - 1)

    if (from) queryBuilder = queryBuilder.gte('created_at', from)
    if (to) queryBuilder = queryBuilder.lte('created_at', `${to}T23:59:59`)

    if (search) {
        const isUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(search)
        if (isUUID) {
            queryBuilder = queryBuilder.eq('id', search)
        } else {
            queryBuilder = queryBuilder.ilike('event.title', `%${search}%`)
        }
    }

    const { data: transactions, count } = await queryBuilder

    return { transactions: transactions || [], count: count || 0 }
}

// Summary totals for the Transactions tab, aggregated in Postgres over the WHOLE
// filtered set. getTransactions above returns one page (10 rows); summing that page
// in the browser while showing the full count beside it made the card read
// "₱54,000 · Count 23" against a real gross of ₱149,000.
async function getTransactionTotals(partnerId: string, from?: string, to?: string, search?: string) {
    const supabase = await createClient()
    const { data, error } = await supabase.rpc('get_partner_transaction_totals', {
        p_partner_id: partnerId,
        p_from: from || null,
        p_to: to ? `${to}T23:59:59` : null,
        p_search: search || null,
    })
    const row = Array.isArray(data) ? data[0] : data
    if (error || !row) return { count: 0, gross: 0, payout: 0, refunds: 0 }
    return {
        count: Number(row.txn_count || 0),
        gross: Number(row.gross || 0),
        payout: Number(row.payout || 0),
        refunds: Number(row.refunds || 0),
    }
}

// Helper to get wallet top-ups from the dedicated wallet_topups table
async function getWalletTopUps(partnerId: string) {
    const supabase = await createClient()

    const { data: topups } = await supabase
        .from('wallet_topups')
        .select('id, amount, status, payment_method, reference_id, created_at, completed_at')
        .eq('partner_id', partnerId)
        .eq('status', 'completed')
        .order('created_at', { ascending: false })
        .limit(50)

    // Normalize top-ups into the transaction shape for the unified list
    return (topups || []).map(t => ({
        id: t.id,
        gross_amount: t.amount,
        organizer_payout: t.amount,
        platform_fee: 0,
        payment_processing_fee: 0,
        fixed_fee: null,
        vat: 0,
        status: 'completed',
        created_at: t.created_at,
        payout_id: null,
        event: { title: 'Wallet Top-Up' },
        purchase_intent: { payment_method: t.payment_method },
        _type: 'topup' as const,
    }))
}

// Experience bookings live in a separate ledger (experience_transactions) keyed
// by the host's partner_id + host_payout. Normalize them into the same shape so
// they appear in the unified transactions list alongside ticket sales.
async function getExperienceTransactions(partnerId: string, from?: string, to?: string, search?: string) {
    const supabase = await createClient()

    let query = supabase
        .from('experience_transactions')
        .select('id, gross_amount, discount_amount, platform_fee, host_payout, status, created_at, payout_id, experience:tables!table_id(title)')
        .eq('partner_id', partnerId)
        .order('created_at', { ascending: false })
        .limit(50)

    if (from) query = query.gte('created_at', from)
    if (to) query = query.lte('created_at', `${to}T23:59:59`)

    const { data } = await query

    let rows = (data || []).map((t: any) => ({
        id: t.id,
        gross_amount: t.gross_amount,
        // Pre-discount gross with the discount beside it, same as a ticket row.
        // Without it a discounted booking looks like the host was underpaid.
        discount_amount: t.discount_amount ?? 0,
        organizer_payout: t.host_payout,
        platform_fee: t.platform_fee,
        payment_processing_fee: 0,
        fixed_fee: null,
        vat: 0,
        status: t.status,
        created_at: t.created_at,
        payout_id: t.payout_id,
        event: { title: t.experience?.title || 'Experience' },
        purchase_intent: { payment_method: null },
        _type: 'experience' as const,
    }))

    if (search) {
        const s = search.toLowerCase()
        rows = rows.filter((r) => r.event.title.toLowerCase().includes(s))
    }

    return rows
}

// Merch sales live in merch_transactions (keyed by organizer_id + organizer_payout).
// Normalize into the unified transaction shape like experiences.
async function getMerchTransactions(partnerId: string, from?: string, to?: string, search?: string) {
    const supabase = await createClient()

    let query = supabase
        .from('merch_transactions')
        .select('id, gross_amount, platform_fee, organizer_payout, status, created_at, payout_id, event:events(title)')
        .eq('organizer_id', partnerId)
        .order('created_at', { ascending: false })
        .limit(50)

    if (from) query = query.gte('created_at', from)
    if (to) query = query.lte('created_at', `${to}T23:59:59`)

    const { data } = await query

    let rows = (data || []).map((t: any) => ({
        id: t.id,
        gross_amount: t.gross_amount,
        organizer_payout: t.organizer_payout,
        platform_fee: t.platform_fee,
        payment_processing_fee: 0,
        fixed_fee: null,
        vat: 0,
        status: t.status,
        created_at: t.created_at,
        payout_id: t.payout_id,
        event: { title: t.event?.title ? `Merch · ${t.event.title}` : 'Merch' },
        purchase_intent: { payment_method: null },
        _type: 'merch' as const,
    }))

    if (search) {
        const s = search.toLowerCase()
        rows = rows.filter((r) => r.event.title.toLowerCase().includes(s))
    }

    return rows
}

// Helper to get Period Earnings
async function getPeriodEarnings(partnerId: string, from?: string, to?: string) {
    if (!from || !to) return null
    const supabase = await createClient()
    const [{ data: transactions }, { data: expTransactions }, { data: merchTx }] = await Promise.all([
        supabase
            .from('transactions')
            .select('organizer_payout')
            .eq('partner_id', partnerId)
            .eq('status', 'completed')
            .gte('created_at', from)
            .lte('created_at', `${to}T23:59:59`),
        supabase
            .from('experience_transactions')
            .select('host_payout')
            .eq('partner_id', partnerId)
            // completed + refunded (refunds net down) — matches app-team contract
            .in('status', ['completed', 'refunded'])
            .gte('created_at', from)
            .lte('created_at', `${to}T23:59:59`),
        supabase
            .from('merch_transactions')
            .select('organizer_payout')
            .eq('organizer_id', partnerId)
            .in('status', ['completed', 'refunded'])
            .gte('created_at', from)
            .lte('created_at', `${to}T23:59:59`),
    ])

    return (
        (transactions?.reduce((sum, t) => sum + Number(t.organizer_payout), 0) || 0) +
        (expTransactions?.reduce((sum, t) => sum + Number(t.host_payout), 0) || 0) +
        (merchTx?.reduce((sum, t) => sum + Number(t.organizer_payout), 0) || 0)
    )
}

interface PageProps {
    searchParams: Promise<{ from?: string; to?: string; q?: string; tx_page?: string; payout_page?: string }>
}

export default async function OrganizerPayoutsPage({ searchParams }: PageProps) {
    const resolvedParams = await searchParams
    const from = resolvedParams.from
    const to = resolvedParams.to
    const search = resolvedParams.q
    const txPage = Number(resolvedParams.tx_page) || 1
    const payoutPage = Number(resolvedParams.payout_page) || 1

    // Cached — layout already resolved these
    const { user } = await getAuthUser()
    if (!user) return null

    // Only owner and finance roles can access payouts
    const userRole = await getUserRole(user.id)
    if (!userRole || !['owner', 'finance'].includes(userRole.role)) {
        redirect('/organizer')
    }

    const partnerId = await getPartnerId(user.id)
    if (!partnerId) return null

    // Parallel fetching
    const [stats, payoutsResult, bankAccounts, transactionsResult, ticketTotals, periodEarnings, walletInfo, topups, experienceTxns, merchTxns, feeConfig] = await Promise.all([
        getPayoutStats(partnerId),
        getPayoutHistory(partnerId, from, to, payoutPage, 5),
        getBankAccounts(partnerId),
        getTransactions(partnerId, from, to, search, txPage, 10),
        getTransactionTotals(partnerId, from, to, search),
        from && to ? getPeriodEarnings(partnerId, from, to) : Promise.resolve(null),
        getWalletInfo(partnerId),
        getWalletTopUps(partnerId),
        getExperienceTransactions(partnerId, from, to, search),
        getMerchTransactions(partnerId, from, to, search),
        getFeeConfig(partnerId),
    ])

    const { payouts, count: payoutCount } = payoutsResult
    const { transactions: ticketTransactions, count: transactionCount } = transactionsResult

    // Merge ticket sales + experience bookings + merch + wallet top-ups, sorted by date
    const transactions = [
        ...ticketTransactions.map((t: any) => ({ ...t, _type: 'ticket' })),
        ...experienceTxns,
        ...merchTxns,
        ...topups,
    ].sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())

    // Ticket sales come from the aggregate RPC (every page). Experience/merch/top-up
    // rows are already fetched in full above, so they are added on top rather than
    // re-queried. Refund-reversal rows (negative gross) stay excluded, matching the list.
    const sideRows = [...experienceTxns, ...merchTxns, ...topups]
        .filter((t: any) => Number(t.gross_amount) >= 0)
    const totals = {
        count: ticketTotals.count + sideRows.length,
        gross: ticketTotals.gross + sideRows.reduce((s: number, t: any) => s + Number(t.gross_amount || 0), 0),
        payout: ticketTotals.payout + sideRows.reduce((s: number, t: any) => s + Number(t.organizer_payout || 0), 0),
        refunds: ticketTotals.refunds + sideRows.reduce((s: number, t: any) => s + Number(t.purchase_intent?.refunded_amount || 0), 0),
    }

    return (
        <div className="space-y-8">
            {/* Best-effort: refresh real Xendit settlement status on load */}
            <SettlementSync partnerId={partnerId} />
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
                <div>
                    <h1 className="text-4xl font-bold mb-2">Payouts</h1>
                    <p className="text-muted-foreground">Manage your earnings, banks, and payout requests</p>
                </div>
                <div className="flex items-center gap-2">
                    <PayoutsDateFilter />
                </div>
            </div>

            <Tabs defaultValue="overview" className="w-full">
                <TabsList className="grid w-full grid-cols-4 max-w-[760px] mb-8">
                    <TabsTrigger value="overview" className="flex items-center gap-2">
                        <Wallet className="w-4 h-4" /> Overview
                    </TabsTrigger>
                    <TabsTrigger value="transactions" className="flex items-center gap-2">
                        <FileText className="w-4 h-4" /> Transactions
                    </TabsTrigger>
                    <TabsTrigger value="statements" className="flex items-center gap-2">
                        <ReceiptText className="w-4 h-4" /> Statements
                    </TabsTrigger>
                    <TabsTrigger value="settings" className="flex items-center gap-2" data-tour="payouts-bank-tab">
                        <Settings className="w-4 h-4" /> Bank Settings
                    </TabsTrigger>
                </TabsList>

                <TabsContent value="overview" className="space-y-6">
                    {/* Hero Wallet Section */}
                    <div data-tour="payouts-wallet">
                    <WalletCard
                        xenditAccountId={walletInfo.xenditAccountId}
                        receivable={walletInfo.receivable}
                        kycStatus={walletInfo.kycStatus}
                        xenditAvailableBalance={walletInfo.xenditAvailableBalance}
                        pendingSettlement={walletInfo.useMainWallet ? stats.unsettledEarnings : walletInfo.pendingSettlement}
                        useMainWallet={walletInfo.useMainWallet}
                        ledgerBalance={stats.availableBalance}
                        balanceUnavailable={walletInfo.balanceUnavailable}
                    />
                    </div>

                    {/* Secondary Stats Row */}
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                        <Card className="p-5 border-border/50 hover:border-border transition-colors">
                            <div className="flex items-center gap-3">
                                <div className="p-2.5 rounded-xl bg-blue-500/10">
                                    <TrendingUp className="h-5 w-5 text-blue-500" />
                                </div>
                                <div>
                                    <p className="text-xs text-muted-foreground font-medium uppercase tracking-wider">
                                        {periodEarnings !== null ? 'Period Earnings' : 'Lifetime Earnings'}
                                    </p>
                                    <p className="text-xl font-bold">
                                        ₱{(periodEarnings !== null ? periodEarnings : stats.totalEarnings).toLocaleString()}
                                    </p>
                                    {periodEarnings !== null && (
                                        <p className="text-[10px] text-muted-foreground">
                                            Lifetime: ₱{stats.totalEarnings.toLocaleString()}
                                        </p>
                                    )}
                                </div>
                            </div>
                        </Card>

                        <Card className="p-5 border-border/50 hover:border-border transition-colors">
                            <div className="flex items-center gap-3">
                                <div className="p-2.5 rounded-xl bg-amber-500/10">
                                    <Clock className="h-5 w-5 text-amber-500" />
                                </div>
                                <div>
                                    <p className="text-xs text-muted-foreground font-medium uppercase tracking-wider">Pending Requests</p>
                                    <p className="text-xl font-bold">
                                        ₱{stats.pendingPayouts.toLocaleString()}
                                    </p>
                                </div>
                            </div>
                        </Card>

                        <Card className="p-5 border-border/50 hover:border-border transition-colors">
                            <div className="flex items-center gap-3">
                                <div className="p-2.5 rounded-xl bg-green-500/10">
                                    <DollarSign className="h-5 w-5 text-green-500" />
                                </div>
                                <div>
                                    <p className="text-xs text-muted-foreground font-medium uppercase tracking-wider">Total Withdrawn</p>
                                    <p className="text-xl font-bold">
                                        ₱{stats.completedPayouts.toLocaleString()}
                                    </p>
                                </div>
                            </div>
                        </Card>
                    </div>

                    {/*
                      * Door takings, stated only when they exist. This money is NOT in any
                      * figure above and must never be: the organizer took it themselves, so
                      * adding it to a withdrawable balance would promise them money we do
                      * not hold. Showing it here answers the question it otherwise raises —
                      * "the event says ₱12,750, the payout page doesn't" — before it reads
                      * as missing revenue.
                      */}
                    {stats.doorCollected > 0 && (
                        <Card className="p-5 border-border/50 bg-muted/30">
                            <div className="flex items-start gap-3">
                                <div className="p-2.5 rounded-xl bg-slate-500/10">
                                    <DoorOpen className="h-5 w-5 text-slate-500" />
                                </div>
                                <div>
                                    <p className="text-xs text-muted-foreground font-medium uppercase tracking-wider">
                                        Collected at the door
                                    </p>
                                    <p className="text-xl font-bold">₱{stats.doorCollected.toLocaleString()}</p>
                                    <p className="mt-1 text-xs text-muted-foreground max-w-prose">
                                        You took this at the box office, so it is already yours — it is not part of
                                        your balance and no platform fee is charged on it. Count it against your till
                                        in the box office.
                                    </p>
                                </div>
                            </div>
                        </Card>
                    )}

                    {/* Request Payout */}
                    <div data-tour="payouts-request">
                    <RequestPayoutCard
                        balance={walletInfo.useMainWallet ? stats.availableBalance : walletInfo.xenditAvailableBalance}
                        partnerId={partnerId}
                        hasBank={bankAccounts.some((b: any) => b.is_primary)}
                        useMainWallet={walletInfo.useMainWallet}
                    />
                    </div>

                    {/* Withdrawal History */}
                    <Card className="p-6">
                        <div className="flex items-center justify-between mb-6">
                            <div className="flex items-center gap-3">
                                <div className="p-2 rounded-lg bg-muted">
                                    <FileText className="h-4 w-4 text-muted-foreground" />
                                </div>
                                <h2 className="text-lg font-semibold">Withdrawal History</h2>
                            </div>
                            {from && to && (
                                <Badge variant="outline" className="text-muted-foreground font-normal text-xs">
                                    Filtered
                                </Badge>
                            )}
                        </div>
                        {payouts.length === 0 ? (
                            <div className="text-center py-10">
                                <div className="p-3 rounded-full bg-muted w-fit mx-auto mb-3">
                                    <DollarSign className="h-6 w-6 text-muted-foreground" />
                                </div>
                                <p className="text-sm text-muted-foreground">No withdrawal requests yet</p>
                            </div>
                        ) : (
                            <div className="space-y-2">
                                {payouts.map((payout: any) => (
                                    <PayoutHistoryItem key={payout.id} payout={payout} />
                                ))}
                            </div>
                        )}
                        <PaginationControls totalCount={payoutCount} pageSize={5} paramName="payout_page" />
                    </Card>
                </TabsContent>

                <TabsContent value="transactions" className="space-y-4">
                    <div className="flex justify-between items-center">
                        <div>
                            <h2 className="text-lg font-semibold">Transactions</h2>
                            <p className="text-sm text-muted-foreground">Each row represents a completed ticket sale with fees and settlement info</p>
                        </div>
                        <SearchInput placeholder="Search event or ID..." />
                    </div>
                    <TransactionsHistory transactions={transactions as any} totalCount={transactionCount} totals={totals} />
                    <div className="flex items-center justify-between">
                        <p className="text-sm text-muted-foreground">
                            Showing {Math.min((txPage - 1) * 10 + 1, transactionCount)}–{Math.min(txPage * 10, transactionCount)} of {transactionCount} transactions
                        </p>
                        <PaginationControls totalCount={transactionCount} pageSize={10} paramName="tx_page" />
                    </div>
                </TabsContent>

                {/* Its own period picker on purpose: a financial document must not
                    depend on whatever filter happens to be set on the table next door. */}
                <TabsContent value="statements" className="space-y-6">
                    <StatementsPanel />
                </TabsContent>

                <TabsContent value="settings" className="space-y-6" data-tour="payouts-bank-form">
                    <FeeSettingsCard
                        passFixed={feeConfig.passFixed}
                        passPercentage={feeConfig.passPercentage}
                        platformPct={feeConfig.platformPct}
                        fixedFee={feeConfig.fixedFee}
                    />
                    <BankSettingsForm accounts={bankAccounts} />
                </TabsContent>
            </Tabs>
        </div>
    )
}
