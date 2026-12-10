-- ============================================================================
-- A COVER IMAGE IS REQUIRED TO PUBLISH, NOT TO CREATE
--
-- WHY
-- create_event refuses any event without a cover_image_url, so a host in the
-- app is blocked at step one before they have typed anything. The app team
-- removed their client-side check on the strength of our #400 answer, so a
-- host with no photo currently gets a RAW 23502 from the database (#405,
-- "STILL WAITING ON YOU"). They will put their own check back if this does not
-- land, which just moves the wall.
--
-- IT WAS NEVER A DATABASE RULE. events.cover_image_url is NULLABLE. The
-- requirement exists only as a hand-written line inside create_event.
--
-- THE RULE RICH CHOSE: a DRAFT may have no photo; going LIVE needs one. A host
-- is not blocked while building, and nothing coverless reaches Discover, a
-- storefront or a shared link with a blank preview.
--
-- VERIFIED SAFE before writing: 0 of 509 events currently have a NULL or blank
-- cover, so nothing existing is refused by the new publish check, and the
-- coverless render path is not being silently relied on by anything today.
-- The web event page already guards every use of cover_image_url (hero, OG
-- tags, video poster, JSON-LD) with a null test, so a coverless DRAFT renders
-- as a plain page rather than breaking.
--
-- TWO FUNCTIONS, because there are two ways to reach 'active' and fixing only
-- the first would leave the rule trivially bypassable: create it as a draft
-- with no photo, then publish it.
-- ============================================================================

begin;

-- ── 1. create_event — only enforce the cover when publishing ───────────────
-- Body below is the CURRENT prod definition, read back with
-- pg_get_functiondef. The ONLY change is the cover_image_url guard, marked.
create or replace function public.create_event(payload jsonb)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_org uuid := (payload->>'organizer_id')::uuid;
  v_app_status text := coalesce(payload->>'status', 'draft');
  v_status text;
  v_start timestamptz := (payload->>'start_datetime')::timestamptz;
  v_sales_end timestamptz;
  v_capacity int;
  v_is_external boolean := coalesce((payload->>'is_external')::boolean, false);
  v_event_id uuid;
  v_tiers jsonb := coalesce(payload->'tiers', '[]'::jsonb);
  v_tier_sum bigint := 0;
  v_tier jsonb;
  v_rows int;
  v_min int;
  v_max int;
begin
  perform public._assert_caller_partner(v_org);

  if v_app_status = 'published' then v_status := 'active';
  elsif v_app_status = 'draft' then v_status := 'draft';
  else raise exception 'status must be draft or published' using errcode='22023';
  end if;

  if coalesce(trim(payload->>'title'),'') = '' then
    raise exception 'title is required' using errcode='23502'; end if;

  -- ▼▼ THE ONLY CHANGE ▼▼
  -- Was: refuse ALWAYS when the cover is blank, which blocked a host at the
  -- first screen. Now scoped to publishing. The message says what to do next
  -- instead of naming a column, because a host reads this, not a developer.
  if v_status = 'active' and coalesce(trim(payload->>'cover_image_url'),'') = '' then
    raise exception 'A cover image is required to publish. Save it as a draft and add one before going live.'
      using errcode='23502'; end if;
  -- ▲▲ END CHANGE ▲▲

  if v_start is null then
    raise exception 'start_datetime is required' using errcode='23502'; end if;

  v_capacity := case when v_is_external then 999999
                     else coalesce((payload->>'capacity')::int, 0) end;
  if not v_is_external and v_capacity <= 0 then
    raise exception 'capacity must be > 0' using errcode='22023'; end if;

  v_min := greatest(1, coalesce((payload->>'min_tickets_per_purchase')::int, 1));
  v_max := coalesce((payload->>'max_tickets_per_purchase')::int, least(10, v_capacity));

  v_sales_end := coalesce((payload->>'sales_end_datetime')::timestamptz, v_start - interval '1 hour');

  for v_tier in select * from jsonb_array_elements(v_tiers) loop
    v_tier_sum := v_tier_sum + greatest(0, coalesce((v_tier->>'quantity_total')::int, 0));
  end loop;
  if jsonb_array_length(v_tiers) > 0 and not v_is_external and v_tier_sum > v_capacity then
    raise exception 'sum(tiers.quantity_total)=% exceeds capacity=%', v_tier_sum, v_capacity
      using errcode='22023';
  end if;

  insert into events (
    organizer_id, title, description, description_html, event_type, category,
    rsvp_enabled, rsvp_button_label, venue_name, address, city, latitude, longitude,
    start_datetime, end_datetime, sales_end_datetime, ticket_price, capacity,
    tickets_sold, min_tickets_per_purchase, max_tickets_per_purchase,
    cover_image_url, images, status, custom_tos, is_featured,
    seating_type, max_seats_per_order, is_external, external_ticket_url,
    external_provider_name, require_approval, invite_only, hide_venue_until_registered
  ) values (
    v_org,
    trim(payload->>'title'),
    payload->>'description',
    payload->>'description_html',
    coalesce(payload->>'event_type','other')::event_type,
    payload->>'category',
    coalesce((payload->>'rsvp_enabled')::boolean, false),
    payload->>'rsvp_button_label',
    payload->>'venue_name',
    payload->>'address',
    payload->>'city',
    (payload->>'latitude')::double precision,
    (payload->>'longitude')::double precision,
    v_start,
    (payload->>'end_datetime')::timestamptz,
    v_sales_end,
    coalesce((payload->>'ticket_price')::numeric, 0),
    v_capacity,
    0, v_min, v_max,
    trim(payload->>'cover_image_url'),
    case when jsonb_typeof(payload->'images') = 'array'
         and jsonb_array_length(payload->'images') > 0
         then payload->'images' else null end,
    v_status::event_status,
    payload->>'custom_tos',
    false,
    case when v_is_external then 'general_admission'
         else coalesce(payload->>'seating_type','general_admission') end,
    coalesce((payload->>'max_seats_per_order')::int, 10),
    v_is_external,
    payload->>'external_ticket_url',
    payload->>'external_provider_name',
    coalesce((payload->>'require_approval')::boolean, false),
    coalesce((payload->>'invite_only')::boolean, false),
    coalesce((payload->>'hide_venue_until_registered')::boolean, false)
  )
  returning id into v_event_id;

  if not v_is_external then
    if jsonb_array_length(v_tiers) > 0 then
      insert into ticket_tiers (event_id, name, description, price, quantity_total, quantity_sold, is_active, sort_order)
      select
        v_event_id,
        left(trim(t->>'name'), 100),
        coalesce(t->>'description',''),
        greatest(0, coalesce((t->>'price')::numeric, 0)),
        greatest(0, coalesce((t->>'quantity_total')::int, 0)),
        0, true,
        coalesce((t->>'sort_order')::int, (ord)::int - 1)
      from jsonb_array_elements(v_tiers) with ordinality as x(t, ord)
      where coalesce(trim(t->>'name'),'') <> '';
      get diagnostics v_rows = row_count;
    else
      v_rows := 0;
    end if;

    if v_rows = 0 then
      insert into ticket_tiers (event_id, name, description, price, quantity_total, quantity_sold, is_active, sort_order)
      values (v_event_id, 'General Admission', 'Standard entry ticket',
              coalesce((payload->>'ticket_price')::numeric, 0), v_capacity, 0, true, 0);
    end if;
  end if;

  return jsonb_build_object('event_id', v_event_id, 'status', v_app_status);
end $function$;


-- ── 2. set_event_published — close the obvious bypass ──────────────────────
-- Without this the new rule is worth nothing: create the event as a draft with
-- no photo, then call this and it goes live anyway. It had NO cover check at
-- all. Body is the current prod definition; the cover guard is the only
-- addition, plus v_cover to carry it.
create or replace function public.set_event_published(p_event_id uuid, p_publish boolean)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_org uuid;
  v_cover text;
  v_sold int;
  v_new text;
begin
  select organizer_id, cover_image_url into v_org, v_cover from events where id = p_event_id;
  if v_org is null then
    raise exception 'Event not found' using errcode='P0002'; end if;
  perform public._assert_caller_partner(v_org);

  if p_publish then
    -- ▼▼ ADDED ▼▼ same rule as create_event, same wording, so a host meets one
    -- consistent requirement whichever route they took to publishing.
    if coalesce(trim(v_cover),'') = '' then
      raise exception 'A cover image is required to publish. Add one before going live.'
        using errcode='23502';
    end if;
    -- ▲▲ END ▲▲
    v_new := 'active';
  else
    select count(*) into v_sold from tickets where event_id = p_event_id and status in ('valid','used');
    if v_sold > 0 then
      raise exception 'Cannot unpublish an event with sold tickets (% sold); cancel the event instead', v_sold
        using errcode='22023';
    end if;
    v_new := 'draft';
  end if;

  update events set status = v_new::event_status, updated_at = now() where id = p_event_id;
  return jsonb_build_object('event_id', p_event_id, 'status', case when v_new='active' then 'published' else 'draft' end);
end $function$;

commit;

-- ============================================================================
-- A HOLE THIS DOES NOT CLOSE, DELIBERATELY — read before assuming it is tight
-- ============================================================================
-- Neither RPC is the only way to reach a public status.
--
--   * The APP publishes "unlisted" with a DIRECT UPDATE to status='hidden'
--     under the "Organizers can update own events" policy, because no RPC can
--     reach `hidden` (they told us this in #405 and asked whether we object).
--   * WEB writes events directly with the service role and never calls these
--     functions at all.
--
-- So a coverless event can still go live by either of those routes. Closing it
-- properly means a BEFORE INSERT OR UPDATE trigger on events, which would also
-- apply to every web publish path — a bigger blast radius than this file, and
-- worth deciding on separately rather than smuggling in here.
--
-- Today it is theoretical: 0 of 509 events have a blank cover.
--
-- ============================================================================
-- VERIFY
-- ============================================================================
-- Both functions still single, both carrying the new guard:
--
-- select p.proname, count(*) over (partition by p.proname) as overloads,
--        pg_get_functiondef(p.oid) ilike '%required to publish%' as has_guard
-- from pg_proc p join pg_namespace n on n.oid = p.pronamespace
-- where n.nspname='public' and p.proname in ('create_event','set_event_published');
-- -- expect: two rows, overloads 1 each, has_guard true
--
-- Nothing existing is now unpublishable:
-- select count(*) from events
--  where status in ('active','hidden') and coalesce(trim(cover_image_url),'') = '';
-- -- expect 0
--
-- ROLLBACK
--   Re-run this file with the two marked guards removed, restoring
--   `if coalesce(trim(payload->>'cover_image_url'),'') = '' then raise ...`
--   unconditionally in create_event and dropping v_cover from
--   set_event_published. Nothing else differs from prod today.
-- ============================================================================
