-- =====================================================================
-- HangHut Distribution: paper tickets, Phase 1 pilot
-- Plan:     HangHut-Distribution-PLAN.md
-- Rollback: rollback/before_distribution_2026-12-28.sql
-- Status:   APPLIED to prod 2026-12-28 via MCP in 5 pieces; 94/95 rehearsal checks passed (1 was a test-script mistake)
--
-- SAFE FOR EVERY OTHER EVENT. How:
--   * ticket_tiers.quantity_allocated defaults to 0, so claim_tier_capacity
--     gives byte-for-byte the same answer for every existing tier.
--   * scan_ticket only does anything new for codes starting 'HHP1-' (new
--     paper codes) or for tickets linked to a paper ticket (none exist yet).
--   * The guard trigger only acts on tickets linked to a paper ticket.
--   * Every dist_* function refuses unless the event is in
--     distribution_events (empty until the pilot event is added).
-- =====================================================================
begin;

-- ---------------------------------------------------------------------
-- 1. Tier: how many units are set aside as asleep paper tickets
-- ---------------------------------------------------------------------
alter table public.ticket_tiers
  add column if not exists quantity_allocated integer not null default 0;
alter table public.ticket_tiers
  add constraint ticket_tiers_allocated_nonneg check (quantity_allocated >= 0);
-- Sold + set-aside paper can never exceed the tier. This is the backstop for
-- any path that skips the friendly checks (e.g. box office): it fails closed.
alter table public.ticket_tiers
  add constraint ticket_tiers_sold_plus_allocated
  check (quantity_sold + quantity_allocated <= quantity_total);

-- ---------------------------------------------------------------------
-- 2. Tables (RLS on, no policies, no grants: functions only)
-- ---------------------------------------------------------------------
create table public.distribution_events (
  event_id    uuid primary key references public.events(id) on delete restrict,
  status      text not null default 'enabled' check (status in ('enabled','paused')),
  enabled_by  uuid,
  enabled_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  note        text
);

create table public.physical_batches (
  id            uuid primary key default gen_random_uuid(),
  event_id      uuid not null references public.events(id) on delete restrict,
  tier_id       uuid not null references public.ticket_tiers(id) on delete restrict,
  batch_no      integer not null,
  quantity      integer not null check (quantity between 1 and 500),
  serial_prefix text not null,
  created_by    uuid not null,
  created_at    timestamptz not null default now(),
  request_id    uuid not null,
  unique (event_id, batch_no)
);

create table public.physical_tickets (
  id                 uuid primary key default gen_random_uuid(),
  batch_id           uuid not null references public.physical_batches(id) on delete restrict,
  event_id           uuid not null references public.events(id) on delete restrict,
  tier_id            uuid not null references public.ticket_tiers(id) on delete restrict,
  seq                integer not null,
  serial             text not null,
  -- The pool row this paper ticket owns. NULL once voided: the row goes back
  -- to the online pool and may be sold to someone else, so the link must go.
  ticket_id          uuid unique references public.tickets(id) on delete restrict,
  released_ticket_id uuid,
  state              text not null default 'inactive'
                       check (state in ('inactive','active','voided')),
  activated_at       timestamptz,
  activated_by       uuid,
  voided_at          timestamptz,
  voided_by          uuid,
  void_reason        text,
  created_at         timestamptz not null default now(),
  unique (event_id, serial),
  unique (batch_id, seq),
  check ((state = 'voided') = (ticket_id is null))
);
create index physical_tickets_inactive_by_tier on public.physical_tickets (tier_id) where state = 'inactive';
create index physical_tickets_batch_state on public.physical_tickets (batch_id, state);

create table public.physical_ticket_credentials (
  physical_ticket_id uuid primary key references public.physical_tickets(id) on delete restrict,
  credential         text not null unique
);

create table public.physical_sales (
  id                 uuid primary key default gen_random_uuid(),
  physical_ticket_id uuid not null unique references public.physical_tickets(id) on delete restrict,
  event_id           uuid not null references public.events(id) on delete restrict,
  seller_id          uuid not null,
  sold_at            timestamptz not null default now(),
  face_value_minor   bigint not null check (face_value_minor >= 0),
  currency           text not null default 'PHP',
  collection_source  text not null default 'box_office',
  payment_method     text not null check (payment_method in ('CASH','TERMINAL','BANK')),
  purchase_intent_id uuid not null unique references public.purchase_intents(id) on delete restrict,
  request_id         uuid not null
);

create table public.physical_exports (
  id             uuid primary key default gen_random_uuid(),
  batch_id       uuid not null references public.physical_batches(id) on delete restrict,
  event_id       uuid not null,
  actor          uuid not null,
  format         text not null check (format in ('pdf','csv')),
  ticket_count   integer not null,
  excluded_count integer not null,
  created_at     timestamptz not null default now()
);

create table public.distribution_requests (
  actor        uuid not null,
  event_id     uuid not null,
  operation    text not null,
  request_id   uuid not null,
  payload_hash text not null,
  result       jsonb,
  created_at   timestamptz not null default now(),
  primary key (actor, event_id, operation, request_id)
);

create table public.distribution_audit (
  id           bigint generated always as identity primary key,
  event_id     uuid not null,
  actor        uuid,
  action       text not null,
  affected_ids uuid[] not null default '{}',
  prev_state   text,
  new_state    text,
  request_id   uuid,
  reason       text,
  detail       jsonb,
  at           timestamptz not null default now()
);
create index distribution_audit_event_at on public.distribution_audit (event_id, at desc);

do $$
declare t text;
begin
  foreach t in array array['distribution_events','physical_batches','physical_tickets',
    'physical_ticket_credentials','physical_sales','physical_exports',
    'distribution_requests','distribution_audit'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
  end loop;
end $$;

-- ---------------------------------------------------------------------
-- 3. Helpers
-- ---------------------------------------------------------------------

-- The caller's role for this event's organizer, or NULL.
create or replace function public.dist_role(p_event_id uuid)
returns text language sql stable security definer set search_path = public, pg_temp as $$
  select case
    when exists (select 1 from events e join partners p on p.id = e.organizer_id
                  where e.id = p_event_id and p.user_id = auth.uid()) then 'owner'
    else (select m.role::text from events e
            join partner_team_members m on m.partner_id = e.organizer_id
           where e.id = p_event_id and m.user_id = auth.uid()
             and coalesce(m.is_active, true)
             and m.role::text in ('owner','manager','cashier','scanner')
           order by case m.role::text when 'owner' then 1 when 'manager' then 2
                                      when 'cashier' then 3 else 4 end
           limit 1)
  end
$$;

-- Online orders on this tier still paying or paid-but-not-stamped.
-- ⚠ MUST MIRROR the in-flight count inside claim_tier_capacity exactly.
create or replace function public.tier_inflight_units(p_tier_id uuid)
returns integer language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(sum(pi.quantity), 0)::int
    from purchase_intents pi
   where pi.tier_id = p_tier_id
     and ((pi.status::text = 'pending' and (pi.expires_at is null or pi.expires_at > now()))
          or pi.status::text = 'completed')
     and not exists (
          select 1 from tickets t
           where t.purchase_intent_id = pi.id
             and t.tier_id = p_tier_id
             and t.status::text not in ('available','cancelled','refunded'))
$$;

-- Retry memory. Returns NULL = go ahead; otherwise the saved answer to return.
-- The row is inserted FIRST, so a concurrent identical request waits on the
-- unique key until the first commits, then reads its answer.
create or replace function public.dist_begin(p_event_id uuid, p_op text, p_request_id uuid, p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare v_hash text := md5(coalesce(p_payload, '{}'::jsonb)::text); v_row record;
begin
  insert into distribution_requests (actor, event_id, operation, request_id, payload_hash)
  values (auth.uid(), p_event_id, p_op, p_request_id, v_hash)
  on conflict do nothing;
  if found then return null; end if;

  select payload_hash, result into v_row from distribution_requests
   where actor = auth.uid() and event_id = p_event_id and operation = p_op and request_id = p_request_id;
  if v_row.payload_hash <> v_hash then
    return jsonb_build_object('ok', false, 'code', 'REQUEST_ID_REUSED',
      'message', 'This request id was already used with different details.');
  end if;
  return coalesce(v_row.result, jsonb_build_object('ok', false, 'code', 'IN_PROGRESS'))
         || jsonb_build_object('replayed', true);
end $$;

create or replace function public.dist_finish(p_event_id uuid, p_op text, p_request_id uuid, p_result jsonb)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
begin
  update distribution_requests set result = p_result
   where actor = auth.uid() and event_id = p_event_id and operation = p_op and request_id = p_request_id;
  return p_result;
end $$;

-- ---------------------------------------------------------------------
-- 4. Create a batch: set aside N units and make N asleep paper tickets
-- ---------------------------------------------------------------------
create or replace function public.dist_create_batch(p_event_id uuid, p_tier_id uuid, p_quantity integer, p_request_id uuid)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_actor uuid := auth.uid(); v_role text; v_flag text; v_saved jsonb;
  v_ev record; v_tier record; v_inflight int; v_free int;
  v_ids uuid[]; v_got int; v_batch uuid; v_no int; v_res jsonb;
begin
  if v_actor is null then return jsonb_build_object('ok', false, 'code', 'NOT_SIGNED_IN'); end if;
  v_role := dist_role(p_event_id);
  if v_role is null or v_role not in ('owner','manager') then
    return jsonb_build_object('ok', false, 'code', 'FORBIDDEN', 'message', 'Only the owner or a manager can create paper tickets.');
  end if;
  select status into v_flag from distribution_events where event_id = p_event_id;
  if v_flag is null then return jsonb_build_object('ok', false, 'code', 'DISTRIBUTION_DISABLED'); end if;
  if v_flag <> 'enabled' then return jsonb_build_object('ok', false, 'code', 'DISTRIBUTION_PAUSED'); end if;
  if p_request_id is null then return jsonb_build_object('ok', false, 'code', 'BAD_REQUEST'); end if;
  if p_quantity is null or p_quantity < 1 or p_quantity > 500 then
    return jsonb_build_object('ok', false, 'code', 'BAD_QUANTITY', 'message', 'Quantity must be 1 to 500.');
  end if;

  v_saved := dist_begin(p_event_id, 'create_batch', p_request_id,
                        jsonb_build_object('tier', p_tier_id, 'qty', p_quantity));
  if v_saved is not null then return v_saved; end if;

  -- Same lock order as online checkout: event first (reserve_tickets), then tier (claim_tier_capacity).
  select id, seating_type, is_external, status::text as status into v_ev
    from events where id = p_event_id for update;
  if v_ev.seating_type is distinct from 'general_admission' or coalesce(v_ev.is_external, false)
     or exists (select 1 from event_seat_maps where event_id = p_event_id)
     or exists (select 1 from event_occurrences where event_id = p_event_id) then
    return dist_finish(p_event_id, 'create_batch', p_request_id, jsonb_build_object('ok', false,
      'code', 'NOT_SUPPORTED', 'message', 'Paper tickets work for single-night general admission events only.'));
  end if;
  if v_ev.status in ('cancelled','completed') then
    return dist_finish(p_event_id, 'create_batch', p_request_id, jsonb_build_object('ok', false,
      'code', 'NOT_SUPPORTED', 'message', 'This event is ' || v_ev.status || '.'));
  end if;

  select id, name, quantity_total, quantity_sold, quantity_allocated into v_tier
    from ticket_tiers where id = p_tier_id and event_id = p_event_id for update;
  if not found then
    return dist_finish(p_event_id, 'create_batch', p_request_id, jsonb_build_object('ok', false, 'code', 'TIER_NOT_FOUND'));
  end if;

  v_inflight := tier_inflight_units(p_tier_id);
  v_free := v_tier.quantity_total - v_tier.quantity_sold - v_tier.quantity_allocated - v_inflight;
  if p_quantity > v_free then
    return dist_finish(p_event_id, 'create_batch', p_request_id, jsonb_build_object('ok', false,
      'code', 'NOT_ENOUGH', 'available', greatest(v_free, 0),
      'message', 'Only ' || greatest(v_free, 0) || ' left on this tier.'));
  end if;

  -- Take the pool rows. tier_id is cleared so the sold counter never sees an
  -- asleep ticket (it counts any non-available row that carries a tier).
  with picked as (
    select id from tickets
     where event_id = p_event_id and status = 'available'
       and purchase_intent_id is null and seat_id is null
       and (tier_id is null or tier_id = p_tier_id)
     order by created_at, id
     limit p_quantity
     for update skip locked
  ), upd as (
    update tickets set status = 'reserved', tier_id = null, held_until = null,
                       user_id = null, updated_at = now()
     where id in (select id from picked)
    returning id
  )
  select array_agg(id) into v_ids from upd;
  v_got := coalesce(array_length(v_ids, 1), 0);
  if v_got < p_quantity then
    -- All or nothing: this rolls back the whole call, retry memory included.
    raise exception 'NOT_ENOUGH_POOL: only % of % ticket slots are free for this event', v_got, p_quantity
      using errcode = 'P0016';
  end if;

  select coalesce(max(batch_no), 0) + 1 into v_no from physical_batches where event_id = p_event_id;
  insert into physical_batches (event_id, tier_id, batch_no, quantity, serial_prefix, created_by, request_id)
  values (p_event_id, p_tier_id, v_no, p_quantity, 'P' || v_no, v_actor, p_request_id)
  returning id into v_batch;

  insert into physical_tickets (batch_id, event_id, tier_id, seq, serial, ticket_id)
  select v_batch, p_event_id, p_tier_id, u.ord, 'P' || v_no || '-' || lpad(u.ord::text, 3, '0'), u.id
    from unnest(v_ids) with ordinality as u(id, ord);

  -- 122 random bits, upper-case hex so the QR uses compact alphanumeric mode.
  insert into physical_ticket_credentials (physical_ticket_id, credential)
  select id, 'HHP1-' || upper(replace(gen_random_uuid()::text, '-', ''))
    from physical_tickets where batch_id = v_batch;

  update ticket_tiers set quantity_allocated = quantity_allocated + p_quantity where id = p_tier_id;

  insert into distribution_audit (event_id, actor, action, affected_ids, new_state, request_id, detail)
  values (p_event_id, v_actor, 'create_batch', array[v_batch], 'inactive', p_request_id,
          jsonb_build_object('batch_no', v_no, 'tier_id', p_tier_id, 'quantity', p_quantity));

  v_res := jsonb_build_object('ok', true, 'batch_id', v_batch, 'batch_no', v_no,
    'quantity', p_quantity,
    'first_serial', 'P' || v_no || '-001',
    'last_serial',  'P' || v_no || '-' || lpad(p_quantity::text, 3, '0'),
    'available_online_after', v_free - p_quantity);
  return dist_finish(p_event_id, 'create_batch', p_request_id, v_res);
end $$;

-- ---------------------------------------------------------------------
-- 5. Preview a sale (read only; records nothing)
-- ---------------------------------------------------------------------
create or replace function public.dist_preview_sale(p_event_id uuid, p_code text)
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_role text; v_flag text; v_p record; v_status text;
begin
  if auth.uid() is null then return jsonb_build_object('ok', false, 'code', 'NOT_SIGNED_IN'); end if;
  v_role := dist_role(p_event_id);
  if v_role is null or v_role not in ('owner','manager','cashier') then
    return jsonb_build_object('ok', false, 'code', 'FORBIDDEN', 'message', 'You are not allowed to sell for this event.');
  end if;
  select status into v_flag from distribution_events where event_id = p_event_id;
  if v_flag is null then return jsonb_build_object('ok', false, 'code', 'DISTRIBUTION_DISABLED'); end if;

  select pt.id, pt.event_id, pt.serial, pt.state, pt.activated_at, tt.name as tier_name, tt.price,
         e.title, t.status::text as ticket_status, t.checked_in_at
    into v_p
    from physical_ticket_credentials c
    join physical_tickets pt on pt.id = c.physical_ticket_id
    join ticket_tiers tt on tt.id = pt.tier_id
    join events e on e.id = pt.event_id
    left join tickets t on t.id = pt.ticket_id
   where c.credential = btrim(p_code);
  if not found then return jsonb_build_object('ok', false, 'code', 'INVALID_CODE', 'message', 'Not a HangHut paper ticket.'); end if;
  if v_p.event_id <> p_event_id then
    return jsonb_build_object('ok', false, 'code', 'WRONG_EVENT', 'message', 'This ticket is not for this event.');
  end if;

  v_status := case v_p.state when 'inactive' then 'inactive' when 'voided' then 'voided'
              else case when v_p.ticket_status = 'used' then 'used' else 'active' end end;

  return jsonb_build_object('ok', true, 'physical_ticket_id', v_p.id, 'serial', v_p.serial,
    'event_title', v_p.title, 'tier_name', v_p.tier_name,
    'face_value_minor', round(v_p.price * 100)::bigint, 'currency', 'PHP',
    'status', v_status, 'activated_at', v_p.activated_at, 'checked_in_at', v_p.checked_in_at,
    'selling_open', v_flag = 'enabled');
end $$;

-- ---------------------------------------------------------------------
-- 6. Activate: "Payment received" -> the ticket wakes up
-- ---------------------------------------------------------------------
create or replace function public.dist_activate(p_event_id uuid, p_code text, p_expected_price_minor bigint,
                                                p_payment_method text, p_request_id uuid)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_actor uuid := auth.uid(); v_role text; v_flag text; v_saved jsonb; v_method text;
  v_pt record; v_tier record; v_price_minor bigint; v_intent uuid; v_res jsonb; v_tstatus text;
begin
  if v_actor is null then return jsonb_build_object('ok', false, 'code', 'NOT_SIGNED_IN'); end if;
  v_role := dist_role(p_event_id);
  if v_role is null or v_role not in ('owner','manager','cashier') then
    return jsonb_build_object('ok', false, 'code', 'FORBIDDEN', 'message', 'You are not allowed to sell for this event.');
  end if;
  select status into v_flag from distribution_events where event_id = p_event_id;
  if v_flag is null then return jsonb_build_object('ok', false, 'code', 'DISTRIBUTION_DISABLED'); end if;
  if v_flag <> 'enabled' then return jsonb_build_object('ok', false, 'code', 'DISTRIBUTION_PAUSED', 'message', 'Selling is paused for this event.'); end if;
  if p_request_id is null then return jsonb_build_object('ok', false, 'code', 'BAD_REQUEST'); end if;
  v_method := upper(btrim(coalesce(p_payment_method, '')));
  if v_method not in ('CASH','TERMINAL','BANK') then
    return jsonb_build_object('ok', false, 'code', 'BAD_METHOD', 'message', 'Pick cash, card terminal or bank transfer.');
  end if;

  -- The code itself is never stored here, only folded into the hash.
  v_saved := dist_begin(p_event_id, 'activate', p_request_id,
    jsonb_build_object('code', md5(btrim(coalesce(p_code, ''))), 'price', p_expected_price_minor, 'method', v_method));
  if v_saved is not null then return v_saved; end if;

  select pt.* into v_pt
    from physical_ticket_credentials c join physical_tickets pt on pt.id = c.physical_ticket_id
   where c.credential = btrim(p_code)
     for update of pt;
  if not found then
    return dist_finish(p_event_id, 'activate', p_request_id, jsonb_build_object('ok', false, 'code', 'INVALID_CODE', 'message', 'Not a HangHut paper ticket.'));
  end if;
  if v_pt.event_id <> p_event_id then
    return dist_finish(p_event_id, 'activate', p_request_id, jsonb_build_object('ok', false, 'code', 'WRONG_EVENT', 'message', 'This ticket is not for this event.'));
  end if;
  if v_pt.state = 'voided' then
    return dist_finish(p_event_id, 'activate', p_request_id, jsonb_build_object('ok', false, 'code', 'VOIDED',
      'serial', v_pt.serial, 'message', 'This paper ticket was voided. Do not sell it.'));
  end if;
  if v_pt.state = 'active' then
    select status::text into v_tstatus from tickets where id = v_pt.ticket_id;
    return dist_finish(p_event_id, 'activate', p_request_id, jsonb_build_object('ok', false,
      'code', case when v_tstatus = 'used' then 'ALREADY_USED' else 'ALREADY_ACTIVATED' end,
      'serial', v_pt.serial, 'activated_at', v_pt.activated_at,
      'message', case when v_tstatus = 'used' then 'Already used at the gate.' else 'Already sold. Do not collect again.' end));
  end if;

  select id, name, price into v_tier from ticket_tiers where id = v_pt.tier_id for update;
  v_price_minor := round(v_tier.price * 100)::bigint;
  if p_expected_price_minor is distinct from v_price_minor then
    return dist_finish(p_event_id, 'activate', p_request_id, jsonb_build_object('ok', false, 'code', 'PRICE_CHANGED',
      'face_value_minor', v_price_minor, 'message', 'The price changed. Scan again and confirm the new price.'));
  end if;

  -- The external sale record: same shape as a box office order (no fee, no
  -- transactions row, no Xendit, no buyer email).
  insert into purchase_intents (
      user_id, event_id, tier_id, quantity, unit_price, subtotal,
      platform_fee, total_amount, status, paid_at, expires_at,
      payment_method, source, xendit_external_id, guest_name, metadata)
  values (
      null, p_event_id, v_pt.tier_id, 1, v_tier.price, v_tier.price,
      0, v_tier.price, 'completed', now(), now(),
      v_method, 'box_office', 'paper_' || gen_random_uuid()::text,
      'Paper ticket ' || v_pt.serial,
      jsonb_build_object('box_office', true, 'paper', true, 'sold_by', v_actor,
                         'serial', v_pt.serial, 'physical_ticket_id', v_pt.id))
  returning id into v_intent;

  -- ORDER MATTERS: release the set-aside unit BEFORE the ticket is stamped,
  -- so sold + allocated never exceeds the tier, even for one statement.
  update ticket_tiers set quantity_allocated = quantity_allocated - 1 where id = v_pt.tier_id;

  update tickets
     set status = 'valid', tier_id = v_pt.tier_id, purchase_intent_id = v_intent,
         guest_name = 'Paper ticket ' || v_pt.serial, held_until = null, updated_at = now()
   where id = v_pt.ticket_id and status = 'reserved' and purchase_intent_id is null;
  if not found then
    raise exception 'STATE_DRIFT: paper ticket % no longer matches its pool row', v_pt.serial using errcode = 'P0017';
  end if;

  update physical_tickets set state = 'active', activated_at = now(), activated_by = v_actor where id = v_pt.id;

  insert into physical_sales (physical_ticket_id, event_id, seller_id, face_value_minor, payment_method,
                              purchase_intent_id, request_id)
  values (v_pt.id, p_event_id, v_actor, v_price_minor, v_method, v_intent, p_request_id);

  insert into distribution_audit (event_id, actor, action, affected_ids, prev_state, new_state, request_id, detail)
  values (p_event_id, v_actor, 'activate', array[v_pt.id], 'inactive', 'active', p_request_id,
          jsonb_build_object('serial', v_pt.serial, 'face_value_minor', v_price_minor, 'method', v_method));

  v_res := jsonb_build_object('ok', true, 'serial', v_pt.serial, 'tier_name', v_tier.name,
    'face_value_minor', v_price_minor, 'currency', 'PHP', 'activated_at', now());
  return dist_finish(p_event_id, 'activate', p_request_id, v_res);
end $$;

-- ---------------------------------------------------------------------
-- 7. Void unsold paper tickets: spots go back online
-- ---------------------------------------------------------------------
create or replace function public.dist_void(p_event_id uuid, p_physical_ticket_ids uuid[], p_reason text, p_request_id uuid)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_actor uuid := auth.uid(); v_role text; v_flag text; v_saved jsonb; v_ids uuid[];
  v_n int; v_found int; v_changed jsonb; v_released int; v_serials text[]; v_res jsonb; r record;
begin
  if v_actor is null then return jsonb_build_object('ok', false, 'code', 'NOT_SIGNED_IN'); end if;
  v_role := dist_role(p_event_id);
  if v_role is null or v_role not in ('owner','manager') then
    return jsonb_build_object('ok', false, 'code', 'FORBIDDEN', 'message', 'Only the owner or a manager can void paper tickets.');
  end if;
  select status into v_flag from distribution_events where event_id = p_event_id;
  if v_flag is null then return jsonb_build_object('ok', false, 'code', 'DISTRIBUTION_DISABLED'); end if;
  if v_flag <> 'enabled' then return jsonb_build_object('ok', false, 'code', 'DISTRIBUTION_PAUSED'); end if;
  if p_request_id is null then return jsonb_build_object('ok', false, 'code', 'BAD_REQUEST'); end if;
  if length(btrim(coalesce(p_reason, ''))) < 3 then
    return jsonb_build_object('ok', false, 'code', 'REASON_REQUIRED', 'message', 'Say why these are being voided.');
  end if;
  select array_agg(distinct x order by x) into v_ids from unnest(p_physical_ticket_ids) x where x is not null;
  v_n := coalesce(array_length(v_ids, 1), 0);
  if v_n = 0 or v_n > 500 then
    return jsonb_build_object('ok', false, 'code', 'BAD_SELECTION', 'message', 'Pick 1 to 500 tickets.');
  end if;

  v_saved := dist_begin(p_event_id, 'void', p_request_id,
                        jsonb_build_object('ids', to_jsonb(v_ids), 'reason', btrim(p_reason)));
  if v_saved is not null then return v_saved; end if;

  -- Lock the selected paper tickets (in id order to avoid deadlocks).
  perform 1 from physical_tickets where id = any(v_ids) and event_id = p_event_id order by id for update;
  select count(*) into v_found from physical_tickets where id = any(v_ids) and event_id = p_event_id;
  select coalesce(jsonb_agg(jsonb_build_object('id', id, 'serial', serial, 'state', state)), '[]'::jsonb)
    into v_changed
    from physical_tickets where id = any(v_ids) and event_id = p_event_id and state <> 'inactive';
  if v_found <> v_n or jsonb_array_length(v_changed) > 0 then
    -- Refuse the whole selection; the screen refreshes and the user re-picks.
    return dist_finish(p_event_id, 'void', p_request_id, jsonb_build_object('ok', false,
      'code', 'SELECTION_CHANGED', 'released', 0, 'changed', v_changed, 'missing', v_n - v_found,
      'message', 'Some of these tickets changed. Nothing was voided. Refresh and pick again.'));
  end if;

  -- Lock the tiers involved, then release.
  perform 1 from ticket_tiers where id in (select tier_id from physical_tickets where id = any(v_ids)) order by id for update;

  v_released := 0;
  for r in select id, tier_id, ticket_id, serial from physical_tickets where id = any(v_ids) order by id loop
    update tickets set status = 'available', held_until = null, updated_at = now()
     where id = r.ticket_id and status = 'reserved' and purchase_intent_id is null;
    if not found then
      raise exception 'STATE_DRIFT: paper ticket % no longer matches its pool row', r.serial using errcode = 'P0017';
    end if;
    update ticket_tiers set quantity_allocated = quantity_allocated - 1 where id = r.tier_id;
    update physical_tickets
       set state = 'voided', released_ticket_id = ticket_id, ticket_id = null,
           voided_at = now(), voided_by = v_actor, void_reason = btrim(p_reason)
     where id = r.id;
    v_released := v_released + 1;
  end loop;

  select array_agg(serial order by serial) into v_serials from physical_tickets where id = any(v_ids);
  insert into distribution_audit (event_id, actor, action, affected_ids, prev_state, new_state, request_id, reason, detail)
  values (p_event_id, v_actor, 'void', v_ids, 'inactive', 'voided', p_request_id, btrim(p_reason),
          jsonb_build_object('serials', to_jsonb(v_serials), 'released', v_released));

  v_res := jsonb_build_object('ok', true, 'released', v_released, 'serials', to_jsonb(v_serials));
  return dist_finish(p_event_id, 'void', p_request_id, v_res);
end $$;

-- ---------------------------------------------------------------------
-- 8. Read functions (no codes ever)
-- ---------------------------------------------------------------------
create or replace function public.dist_summary(p_event_id uuid)
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_role text; v_flag text; v_pool int; v_tiers jsonb; v_paper jsonb; v_batches jsonb;
begin
  if auth.uid() is null then return jsonb_build_object('ok', false, 'code', 'NOT_SIGNED_IN'); end if;
  v_role := dist_role(p_event_id);
  if v_role is null or v_role not in ('owner','manager','cashier') then
    return jsonb_build_object('ok', false, 'code', 'FORBIDDEN');
  end if;
  select status into v_flag from distribution_events where event_id = p_event_id;
  if v_flag is null then return jsonb_build_object('ok', false, 'code', 'DISTRIBUTION_DISABLED'); end if;

  select count(*) into v_pool from tickets
   where event_id = p_event_id and status = 'available' and purchase_intent_id is null and seat_id is null;

  select coalesce(jsonb_agg(x.j order by x.sort_order nulls last, x.created_at), '[]'::jsonb) into v_tiers from (
    select tt.sort_order, tt.created_at, jsonb_build_object(
      'tier_id', tt.id, 'name', tt.name, 'price_minor', round(tt.price * 100)::bigint,
      'total', tt.quantity_total, 'sold', tt.quantity_sold, 'allocated', tt.quantity_allocated,
      'in_flight', f.inflight,
      'available_online', greatest(0, tt.quantity_total - tt.quantity_sold - tt.quantity_allocated - f.inflight),
      'paper_sold', (select count(*) from physical_tickets pt where pt.tier_id = tt.id and pt.state = 'active')) as j
    from ticket_tiers tt cross join lateral (select tier_inflight_units(tt.id) as inflight) f
    where tt.event_id = p_event_id) x;

  select jsonb_build_object(
      'inactive',      count(*) filter (where pt.state = 'inactive'),
      'active_unused', count(*) filter (where pt.state = 'active' and t.checked_in_at is null),
      'checked_in',    count(*) filter (where pt.state = 'active' and t.checked_in_at is not null),
      'sold',          count(*) filter (where pt.state = 'active'),
      'voided',        count(*) filter (where pt.state = 'voided'),
      'total',         count(*))
    into v_paper
    from physical_tickets pt left join tickets t on t.id = pt.ticket_id
   where pt.event_id = p_event_id;

  select coalesce(jsonb_agg(jsonb_build_object(
      'batch_id', b.id, 'batch_no', b.batch_no, 'tier_id', b.tier_id, 'tier_name', tt.name,
      'quantity', b.quantity, 'created_at', b.created_at, 'created_by_name', u.display_name,
      'inactive', c.inactive, 'active_unused', c.active_unused, 'checked_in', c.checked_in, 'voided', c.voided,
      'exports', (select count(*) from physical_exports e where e.batch_id = b.id))
      order by b.batch_no desc), '[]'::jsonb)
    into v_batches
    from physical_batches b
    join ticket_tiers tt on tt.id = b.tier_id
    left join users u on u.id = b.created_by
    cross join lateral (
      select count(*) filter (where pt.state = 'inactive') as inactive,
             count(*) filter (where pt.state = 'active' and t.checked_in_at is null) as active_unused,
             count(*) filter (where pt.state = 'active' and t.checked_in_at is not null) as checked_in,
             count(*) filter (where pt.state = 'voided') as voided
        from physical_tickets pt left join tickets t on t.id = pt.ticket_id
       where pt.batch_id = b.id) c
   where b.event_id = p_event_id;

  return jsonb_build_object('ok', true, 'status', v_flag, 'role', v_role, 'pool_available', v_pool,
    'tiers', v_tiers, 'paper', v_paper, 'batches', v_batches);
end $$;

create or replace function public.dist_batch_detail(p_batch_id uuid, p_status text default null)
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_event uuid; v_role text; v_rows jsonb; v_b record;
begin
  if auth.uid() is null then return jsonb_build_object('ok', false, 'code', 'NOT_SIGNED_IN'); end if;
  select b.*, tt.name as tier_name into v_b from physical_batches b join ticket_tiers tt on tt.id = b.tier_id where b.id = p_batch_id;
  if not found then return jsonb_build_object('ok', false, 'code', 'NOT_FOUND'); end if;
  v_role := dist_role(v_b.event_id);
  if v_role is null or v_role not in ('owner','manager') then return jsonb_build_object('ok', false, 'code', 'FORBIDDEN'); end if;

  select coalesce(jsonb_agg(r.j order by r.seq), '[]'::jsonb) into v_rows from (
    select pt.seq, jsonb_build_object(
      'physical_ticket_id', pt.id, 'serial', pt.serial,
      'status', case pt.state when 'inactive' then 'inactive' when 'voided' then 'voided'
                else case when t.checked_in_at is not null then 'checked_in' else 'active' end end,
      'seller_name', su.display_name, 'payment_method', s.payment_method,
      'activated_at', pt.activated_at, 'checked_in_at', t.checked_in_at,
      'voided_at', pt.voided_at, 'void_reason', pt.void_reason) as j,
      case pt.state when 'inactive' then 'inactive' when 'voided' then 'voided'
           else case when t.checked_in_at is not null then 'checked_in' else 'active' end end as st
    from physical_tickets pt
    left join tickets t on t.id = pt.ticket_id
    left join physical_sales s on s.physical_ticket_id = pt.id
    left join users su on su.id = s.seller_id
    where pt.batch_id = p_batch_id) r
  where p_status is null or r.st = p_status;

  return jsonb_build_object('ok', true, 'batch_id', v_b.id, 'batch_no', v_b.batch_no, 'tier_name', v_b.tier_name,
    'quantity', v_b.quantity, 'created_at', v_b.created_at, 'event_id', v_b.event_id, 'tickets', v_rows);
end $$;

create or replace function public.dist_history(p_event_id uuid)
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_role text;
begin
  if auth.uid() is null then return jsonb_build_object('ok', false, 'code', 'NOT_SIGNED_IN'); end if;
  v_role := dist_role(p_event_id);
  if v_role is null or v_role not in ('owner','manager') then return jsonb_build_object('ok', false, 'code', 'FORBIDDEN'); end if;
  return jsonb_build_object('ok', true, 'entries', coalesce((
    select jsonb_agg(jsonb_build_object('at', a.at, 'action', a.action, 'actor_name', u.display_name,
             'prev_state', a.prev_state, 'new_state', a.new_state, 'reason', a.reason, 'detail', a.detail,
             'count', coalesce(array_length(a.affected_ids, 1), 0)) order by a.at desc)
      from (select * from distribution_audit where event_id = p_event_id order by at desc limit 500) a
      left join users u on u.id = a.actor), '[]'::jsonb));
end $$;

-- ---------------------------------------------------------------------
-- 9. Export for printing: the ONLY function that returns codes.
--    Asleep tickets only (sold and voided are never re-printed). Audited.
-- ---------------------------------------------------------------------
create or replace function public.dist_export_batch(p_batch_id uuid, p_format text)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare v_actor uuid := auth.uid(); v_b record; v_role text; v_rows jsonb; v_n int; v_excluded int;
begin
  if v_actor is null then return jsonb_build_object('ok', false, 'code', 'NOT_SIGNED_IN'); end if;
  if p_format not in ('pdf','csv') then return jsonb_build_object('ok', false, 'code', 'BAD_FORMAT'); end if;
  select b.*, tt.name as tier_name, tt.price, e.title, e.start_datetime, e.timezone, p.business_name
    into v_b
    from physical_batches b
    join ticket_tiers tt on tt.id = b.tier_id
    join events e on e.id = b.event_id
    join partners p on p.id = e.organizer_id
   where b.id = p_batch_id;
  if not found then return jsonb_build_object('ok', false, 'code', 'NOT_FOUND'); end if;
  v_role := dist_role(v_b.event_id);
  if v_role is null or v_role not in ('owner','manager') then return jsonb_build_object('ok', false, 'code', 'FORBIDDEN'); end if;
  if not exists (select 1 from distribution_events where event_id = v_b.event_id) then
    return jsonb_build_object('ok', false, 'code', 'DISTRIBUTION_DISABLED');
  end if;

  select coalesce(jsonb_agg(jsonb_build_object('serial', pt.serial, 'code', c.credential) order by pt.seq), '[]'::jsonb),
         count(*)
    into v_rows, v_n
    from physical_tickets pt join physical_ticket_credentials c on c.physical_ticket_id = pt.id
   where pt.batch_id = p_batch_id and pt.state = 'inactive';
  select count(*) into v_excluded from physical_tickets where batch_id = p_batch_id and state <> 'inactive';

  insert into physical_exports (batch_id, event_id, actor, format, ticket_count, excluded_count)
  values (p_batch_id, v_b.event_id, v_actor, p_format, v_n, v_excluded);
  insert into distribution_audit (event_id, actor, action, affected_ids, request_id, detail)
  values (v_b.event_id, v_actor, 'export', array[p_batch_id], null,
          jsonb_build_object('format', p_format, 'printed', v_n, 'excluded', v_excluded, 'batch_no', v_b.batch_no));

  return jsonb_build_object('ok', true, 'event_title', v_b.title, 'start_datetime', v_b.start_datetime,
    'timezone', v_b.timezone, 'organizer', v_b.business_name, 'batch_no', v_b.batch_no,
    'tier_name', v_b.tier_name, 'face_value_minor', round(v_b.price * 100)::bigint, 'currency', 'PHP',
    'excluded', v_excluded, 'tickets', v_rows);
end $$;

-- ---------------------------------------------------------------------
-- 10. Online checkout limit: also subtract set-aside paper units.
--     For every tier without paper tickets quantity_allocated = 0, so the
--     answer is identical to before.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.claim_tier_capacity(p_intent_id uuid, p_tier_id uuid, p_quantity integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_total     integer;
    v_sold      integer;
    v_alloc     integer;
    v_event     uuid;
    v_seating   text;
    v_inflight  integer;
    v_free      integer;
BEGIN
    -- FOR UPDATE is the whole fix: one caller at a time per tier, so two
    -- buyers cannot both read the same last ticket. Each PostgREST rpc() is its
    -- own committed transaction, so by the time a second caller takes this lock
    -- the first one's rows are committed and visible below.
    SELECT t.quantity_total, t.quantity_sold, COALESCE(t.quantity_allocated, 0), t.event_id
      INTO v_total, v_sold, v_alloc, v_event
      FROM ticket_tiers t
     WHERE t.id = p_tier_id
       FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', false, 'code', 'TIER_NOT_FOUND');
    END IF;

    SELECT e.seating_type::text INTO v_seating FROM events e WHERE e.id = v_event;

    -- SEATED: unchanged, deliberately. The SEAT is the real inventory there and
    -- assign_seats_to_intent already claims it atomically; frozen until
    -- TRESPASSING runs 2026-12-19.
    IF v_seating IS DISTINCT FROM 'general_admission' THEN
        RETURN jsonb_build_object('ok', true, 'scope', 'seated_unchanged');
    END IF;

    IF v_total IS NULL OR v_total <= 0 THEN
        RETURN jsonb_build_object('ok', true, 'scope', 'uncapped');
    END IF;

    -- IN FLIGHT = holds a place, but quantity_sold cannot see it yet.
    -- ⚠ tier_inflight_units() copies this predicate for paper tickets; change both together.
    SELECT COALESCE(sum(pi.quantity), 0) INTO v_inflight
      FROM purchase_intents pi
     WHERE pi.tier_id = p_tier_id
       AND pi.id IS DISTINCT FROM p_intent_id
       AND (
            -- still paying; an expired hold is gone, so it does not count
            (pi.status::text = 'pending'
             AND (pi.expires_at IS NULL OR pi.expires_at > now()))
            -- paid (or free-completed) but tickets not stamped yet. No expiry
            -- test: the money decides, not the clock.
         OR pi.status::text = 'completed'
       )
       -- ⚠ THIS PREDICATE MUST MIRROR update_tier_quantity_sold EXACTLY,
       -- tier_id included. Dropping the tier_id match is what made run 2 count
       -- zero: reserve_tickets' 'reserved' rows carry tier_id NULL, so they
       -- satisfy a status-only test while contributing nothing to
       -- quantity_sold.
       AND NOT EXISTS (
            SELECT 1 FROM tickets t
             WHERE t.purchase_intent_id = pi.id
               AND t.tier_id = p_tier_id
               AND t.status::text NOT IN ('available', 'cancelled', 'refunded')
       );

    -- v_alloc = asleep paper tickets set aside on this tier (distribution, 2026-12-28).
    v_free := v_total - v_sold - v_alloc - v_inflight;

    IF p_quantity > v_free THEN
        RETURN jsonb_build_object(
            'ok', false, 'code', 'SOLD_OUT',
            'sold', v_sold, 'in_flight', v_inflight,
            'total', v_total, 'available', GREATEST(v_free, 0)
        );
    END IF;

    -- Stamp LAST, under the lock: this is what makes the order visible to
    -- every caller that takes the lock after us.
    UPDATE purchase_intents SET tier_id = p_tier_id WHERE id = p_intent_id;

    RETURN jsonb_build_object('ok', true, 'sold', v_sold, 'in_flight', v_inflight,
                              'total', v_total, 'available', v_free - p_quantity);
END;
$function$;

-- ---------------------------------------------------------------------
-- 11. Gate: scan_ticket learns paper codes
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.scan_ticket(p_code text, p_user_id uuid, p_event_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_ticket record; v_organizer_id uuid; v_is_authorized boolean; v_who jsonb;
  v_admits integer; v_admitted integer; v_remaining integer; v_full boolean;
  v_paper record; v_paper_mode boolean := false;
  -- A real session always wins; p_user_id is honoured only for service-role
  -- callers, which is the scanner backend and web's box office.
  v_actor uuid := COALESCE(auth.uid(), p_user_id);
BEGIN
  -- PAPER TICKETS (distribution pilot, 2026-12-28). Recognised ONLY by their
  -- secret code; the printed serial and the row id never get anyone in.
  -- Ordinary codes never start with 'HHP1-', so they skip this block entirely.
  IF p_code LIKE 'HHP1-%' THEN
    SELECT pt.id, pt.event_id, pt.state, pt.ticket_id, e.organizer_id
      INTO v_paper
      FROM physical_ticket_credentials c
      JOIN physical_tickets pt ON pt.id = c.physical_ticket_id
      JOIN events e ON e.id = pt.event_id
     WHERE c.credential = p_code;

    IF NOT FOUND THEN
      RETURN jsonb_build_object('success', false, 'code', 'INVALID_CODE',
        'message', 'Invalid Code', 'details', 'This is not a valid HangHut ticket');
    END IF;

    IF p_event_id IS NULL THEN
      RETURN jsonb_build_object('success', false, 'code', 'EVENT_REQUIRED',
        'message', 'Select the event', 'details', 'Pick the event you are scanning for first');
    END IF;

    -- No event details: a paper ticket from elsewhere reveals nothing.
    IF v_paper.event_id <> p_event_id THEN
      RETURN jsonb_build_object('success', false, 'code', 'WRONG_EVENT',
        'message', 'Wrong Event', 'details', 'This ticket is not for this event');
    END IF;

    SELECT EXISTS (
      SELECT 1 FROM partners p WHERE p.id = v_paper.organizer_id AND p.user_id = v_actor
      UNION ALL
      SELECT 1 FROM partner_team_members ptm
      WHERE ptm.partner_id = v_paper.organizer_id AND ptm.user_id = v_actor
        AND ptm.is_active = true
        AND ptm.role IN ('owner', 'manager', 'scanner', 'cashier')
    ) INTO v_is_authorized;
    IF NOT v_is_authorized THEN
      RETURN jsonb_build_object('success', false, 'code', 'UNAUTHORIZED',
        'message', 'Unauthorized',
        'details', 'You do not have permission to scan for this event');
    END IF;

    IF v_paper.state = 'voided' THEN
      RETURN jsonb_build_object('success', false, 'code', 'TICKET_VOID',
        'message', 'Voided', 'details', 'This paper ticket was cancelled. Do not admit.');
    ELSIF v_paper.state = 'inactive' THEN
      RETURN jsonb_build_object('success', false, 'code', 'NOT_ACTIVATED',
        'message', 'Not Activated', 'details', 'This paper ticket was never sold. Send them to the box office.');
    END IF;

    -- Active: admit through the normal path below, by row id. The setting is
    -- the pass the guard trigger looks for; it lasts only for this transaction.
    PERFORM set_config('hanghut.paper_admit', v_paper.ticket_id::text, true);
    p_code := v_paper.ticket_id::text;
    v_paper_mode := true;
  END IF;

  SELECT
    t.id, t.status, t.checked_in_at, t.guest_name, t.event_id, t.seat_info,
    e.organizer_id, e.title as event_title, tt.name as tier_name,
    u.display_name as user_name, pi.guest_name as pi_guest_name,
    -- How many this ticket is good for, and how many are already in.
    -- tt.admits_count added 2026-11-30: a "Table - 8 Pax" tier sold WITHOUT a
    -- seat map has no section, so the old chain fell through to 1 and the door
    -- turned away seven paying guests.
    COALESCE(t.admits, sec.unit_capacity, tt.admits_count, 1) as admits,
    COALESCE(t.admitted, 0) as admitted
  INTO v_ticket
  FROM tickets t
  JOIN events e ON t.event_id = e.id
  LEFT JOIN ticket_tiers tt ON t.tier_id = tt.id
  LEFT JOIN users u ON t.user_id = u.id
  LEFT JOIN purchase_intents pi ON t.purchase_intent_id = pi.id
  LEFT JOIN seats s ON s.id = t.seat_id
  LEFT JOIN event_sections sec ON sec.id = s.section_id
  WHERE (t.id::text = p_code OR t.qr_code = p_code OR t.ticket_number = UPPER(p_code))
  LIMIT 1;

  IF v_ticket IS NULL THEN
    RETURN jsonb_build_object('success', false, 'code', 'TICKET_NOT_FOUND',
      'message', 'Ticket not found');
  END IF;

  -- A paper ticket's row id or ticket number is not a pass: only its QR is.
  IF NOT v_paper_mode AND EXISTS (SELECT 1 FROM physical_tickets WHERE ticket_id = v_ticket.id) THEN
    RETURN jsonb_build_object('success', false, 'code', 'TICKET_NOT_FOUND',
      'message', 'Ticket not found');
  END IF;

  IF p_event_id IS NOT NULL AND v_ticket.event_id != p_event_id THEN
    RETURN jsonb_build_object('success', false, 'code', 'WRONG_EVENT',
      'message', 'Wrong Event',
      'details', 'Ticket is for ' || v_ticket.event_title,
      'ticket', jsonb_build_object('event_title', v_ticket.event_title));
  END IF;

  v_organizer_id := v_ticket.organizer_id;
  SELECT EXISTS (
    SELECT 1 FROM partners p WHERE p.id = v_organizer_id AND p.user_id = v_actor
    UNION ALL
    SELECT 1 FROM partner_team_members ptm
    WHERE ptm.partner_id = v_organizer_id AND ptm.user_id = v_actor
      AND ptm.is_active = true
      AND ptm.role IN ('owner', 'manager', 'scanner', 'cashier')
  ) INTO v_is_authorized;

  IF NOT v_is_authorized THEN
    RETURN jsonb_build_object('success', false, 'code', 'UNAUTHORIZED',
      'message', 'Unauthorized',
      'details', 'You do not have permission to scan for this event');
  END IF;

  v_admits := GREATEST(1, v_ticket.admits);

  v_who := jsonb_build_object(
    'guestName', COALESCE(v_ticket.guest_name, v_ticket.pi_guest_name, v_ticket.user_name, 'Guest'),
    'tier_name', v_ticket.tier_name,
    'seat', v_ticket.seat_info,
    'admits', v_admits,
    'admitted', v_ticket.admitted);

  IF v_ticket.status::text = 'used' THEN
    RETURN jsonb_build_object('success', false, 'code', 'ALREADY_CHECKED_IN',
      'message', 'ALREADY SCANNED',
      'details', CASE WHEN v_admits > 1
          THEN 'All ' || v_admits || ' already checked in at '
               || to_char(v_ticket.checked_in_at AT TIME ZONE 'UTC', 'HH12:MI AM')
          ELSE 'Checked in at '
               || to_char(v_ticket.checked_in_at AT TIME ZONE 'UTC', 'HH12:MI AM') END,
      'checked_in_at', v_ticket.checked_in_at,
      'ticket', v_who);

  ELSIF v_ticket.status::text IN ('cancelled', 'refunded') THEN
    RETURN jsonb_build_object('success', false, 'code', 'TICKET_VOID',
      'message', 'Ticket Void',
      'details', 'Status: ' || v_ticket.status,
      'ticket', v_who);

  ELSIF v_ticket.status::text NOT IN ('valid', 'approved') THEN
    RETURN jsonb_build_object('success', false, 'code', 'NOT_SOLD',
      'message', 'Not a valid ticket',
      'details', CASE v_ticket.status::text
          WHEN 'available'        THEN 'This ticket has not been sold'
          WHEN 'reserved'         THEN 'Held but not paid for'
          WHEN 'pending_approval' THEN 'Registration has not been approved'
          ELSE 'Status: ' || v_ticket.status END,
      'ticket', v_who);
  END IF;

  -- Admit one person. Locked so two doors cannot both read the same count.
  SELECT COALESCE(admitted, 0) INTO v_admitted
  FROM tickets WHERE id = v_ticket.id FOR UPDATE;

  IF v_admitted >= v_admits THEN
    RETURN jsonb_build_object('success', false, 'code', 'ALREADY_CHECKED_IN',
      'message', 'ALREADY SCANNED',
      'details', 'All ' || v_admits || ' already checked in',
      'ticket', v_who);
  END IF;

  v_admitted := v_admitted + 1;
  v_full     := v_admitted >= v_admits;
  v_remaining := v_admits - v_admitted;

  -- status flips to 'used' only when the LAST person is in, so a half-arrived
  -- table stays valid for the rest of the party. For an ordinary ticket
  -- (admits = 1) the first scan is the last, and this is exactly today's
  -- single UPDATE.
  UPDATE tickets
  SET admitted      = v_admitted,
      status        = CASE WHEN v_full THEN 'used' ELSE status END,
      checked_in_at = COALESCE(checked_in_at, now()),
      checked_in_by = COALESCE(checked_in_by, v_actor)
  WHERE id = v_ticket.id;

  RETURN jsonb_build_object('success', true, 'code', 'OK',
    'message', CASE WHEN v_admits > 1
        THEN v_admitted || ' of ' || v_admits || ' checked in'
        ELSE 'Valid Ticket' END,
    'ticket', jsonb_build_object(
      'id', v_ticket.id,
      'guestName', COALESCE(v_ticket.guest_name, v_ticket.pi_guest_name, v_ticket.user_name, 'Guest'),
      'tier_name', v_ticket.tier_name,
      'event_title', v_ticket.event_title,
      'seat', v_ticket.seat_info,
      'admits', v_admits,
      'admitted', v_admitted,
      'remaining', v_remaining,
      'checked_in_at', now()));
END;
$function$;

-- ---------------------------------------------------------------------
-- 12. Guard: a paper ticket gets in ONLY through a live QR scan.
--     Blocks door-search admit, offline replay, the kiosk, the API check-in
--     route and the old JS scanner path, all in one place.
-- ---------------------------------------------------------------------
create or replace function public.guard_paper_admission()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not ((NEW.checked_in_at is not null and OLD.checked_in_at is null)
       or (NEW.status::text = 'used' and OLD.status::text <> 'used')
       or (coalesce(NEW.admitted, 0) > coalesce(OLD.admitted, 0))) then
    return NEW;
  end if;
  if not exists (select 1 from physical_tickets where ticket_id = NEW.id) then
    return NEW;   -- every ordinary ticket leaves here
  end if;
  if coalesce(current_setting('hanghut.paper_admit', true), '') <> NEW.id::text
     or not exists (select 1 from physical_tickets where ticket_id = NEW.id and state = 'active') then
    raise exception 'PAPER_TICKET: a paper ticket can only be checked in by scanning its QR code'
      using errcode = 'P0015';
  end if;
  return NEW;
end $$;

create trigger c0_guard_paper_admission
  before update of status, checked_in_at, admitted on public.tickets
  for each row execute function public.guard_paper_admission();

-- ---------------------------------------------------------------------
-- 13. Grants
-- ---------------------------------------------------------------------
revoke all on function public.dist_role(uuid) from public, anon;
revoke all on function public.tier_inflight_units(uuid) from public, anon, authenticated;
revoke all on function public.dist_begin(uuid, text, uuid, jsonb) from public, anon, authenticated;
revoke all on function public.dist_finish(uuid, text, uuid, jsonb) from public, anon, authenticated;
revoke all on function public.guard_paper_admission() from public, anon, authenticated;
revoke all on function public.dist_create_batch(uuid, uuid, integer, uuid) from public, anon;
revoke all on function public.dist_preview_sale(uuid, text) from public, anon;
revoke all on function public.dist_activate(uuid, text, bigint, text, uuid) from public, anon;
revoke all on function public.dist_void(uuid, uuid[], text, uuid) from public, anon;
revoke all on function public.dist_summary(uuid) from public, anon;
revoke all on function public.dist_batch_detail(uuid, text) from public, anon;
revoke all on function public.dist_history(uuid) from public, anon;
revoke all on function public.dist_export_batch(uuid, text) from public, anon;

grant execute on function public.dist_role(uuid) to authenticated;
grant execute on function public.dist_create_batch(uuid, uuid, integer, uuid) to authenticated;
grant execute on function public.dist_preview_sale(uuid, text) to authenticated;
grant execute on function public.dist_activate(uuid, text, bigint, text, uuid) to authenticated;
grant execute on function public.dist_void(uuid, uuid[], text, uuid) to authenticated;
grant execute on function public.dist_summary(uuid) to authenticated;
grant execute on function public.dist_batch_detail(uuid, text) to authenticated;
grant execute on function public.dist_history(uuid) to authenticated;
grant execute on function public.dist_export_batch(uuid, text) to authenticated;

commit;
