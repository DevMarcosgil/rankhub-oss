-- resumable
-- Call tracking + lead-source attribution (flag CALL_TRACKING, src/crm/phone/call-tracking.js). Additive only.
-- Nothing here talks to a carrier and nothing changes behaviour while the flag is off: the new columns are
-- written only by the call-tracking code paths, which all check the flag first.
--   crm_phone_numbers.channel    the channel this tracking number belongs to: gbp | website | lsa | google_ads |
--                                yard_sign | custom ('' = not set; the free-text tracking_source stays as it was).
--   crm_number_visits (utm_*)    the full attribution a website visit carried (the W9.3 DNI rows held only
--                                keyword, source and page): medium, campaign, the Google click id and the
--                                referring host. Written only when CALL_TRACKING=1.
--   crm_call_sessions.job_id     the field job a person linked this call to (Phone > Calls / the API).
--   crm_call_sessions.channel    the channel resolved when the call came in (a snapshot: a number can be
--                                re-labelled later without rewriting history).
--   crm_call_sessions.visit_id + utm_* / gclid / referrer
--                                the DNI visit this call matched, and the attribution copied from it.
--   crm_call_sessions.price_cents what the carrier charged for the call, when the carrier reports a price
--                                (Twilio call resource, USD). NULL = no price known, never a guess.
ALTER TABLE crm_phone_numbers ADD COLUMN channel VARCHAR(24) NOT NULL DEFAULT '';
ALTER TABLE crm_number_visits ADD COLUMN utm_medium VARCHAR(80) NOT NULL DEFAULT '';
ALTER TABLE crm_number_visits ADD COLUMN utm_campaign VARCHAR(120) NOT NULL DEFAULT '';
ALTER TABLE crm_number_visits ADD COLUMN gclid VARCHAR(160) NOT NULL DEFAULT '';
ALTER TABLE crm_number_visits ADD COLUMN referrer VARCHAR(200) NOT NULL DEFAULT '';
ALTER TABLE crm_call_sessions ADD COLUMN job_id BIGINT NULL;
ALTER TABLE crm_call_sessions ADD COLUMN channel VARCHAR(24) NOT NULL DEFAULT '';
ALTER TABLE crm_call_sessions ADD COLUMN visit_id BIGINT NULL;
ALTER TABLE crm_call_sessions ADD COLUMN utm_source VARCHAR(80) NOT NULL DEFAULT '';
ALTER TABLE crm_call_sessions ADD COLUMN utm_medium VARCHAR(80) NOT NULL DEFAULT '';
ALTER TABLE crm_call_sessions ADD COLUMN utm_campaign VARCHAR(120) NOT NULL DEFAULT '';
ALTER TABLE crm_call_sessions ADD COLUMN gclid VARCHAR(160) NOT NULL DEFAULT '';
ALTER TABLE crm_call_sessions ADD COLUMN referrer VARCHAR(200) NOT NULL DEFAULT '';
ALTER TABLE crm_call_sessions ADD COLUMN price_cents INT NULL;
ALTER TABLE crm_call_sessions ADD INDEX idx_crm_call_channel (workspace_id, project_id, channel, started_at);
ALTER TABLE crm_call_sessions ADD INDEX idx_crm_call_job (workspace_id, project_id, job_id);
