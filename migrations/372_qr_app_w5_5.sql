-- resumable
-- GoHighLevel parity W5.5 (app store QR codes with device routing, D-A4-086). Additive and replay-safe: two nullable columns, nothing existing is rewritten.
--   crm_trigger_links.ios_url      App Store address that a tracked app code sends iPhone and iPad to; NULL = use target_url
--   crm_trigger_links.android_url  Google Play address that a tracked app code sends Android phones to; NULL = use target_url
ALTER TABLE crm_trigger_links ADD COLUMN ios_url VARCHAR(1000) NULL;
ALTER TABLE crm_trigger_links ADD COLUMN android_url VARCHAR(1000) NULL;
