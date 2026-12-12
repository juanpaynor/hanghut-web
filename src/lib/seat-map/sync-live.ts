import { revalidatePath } from 'next/cache'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { CanvasData } from '@/components/seat-map/types'
import { findStage, shapeCenter, rowOrderFromStage, ensureRows } from './rows'
import { normaliseSeatShape } from './seat-shape'

/**
 * The live-map writer behind both the legacy direct save and Publish
 * (draft-actions.ts). Takes the client so Publish can run it as service role
 * after its own acting-partner check (team seats can publish; the RLS on
 * event_seat_maps is owner-only).
 */
export async function syncLiveSeatMap(
  supabase: SupabaseClient,
  eventId: string,
  canvasData: CanvasData,
  pricingMode: 'per_section' | 'per_seat' = 'per_section',
  templateId?: string | null,
  publish?: { version: number; userId: string | null }
) {
  // De-collide seat labels per (section, row) BEFORE anything is persisted, so
  // the editor's canvas_data and the seats table (buyer + scanner) always agree
  // AND the (section,row,seat_number) unique constraint can never trip. Mutates
  // canvasData in place so the canvas_data JSONB and the seat rows match exactly.
  for (const section of canvasData.sections) {
    const used = new Set<string>()
    for (const seat of section.seats) {
      let num = seat.seatNumber
      while (used.has(`${seat.rowLabel}#${num}`)) num++
      if (num !== seat.seatNumber) {
        seat.seatNumber = num
        seat.label = `${seat.rowLabel}${num}`
      }
      used.add(`${seat.rowLabel}#${num}`)
    }
  }

  // ── Guard against cross-event id collisions ───────────────────────────────
  // Sections/seats are upserted by the ids inside canvas_data. A map applied from
  // a template (or otherwise copied) carries the SOURCE event's section/seat ids;
  // upserting those (onConflict:'id') tries to UPDATE another event's rows and
  // trips their owner-only RLS ("new row violates row-level security policy
  // (USING expression)") — or, same-owner, silently overwrites that event.
  //
  // Rule: keep only ids that already belong to THIS event (so a re-save preserves
  // sold/held seats via the id-matched upsert); regenerate every other incoming
  // id. A genuinely new seat doesn't care about its id, and a foreign one MUST
  // change. This also heals a canvas_data that a prior failed save left poisoned.
  const { data: ownSections } = await supabase
    .from('event_sections')
    .select('id')
    .eq('event_id', eventId)
  const ownSectionIds = new Set((ownSections ?? []).map((s) => s.id))

  // PAGED. PostgREST returns at most 1,000 rows per request, silently. A
  // 1,387-seat map used to come back as 1,000 seats: the other 387 were taken
  // for brand-new seats, given fresh ids, and re-inserted on top of their own
  // labels -> "duplicate key ... seats_section_id_row_label_seat_number_key".
  // Every read below that can exceed 1,000 rows goes through fetchAll.
  const existingSeats = await fetchAll<{
    id: string; status: string; section_id: string; row_label: string; seat_number: number
  }>((from, to) => supabase
    .from('seats')
    .select('id, status, section_id, row_label, seat_number')
    .eq('event_id', eventId)
    .order('id')
    .range(from, to))
  const existingStatus = new Map((existingSeats ?? []).map((s) => [s.id, s.status]))

  for (const section of canvasData.sections) {
    if (!ownSectionIds.has(section.id)) section.id = crypto.randomUUID()
    for (const seat of section.seats) {
      // seat.section_id is derived from the parent section at record-build time,
      // so a regenerated section id is picked up automatically.
      if (!existingStatus.has(seat.id)) seat.id = crypto.randomUUID()
    }
  }

  // ── Rows + front row ──────────────────────────────────────────────────
  // Every section carries its rows (derived once for pre-row maps so the
  // buyer picker can label them), and the front row for best-available is
  // read off the Stage unless the organizer set it by hand.
  const stage = findStage(canvasData.backgroundShapes ?? [])
  const stageCenter = stage ? shapeCenter(stage) : null
  canvasData.sections = canvasData.sections.map((section) => {
    const withRows = ensureRows(section, canvasData.seatRadius ?? 8)
    if (stageCenter && !withRows.rowOrderManual) {
      const derived = rowOrderFromStage(withRows, stageCenter)
      if (derived) return { ...withRows, rowOrder: derived }
    }
    return withRows
  })

  // Upsert event_seat_maps
  const { data: seatMap, error: mapError } = await supabase
    .from('event_seat_maps')
    .upsert(
      {
        event_id: eventId,
        template_id: templateId || null,
        canvas_data: canvasData as unknown as Record<string, unknown>,
        canvas_width: canvasData.canvasWidth,
        canvas_height: canvasData.canvasHeight,
        pricing_mode: pricingMode,
        // Bumps the buyer-side geometry version token (get_event_seat_geometry
        // keys its cache on updated_at) — only a publish should ever do this.
        updated_at: new Date().toISOString(),
        ...(publish ? {
          published_version: publish.version,
          published_at: new Date().toISOString(),
          published_by: publish.userId,
        } : {}),
      },
      { onConflict: 'event_id' }
    )
    .select()
    .single()

  if (mapError) throw new Error(mapError.message)

  // (existing seat status snapshotted above, before the id-collision guard, so we
  // can both remap foreign ids and preserve sold/held status from one read.)

  // ── Upsert sections (canvas ID = DB ID) ───────────────────────────────
  const sectionRecords = canvasData.sections.map((section) => ({
    id: section.id,
    seat_map_id: seatMap.id,
    event_id: eventId,
    label: section.label,
    color: section.color,
    section_type: section.sectionType || 'general',
    polygon_points: section.polygonPoints,
    arc_config: section.arcConfig || null,
    tier_id: section.tierId || null,
    row_tier_overrides: section.rowTierOverrides ?? {},
    row_order: section.rowOrder === 'desc' ? 'desc' : 'asc',
    rows: (section.rows ?? []).map((r) => ({ ...r })),
    show_row_labels: section.showRowLabels !== false,
    is_active: section.isActive,
    sort_order: section.sortOrder,
    // Phase 2. Both are CHECK-constrained in the database (capacity > 0, shape
    // from a fixed vocabulary), and a rejected row fails the whole upsert --
    // which would mean the organizer loses an entire save over one stray value.
    // So normalise to NULL rather than trusting the canvas: an empty input, a 0,
    // a negative, a non-integer or an unknown shape all mean "not set".
    unit_capacity:
      typeof section.unitCapacity === 'number' &&
      Number.isFinite(section.unitCapacity) &&
      section.unitCapacity > 0
        ? Math.floor(section.unitCapacity)
        : null,
    seat_shape: normaliseSeatShape(section.seatShape),
    // Same posture as unit_capacity above: a rejected row fails the whole
    // upsert, so anything outside the CHECK becomes NULL rather than taking
    // the organizer's entire save down with it. 0 is MEANINGFUL (no chairs)
    // and must survive, which is why this is not a truthiness test.
    chair_scale:
      typeof section.chairScale === 'number' &&
      Number.isFinite(section.chairScale) &&
      section.chairScale >= 0 &&
      section.chairScale <= 3
        ? section.chairScale
        : null,
    // Shape-checked rather than trusted: a malformed value fails the CHECK and
    // takes the organizer's whole save down with it, same as chair_scale above.
    label_offset:
      section.labelOffset
      && typeof section.labelOffset.dx === 'number' && Number.isFinite(section.labelOffset.dx)
      && typeof section.labelOffset.dy === 'number' && Number.isFinite(section.labelOffset.dy)
        ? { dx: section.labelOffset.dx, dy: section.labelOffset.dy }
        : null,
    // Integer and in range, or NULL. A rejected row fails the whole upsert.
    label_font_size:
      typeof section.labelFontSize === 'number' && Number.isInteger(section.labelFontSize)
      && section.labelFontSize >= 8 && section.labelFontSize <= 48
        ? section.labelFontSize
        : null,
  }))

  if (sectionRecords.length > 0) {
    const { error: secError } = await supabase
      .from('event_sections')
      .upsert(sectionRecords, { onConflict: 'id' })
    if (secError) throw new Error(secError.message)
  }

  // ── Upsert seats (canvas ID = DB ID, existing status wins) ────────────
  const seatRecords = canvasData.sections.flatMap((section) =>
    section.seats.map((seat) => ({
      id: seat.id,
      section_id: section.id,
      event_id: eventId,
      row_label: seat.rowLabel,
      seat_number: seat.seatNumber,
      label: seat.label,
      x: seat.x,
      y: seat.y,
      custom_price: seat.customPrice || null,
      tier_id: seat.tierId || null,
      // A hand-turned chair. null means "work it out from the stage or the
      // table it rings", which is every seat on every map saved before this
      // column existed — so nothing changes for them.
      facing: typeof seat.facing === 'number' && Number.isFinite(seat.facing) ? seat.facing : null,
      // DB 'booked'/'held' always win (protect sold/in-flight seats); otherwise
      // honor the editor's status so 'disabled' (blocked) ↔ 'available' persists.
      status: (() => {
        const prev = existingStatus.get(seat.id)
        if (prev === 'booked' || prev === 'held') return prev
        return seat.status === 'disabled' ? 'disabled' : 'available'
      })(),
    }))
  )

  // ── Remove seats no longer in the canvas — BEFORE writing the new ones ──
  // The (section_id, row_label, seat_number) constraint is checked row by row,
  // never at the end of the statement. So a new or moved seat taking the label
  // of a seat that is being deleted (organizer removed O26 and drew a fresh
  // O26) used to fail the whole publish with
  //   duplicate key value violates unique constraint
  //   "seats_section_id_row_label_seat_number_key"
  // because the old O26 was only deleted AFTER the upsert. Delete first.
  // Booked seats are never deleted — the map can't orphan a sold ticket.
  const keptSeatIds = new Set(seatRecords.map((s) => s.id))
  const staleCandidates = (existingSeats ?? [])
    .filter((s) => !keptSeatIds.has(s.id) && s.status !== 'booked')
    .map((s) => s.id)
  let deletedSeatIds = new Set<string>()

  if (staleCandidates.length > 0) {
    // seats.status is NOT a safe proxy for "nothing points at this seat".
    // tickets.seat_id is a RESTRICT foreign key (no ON DELETE action), and
    // releasing a ticket back to the pool clears user_id/purchase_intent_id
    // but leaves seat_id set — so a seat can read 'available' while an unsold
    // ticket row still references it. Deleting one of those aborted the whole
    // publish with:
    //   update or delete on table "seats" violates foreign key constraint
    //   "tickets_seat_id_fkey" on table "tickets"
    // Ask the tickets table instead of trusting the seat's own status.
    const refs = await fetchAll<{ id: string; seat_id: string | null; status: string }>((from, to) => supabase
      .from('tickets')
      .select('id, seat_id, status')
      .eq('event_id', eventId)
      .not('seat_id', 'is', null)
      .order('id')
      .range(from, to))

    const staleSet = new Set(staleCandidates)
    const pointingAtStale = (refs ?? []).filter((t) => t.seat_id && staleSet.has(t.seat_id))

    // Unsold inventory can let go of a seat the organizer deleted: an
    // 'available' ticket is a minted placeholder, not someone's ticket. Freeing
    // it is what lets the seat actually be removed instead of lingering
    // forever. 'reserved' is a checkout in flight, and 'valid'/'used' are real
    // tickets — those keep their seat, and the seat survives with them.
    const releasable = pointingAtStale.filter((t) => t.status === 'available').map((t) => t.id)
    // Chunked: ids travel in the URL, and a few hundred of them overflow it.
    for (const ids of chunk(releasable, 200)) {
      const { error: clearError } = await supabase
        .from('tickets')
        .update({ seat_id: null })
        .in('id', ids)
      if (clearError) throw new Error(clearError.message)
    }

    const stillReferenced = new Set(
      pointingAtStale.filter((t) => t.status !== 'available').map((t) => t.seat_id as string)
    )
    const staleSeatIds = staleCandidates.filter((id) => !stillReferenced.has(id))

    for (const ids of chunk(staleSeatIds, 200)) {
      const { error: delSeatError } = await supabase
        .from('seats')
        .delete()
        .in('id', ids)
      if (delSeatError) throw new Error(delSeatError.message)
    }
    deletedSeatIds = new Set(staleSeatIds)
  }

  // Guard the (section_id, row_label, seat_number) unique constraint. Hand-placed,
  // straightened, or duplicated seats can collide on number within a row; bump any
  // duplicate to the next free number in its section+row so the save never fails.
  //
  // Seeded with the seats that are NOT in the canvas but survive it (sold, or a
  // live ticket still points at them): they keep their label, so an incoming
  // seat must not take it.
  const seenPerSection = new Map<string, Set<string>>()
  const seenFor = (sectionId: string) => {
    let seen = seenPerSection.get(sectionId)
    if (!seen) { seen = new Set(); seenPerSection.set(sectionId, seen) }
    return seen
  }
  for (const s of existingSeats ?? []) {
    if (keptSeatIds.has(s.id) || deletedSeatIds.has(s.id)) continue
    seenFor(s.section_id).add(`${s.row_label}#${s.seat_number}`)
  }
  const canvasSeatById = new Map(canvasData.sections.flatMap((sec) => sec.seats.map((seat) => [seat.id, seat] as const)))
  let bumpedAgainstSurvivor = false
  for (const rec of seatRecords) {
    const seen = seenFor(rec.section_id)
    let num = rec.seat_number
    while (seen.has(`${rec.row_label}#${num}`)) num++
    if (num !== rec.seat_number) {
      rec.seat_number = num
      rec.label = `${rec.row_label}${num}`
      // Keep the canvas in step so the editor, the published snapshot and the
      // seats table agree on the label.
      const seat = canvasSeatById.get(rec.id)
      if (seat) { seat.seatNumber = num; seat.label = rec.label; bumpedAgainstSurvivor = true }
    }
    seen.add(`${rec.row_label}#${num}`)
  }
  if (bumpedAgainstSurvivor) {
    const { error: reMapError } = await supabase
      .from('event_seat_maps')
      .update({ canvas_data: canvasData as unknown as Record<string, unknown> })
      .eq('id', seatMap.id)
    if (reMapError) throw new Error(reMapError.message)
  }

  // Park every KEPT seat whose label or section is changing on a temporary,
  // per-seat-unique row label first. Otherwise a swap or a shift (row P moved
  // up a number, A1 <-> A2) collides with a seat that has not yet moved out of
  // the way, for the same row-by-row reason as above.
  const existingById = new Map((existingSeats ?? []).map((s) => [s.id, s]))
  const movers = seatRecords.filter((rec) => {
    const prev = existingById.get(rec.id)
    return !!prev && (prev.section_id !== rec.section_id
      || prev.row_label !== rec.row_label
      || prev.seat_number !== rec.seat_number)
  })
  if (movers.length > 0) {
    const { error: parkError } = await supabase
      .from('seats')
      .upsert(movers.map((rec) => ({ ...rec, row_label: `~moving~${rec.id}` })), { onConflict: 'id' })
    if (parkError) throw new Error(parkError.message)
  }

  if (seatRecords.length > 0) {
    const { error: seatError } = await supabase
      .from('seats')
      .upsert(seatRecords, { onConflict: 'id' })
    if (seatError) throw new Error(seatError.message)
  }

  const keptSectionIds = canvasData.sections.map((s) => s.id)
  let staleSections = supabase
    .from('event_sections')
    .delete()
    .eq('seat_map_id', seatMap.id)
  if (keptSectionIds.length > 0) {
    staleSections = staleSections.not('id', 'in', `(${keptSectionIds.join(',')})`)
  }
  const { error: delSecError } = await staleSections
  if (delSecError) throw new Error(delSecError.message)

  // ── Sync tier capacity from seat assignments ──────────────────────────
  // For seated events the map is the source of truth for how many tickets
  // exist in each price category.
  const tierCounts = new Map<string, number>()
  for (const section of canvasData.sections) {
    for (const seat of section.seats) {
      const tierId = seat.tierId ?? section.rowTierOverrides?.[seat.rowLabel] ?? section.tierId ?? null
      if (tierId) tierCounts.set(tierId, (tierCounts.get(tierId) ?? 0) + 1)
    }
  }
  // Every tier the map references through SEATS (section default on a seated
  // section, row override, or per-seat) must be synced — including ones whose
  // seats were just deleted/reassigned, so their quantity_total resets to 0
  // instead of advertising phantom capacity. GA zones (a tier on a section with
  // NO seats) sell by their TYPED quantity, so those tiers are left untouched —
  // zeroing them would kill the zone's inventory.
  const gaZoneTierIds = new Set(
    canvasData.sections.filter((s) => s.seats.length === 0 && s.tierId).map((s) => s.tierId as string)
  )
  const referencedTierIds = new Set<string>(tierCounts.keys())
  for (const section of canvasData.sections) {
    if (section.seats.length === 0) continue // GA zone — typed quantity is authoritative
    if (section.tierId) referencedTierIds.add(section.tierId)
    for (const t of Object.values(section.rowTierOverrides ?? {})) {
      if (t) referencedTierIds.add(t)
    }
  }

  for (const tierId of referencedTierIds) {
    if (gaZoneTierIds.has(tierId)) continue // shared with a GA zone — don't clobber
    await supabase
      .from('ticket_tiers')
      .update({ quantity_total: tierCounts.get(tierId) ?? 0 })
      .eq('id', tierId)
      .eq('event_id', eventId)
  }

  // ── Sync event capacity from the map ──────────────────────────────────
  // Sellable capacity = non-disabled seats + GA-zone tier inventory. Keeps
  // events.capacity truthful for assigned-seating events (the wizard only asks
  // for an estimate). Non-fatal: events_capacity_check requires > 0, so an
  // empty map leaves capacity alone.
  try {
    const activeSeats = canvasData.sections.reduce(
      (sum, s) => sum + s.seats.filter((seat) => seat.status !== 'disabled').length, 0
    )
    // On a MIXED event, capacity must also cover STANDALONE GA tiers: ticket
    // types with no seats and no GA zone on the map. They are real sellable
    // inventory, and events.capacity sizes the blank ticket pool -- undercount
    // it and a paid order lands on the "reservation lapsed, only N remain"
    // path at issuance, which is a refund conversation, not a bug report.
    //
    // Scoped to seating_type 'mixed' on purpose. On an assigned-seating event a
    // tier with no seats is normally a leftover or a category not yet mapped,
    // and counting it would silently change a LIVE event's capacity (and mint
    // pool rows) on the organizer's next publish. Existing events therefore
    // compute exactly the capacity they compute today.
    const { data: evRow } = await supabase
      .from('events')
      .select('seating_type')
      .eq('id', eventId)
      .maybeSingle()
    const isMixed = evRow?.seating_type === 'mixed'

    // A tier is GA when no SEAT resolves to it -- the same rule the money path
    // and get_event_tier_modes use. tierCounts was built from exactly that
    // resolution above, so its keys are the seated tiers.
    const gaTierIds = new Set(gaZoneTierIds)
    if (isMixed) {
      const { data: allTiers } = await supabase
        .from('ticket_tiers')
        .select('id, is_active')
        .eq('event_id', eventId)
      for (const t of allTiers ?? []) {
        if (t.is_active === false) continue
        if (!tierCounts.has(t.id)) gaTierIds.add(t.id)
      }
    }

    let gaCapacity = 0
    if (gaTierIds.size > 0) {
      const { data: gaTiers } = await supabase
        .from('ticket_tiers')
        .select('quantity_total')
        .eq('event_id', eventId)
        .in('id', Array.from(gaTierIds))
      gaCapacity = (gaTiers ?? []).reduce((sum, t) => sum + (t.quantity_total ?? 0), 0)
    }
    const totalCapacity = activeSeats + gaCapacity
    if (totalCapacity > 0) {
      const { error: capErr } = await supabase
        .from('events')
        .update({ capacity: totalCapacity })
        .eq('id', eventId)
      if (capErr) console.error('Capacity sync skipped:', capErr.message)
    }
  } catch (e) {
    console.error('Capacity sync failed (non-fatal):', e)
  }

  revalidatePath(`/organizer/events/${eventId}`)
  return seatMap
}

/** Read every row of a query, 1,000 at a time (PostgREST's silent cap). */
async function fetchAll<T>(
  page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>
): Promise<T[]> {
  const size = 1000
  const all: T[] = []
  for (let from = 0; ; from += size) {
    const { data, error } = await page(from, from + size - 1)
    if (error) throw new Error(error.message)
    all.push(...(data ?? []))
    if (!data || data.length < size) return all
  }
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}
