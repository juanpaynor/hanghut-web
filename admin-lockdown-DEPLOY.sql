-- =====================================================================
-- admin-lockdown-DEPLOY.sql  (2026-12-27)
--   Sections 1+2: APPLIED on prod 2026-12-27 (verified: anon sees 0 rows,
--                 0 policies left, bucket private, 55 waitlist rows kept)
--   Section 3:    NOT APPLIED (organizer fee trigger; app team first)
--
-- Found during the admin server-action audit. The web code is fixed
-- separately (src/lib/admin/require-admin.ts); these three holes are in
-- the DATABASE, so anyone with the public anon key or their own app
-- login can use them directly, without going through our website.
-- =====================================================================


-- ---------------------------------------------------------------------
-- 1 + 2. WAITLIST AND APK RELEASES: FEATURES RETIRED, CLOSE THE DOORS  [APPLIED]
--    The app is live in both stores, so the waitlist signup page, the
--    /admin/waitlist page and the /admin/releases APK uploader were all
--    deleted from the website (2026-12-27; /waitlist redirects to /app).
--    What stayed open in the database:
--      - waitlist: anon could READ all 55 rows (name, email) and INSERT
--      - apk_releases + apk-releases bucket: any signed-in user could
--        write/replace/delete; both are empty (0 rows, 0 files)
--    Fix: drop every policy, so only service_role reaches them. The 55
--    waitlist rows are KEPT (nothing deleted). get_platform_audience and
--    get_platform_audience_counts read waitlist as SECURITY DEFINER, so the
--    admin Marketing counts keep working. Bucket made private.
-- ---------------------------------------------------------------------
begin;
drop policy if exists "Allow admin reads"       on public.waitlist;
drop policy if exists "Allow anonymous inserts" on public.waitlist;

drop policy if exists "Public read access for apk_releases"   on public.apk_releases;
drop policy if exists "Authenticated insert for apk_releases" on public.apk_releases;
drop policy if exists "Authenticated update for apk_releases" on public.apk_releases;
drop policy if exists "Authenticated delete for apk_releases" on public.apk_releases;

drop policy if exists "Public View Access apk-releases"               on storage.objects;
drop policy if exists "Authenticated User Upload Access apk-releases" on storage.objects;
drop policy if exists "User Update Own Assets apk-releases"           on storage.objects;
drop policy if exists "User Delete Own Assets apk-releases"           on storage.objects;
update storage.buckets set public = false where id = 'apk-releases';
commit;

-- rollback:
--   create policy "Allow admin reads" on public.waitlist for select to public using (true);
--   create policy "Allow anonymous inserts" on public.waitlist for insert to public with check (true);
--   create policy "Public read access for apk_releases" on public.apk_releases for select to public using (true);
--   create policy "Authenticated insert for apk_releases" on public.apk_releases for insert to authenticated with check (true);
--   create policy "Authenticated update for apk_releases" on public.apk_releases for update to authenticated using (true);
--   create policy "Authenticated delete for apk_releases" on public.apk_releases for delete to authenticated using (true);
--   create policy "Public View Access apk-releases" on storage.objects for select to public using (bucket_id = 'apk-releases');
--   create policy "Authenticated User Upload Access apk-releases" on storage.objects for insert to authenticated with check (bucket_id = 'apk-releases');
--   create policy "User Update Own Assets apk-releases" on storage.objects for update to authenticated using (bucket_id = 'apk-releases');
--   create policy "User Delete Own Assets apk-releases" on storage.objects for delete to authenticated using (bucket_id = 'apk-releases');
--   update storage.buckets set public = true where id = 'apk-releases';
-- Later, if the 55 waitlist emails are no longer wanted at all:
--   drop table public.waitlist / apk_releases (then edit the two audience
--   functions + send-admin-email first, or they break).


-- ---------------------------------------------------------------------
-- 3. AN ORGANIZER CAN CHANGE THEIR OWN FEES AND PAYOUT SETTINGS
--    "Partners can update own profile" lets the owner update their whole
--    row. protect_partner_status_fields only reverts status / verified /
--    approved_* / kyc_status; protect_partner_money_fields_from_support
--    only applies to platform SUPPORT acting on a partner. So an owner,
--    with their own login, can set custom_percentage = 0 and
--    fixed_fee_per_ticket = 0 (HangHut earns nothing on their sales),
--    turn on auto_approve_payouts, or flip use_main_wallet.
--
--    Callers checked 2026-12-27:
--      - no organizer screen writes any of these columns (grep of src/)
--      - no SQL function writes them
--      - edge functions write xendit_account_id / split_rule_id as
--        service_role, where auth.uid() IS NULL, so they pass untouched
--      - pass_fixed_to_customer / pass_percentage_to_customer are NOT in
--        the list: organizers legitimately set those in Payouts settings
--      - capabilities is NOT in the list: unsure whether the app writes it
--    Admins are unaffected (is_admin = true passes).
--    Not checked: the Flutter app. Ask the app team before applying if
--    unsure; the trigger silently KEEPS the old value, it does not error.
-- ---------------------------------------------------------------------
create or replace function public.protect_partner_money_fields_from_owner()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
begin
  if auth.uid() is not null
     and not exists (select 1 from users where id = auth.uid() and is_admin = true) then
    new.custom_percentage     := old.custom_percentage;
    new.fixed_fee_per_ticket  := old.fixed_fee_per_ticket;
    new.pricing_model         := old.pricing_model;
    new.use_main_wallet       := old.use_main_wallet;
    new.auto_approve_payouts  := old.auto_approve_payouts;
    new.split_rule_id         := old.split_rule_id;
    new.xendit_account_id     := old.xendit_account_id;
    new.merch_enabled         := old.merch_enabled;
    new.subscriptions_enabled := old.subscriptions_enabled;
  end if;
  return new;
end;
$$;

create trigger protect_partner_money_from_owner
  before update on public.partners
  for each row execute function public.protect_partner_money_fields_from_owner();

-- rollback:
--   drop trigger protect_partner_money_from_owner on public.partners;
--   drop function public.protect_partner_money_fields_from_owner();
