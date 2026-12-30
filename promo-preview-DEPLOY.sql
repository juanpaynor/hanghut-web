-- preview_promo_code: one shared answer to "does this code work, and for how
-- much?" for the app and web. Asked for in team_comms #432.
--
-- MIRRORS create-purchase-intent v139 (the promo block + the tier/price
-- resolution before it). Same codes, same messages, same order:
--   tier resolution  -> TIER_INVALID / TIER_LOCKED / TIER_REQUIRED
--   lookup           -> PROMO_INVALID   'Invalid Promo Code'
--   expires_at       -> PROMO_EXPIRED   'Promo code expired'
--   starts_at        -> PROMO_NOT_STARTED 'This promo code is not active yet.'
--   app_only         -> PROMO_APP_ONLY  'This promo code can only be used in the HangHut app.'
--   usage_limit      -> PROMO_USED_UP   (⚠ NOT enforced by checkout v139, see below)
--   tier_ids         -> PROMO_WRONG_TIER 'This promo code only applies to: A, B.'
--   discount         -> percentage of subtotal, else fixed amount, capped at subtotal.
-- If you change a rule in create-purchase-intent, change it here too.
--
-- Differences from checkout, on purpose:
--   * Trims spaces around the typed code (checkout only upper-cases). The
--     answer carries `code` = the normalised text; send THAT to checkout.
--   * PROMO_USED_UP: checkout v139 never checks usage_limit (it only counts
--     usage_count via trigger). Previews (web + app) always refused a used-up
--     code, so keeping it here keeps today's buyer behaviour. A preview that is
--     stricter than checkout can only stop a discount, never give one.
--   * p_source defaults to NULL, not 'app': checkout treats a missing source
--     as "not the app" for app-only codes, so the preview must too.
--
-- Never returns a code the caller did not type, never lists codes, and says
-- nothing about a code that does not exist beyond PROMO_INVALID.
-- STABLE + read-only: previewing never uses up or reserves anything.
--
-- Rollback: drop function public.preview_promo_code(uuid, text, uuid, integer, text);

create or replace function public.preview_promo_code(
    p_event_id uuid,
    p_code     text,
    p_tier_id  uuid    default null,
    p_quantity integer default 1,
    p_source   text    default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
    v_code     text := upper(btrim(coalesce(p_code, '')));
    v_qty      integer := coalesce(p_quantity, 1);
    v_tier_id  uuid := p_tier_id;
    v_price    numeric;
    v_on_sale  uuid[];
    v_has_tiers boolean;
    v_promo    record;
    v_scope    jsonb;
    v_names    text;
    v_subtotal numeric;
    v_discount numeric;
begin
    if v_qty < 1 or v_qty > 1000 then
        return jsonb_build_object('valid', false, 'code', 'BAD_QUANTITY',
            'message', 'Pick at least 1 ticket.');
    end if;

    if p_event_id is null or v_code = '' or length(v_code) > 100 then
        return jsonb_build_object('valid', false, 'code', 'PROMO_INVALID',
            'message', 'Invalid Promo Code');
    end if;

    -- ── Price: the same tier the checkout would charge ──────────────────────
    if v_tier_id is not null then
        select tt.price into v_price
          from ticket_tiers tt
         where tt.id = v_tier_id and tt.event_id = p_event_id;
        if not found then
            return jsonb_build_object('valid', false, 'code', 'TIER_INVALID',
                'message', 'Invalid Ticket Tier');
        end if;
    else
        select exists (select 1 from ticket_tiers where event_id = p_event_id),
               coalesce(array_agg(tt.id) filter (where
                   tt.is_active is distinct from false
                   and not (tt.sales_start is not null and tt.sales_start > now())
                   and not (tt.sales_end   is not null and tt.sales_end   < now())), '{}')
          into v_has_tiers, v_on_sale
          from ticket_tiers tt
         where tt.event_id = p_event_id;

        if v_has_tiers then
            if cardinality(v_on_sale) = 0 then
                return jsonb_build_object('valid', false, 'code', 'TIER_LOCKED',
                    'message', 'Tickets for this event are not on sale right now.');
            elsif cardinality(v_on_sale) > 1 then
                return jsonb_build_object('valid', false, 'code', 'TIER_REQUIRED',
                    'message', 'Please choose a ticket type.');
            end if;
            v_tier_id := v_on_sale[1];
            select price into v_price from ticket_tiers where id = v_tier_id;
        else
            select e.ticket_price into v_price from events e where e.id = p_event_id;
            if not found then
                return jsonb_build_object('valid', false, 'code', 'PROMO_INVALID',
                    'message', 'Invalid Promo Code');
            end if;
        end if;
    end if;

    -- ── The code ────────────────────────────────────────────────────────────
    select pc.* into v_promo
      from promo_codes pc
     where pc.event_id = p_event_id and pc.code = v_code and pc.is_active = true;
    if not found then
        return jsonb_build_object('valid', false, 'code', 'PROMO_INVALID',
            'message', 'Invalid Promo Code');
    end if;

    if v_promo.expires_at is not null and v_promo.expires_at < now() then
        return jsonb_build_object('valid', false, 'code', 'PROMO_EXPIRED',
            'message', 'Promo code expired');
    end if;

    if v_promo.starts_at is not null and v_promo.starts_at > now() then
        return jsonb_build_object('valid', false, 'code', 'PROMO_NOT_STARTED',
            'message', 'This promo code is not active yet.', 'starts_at', v_promo.starts_at);
    end if;

    if v_promo.app_only is true and p_source is distinct from 'app' then
        return jsonb_build_object('valid', false, 'code', 'PROMO_APP_ONLY',
            'message', 'This promo code can only be used in the HangHut app.');
    end if;

    if v_promo.usage_limit is not null and v_promo.usage_limit > 0
       and coalesce(v_promo.usage_count, 0) >= v_promo.usage_limit then
        return jsonb_build_object('valid', false, 'code', 'PROMO_USED_UP',
            'message', 'This promo code has been fully used.');
    end if;

    -- NULL / non-array / empty array = every tier (same as checkout).
    v_scope := v_promo.tier_ids;
    if jsonb_typeof(v_scope) = 'array' and jsonb_array_length(v_scope) > 0
       and not (v_scope ? coalesce(v_tier_id::text, '')) then
        select string_agg(tt.name, ', ') into v_names
          from ticket_tiers tt
         where tt.id::text in (select jsonb_array_elements_text(v_scope))
           and tt.name is not null and tt.name <> '';
        return jsonb_build_object('valid', false, 'code', 'PROMO_WRONG_TIER',
            'message', case when v_names is not null
                            then 'This promo code only applies to: ' || v_names || '.'
                            else 'This promo code does not apply to the ticket you selected.' end,
            'tier_ids', v_scope);
    end if;

    -- ── Money ───────────────────────────────────────────────────────────────
    v_subtotal := coalesce(v_price, 0) * v_qty;
    if v_promo.discount_type::text = 'percentage' then
        v_discount := v_subtotal * (v_promo.discount_amount / 100);
    else
        v_discount := v_promo.discount_amount;
    end if;
    v_discount := least(greatest(v_discount, 0), v_subtotal);

    return jsonb_build_object(
        'valid', true,
        'code', v_code,
        'discount_type', v_promo.discount_type::text,
        'discount_value', v_promo.discount_amount,
        'tier_id', v_tier_id,
        'quantity', v_qty,
        'unit_price', v_price,
        'subtotal', round(v_subtotal, 2),
        'discount_amount', round(v_discount, 2),
        'final_subtotal', round(v_subtotal - v_discount, 2)
    );
end;
$$;

-- PUBLIC and anon are separate grants: revoke the default PUBLIC one, then
-- grant exactly who should call it (guests check out on web, so anon too).
revoke all on function public.preview_promo_code(uuid, text, uuid, integer, text) from public;
grant execute on function public.preview_promo_code(uuid, text, uuid, integer, text) to anon, authenticated, service_role;

comment on function public.preview_promo_code(uuid, text, uuid, integer, text) is
  'Promo preview for app + web. Mirrors create-purchase-intent v139 promo rules (+ PROMO_USED_UP). Change both together.';
