-- ROLLBACK for promo-preview-DEPLOY.sql (2026-12-31).
-- preview_promo_code is brand new, so undoing it is just dropping it.
-- ⚠ Once the app has switched to it (team_comms #432 thread) and the direct
-- promo_codes read has been revoked, dropping this breaks promo codes in the
-- app. Check with the app team first.
drop function if exists public.preview_promo_code(uuid, text, uuid, integer, text);
