-- 533 (GHL parity Wave 3, Batch R2 — W1.4/W1.7/W2.1/W2.4/W2.5/W3.1/W3.2/W3.3/W3.4 remainders, 2026-11-30): the storage the Batch R2 rows need.
-- Everything additive + idempotent; no existing column is changed and no row is rewritten. Every new feature reads
-- these only behind its own default-off CRM_* flag, so applying this migration alone changes no behaviour.
--   crm_user_mailboxes.auth_type      D-A2-020 (a mailbox read by an app password, or by a Google/Microsoft OAuth
--                                     sign-in whose tokens are sealed in the same secret column; 'password' = as before).
--   crm_hubspot_connections           D-A1-159 (one live HubSpot connection per project: the private-app token is
--                                     sealed at rest and never returned; the pull runs through the file-import pipeline).
--   crm_custom_value_texts            D-A1-101 (a custom value's text in another language, used by outbound messages
--                                     for a contact of that language; the base value in crm_custom_values is unchanged).
--   crm_rental_listings.rate_unit     D-A2-099 (night, hour, week or month; 'night' = exactly as before).
--   crm_rental_listings.variants      D-A2-094 (named variants of a listing, each with its own unit count and price
--                                     change, as a JSON list; NULL = no variants, exactly as before).
--   crm_rental_listings.ics_url etc.  D-A2-098 (the https .ics address a listing's blocked nights are fetched from on
--                                     a schedule; '' = nothing fetched, exactly as before).
--   crm_rental_bookings.variant_*     D-A2-094 (the variant a stay picked; NULL/'' = none).
--   crm_rental_bookings.start/end_time D-A2-099 (an hourly stay's times of day, 'HH:MM'; '' for day-based stays).
--   crm_booking_pay_rules.pay_later / keep_card / no_show_fee_cents
--                                     D-A2-025 (offer Klarna/Affirm on this calendar's paid bookings) and D-A2-026
--                                     (keep a card on file at booking; the no-show fee it may be charged, in cents).
--   crm_booking_payments.pay_*_ref    D-A2-026 (the processor customer / saved-card references of a booking that kept
--                                     a card, copied at settle time; NULL = no card on file).
--   crm_booking_payments.no_show_document_id  D-A2-026 (the invoice a no-show charge made; NULL = never charged).
--   crm_calendars.page_head/body_code D-A2-048 (tracking scripts and custom code the owner puts on their own public
--                                     booking page; NULL = nothing added, exactly as before).
--   ad_lead_form_maps.booking_calendar_id  D-A2-105 (a lead form whose leads get that calendar's booking link; NULL = none).
ALTER TABLE crm_user_mailboxes ADD COLUMN IF NOT EXISTS auth_type VARCHAR(16) NOT NULL DEFAULT 'password';
CREATE TABLE IF NOT EXISTS crm_hubspot_connections (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  portal_label VARCHAR(190) NOT NULL DEFAULT '',
  secret TEXT NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'ok',
  last_error VARCHAR(300) NOT NULL DEFAULT '',
  last_run_json TEXT NULL,
  updated_by BIGINT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_hubspot_conn (workspace_id, project_id)
);
CREATE TABLE IF NOT EXISTS crm_custom_value_texts (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  value_key VARCHAR(120) NOT NULL,
  lang VARCHAR(8) NOT NULL,
  value_text TEXT NOT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_custom_value_text (workspace_id, project_id, value_key, lang),
  INDEX idx_crm_custom_value_text (workspace_id, project_id, value_key)
);
ALTER TABLE crm_rental_listings ADD COLUMN IF NOT EXISTS rate_unit VARCHAR(8) NOT NULL DEFAULT 'night';
ALTER TABLE crm_rental_listings ADD COLUMN IF NOT EXISTS variants JSON NULL;
ALTER TABLE crm_rental_listings ADD COLUMN IF NOT EXISTS ics_url VARCHAR(500) NOT NULL DEFAULT '';
ALTER TABLE crm_rental_listings ADD COLUMN IF NOT EXISTS ics_last_sync_at DATETIME(3) NULL;
ALTER TABLE crm_rental_listings ADD COLUMN IF NOT EXISTS ics_last_error VARCHAR(300) NOT NULL DEFAULT '';
ALTER TABLE crm_rental_bookings ADD COLUMN IF NOT EXISTS variant_id VARCHAR(40) NULL;
ALTER TABLE crm_rental_bookings ADD COLUMN IF NOT EXISTS variant_name VARCHAR(80) NOT NULL DEFAULT '';
ALTER TABLE crm_rental_bookings ADD COLUMN IF NOT EXISTS start_time VARCHAR(5) NOT NULL DEFAULT '';
ALTER TABLE crm_rental_bookings ADD COLUMN IF NOT EXISTS end_time VARCHAR(5) NOT NULL DEFAULT '';
ALTER TABLE crm_booking_pay_rules ADD COLUMN IF NOT EXISTS pay_later TINYINT NOT NULL DEFAULT 0;
ALTER TABLE crm_booking_pay_rules ADD COLUMN IF NOT EXISTS keep_card TINYINT NOT NULL DEFAULT 0;
ALTER TABLE crm_booking_pay_rules ADD COLUMN IF NOT EXISTS no_show_fee_cents BIGINT NOT NULL DEFAULT 0;
ALTER TABLE crm_booking_payments ADD COLUMN IF NOT EXISTS pay_customer_ref VARCHAR(80) NULL;
ALTER TABLE crm_booking_payments ADD COLUMN IF NOT EXISTS pay_method_ref VARCHAR(80) NULL;
ALTER TABLE crm_booking_payments ADD COLUMN IF NOT EXISTS no_show_document_id BIGINT NULL;
ALTER TABLE crm_calendars ADD COLUMN IF NOT EXISTS page_head_code TEXT NULL;
ALTER TABLE crm_calendars ADD COLUMN IF NOT EXISTS page_body_code TEXT NULL;
ALTER TABLE ad_lead_form_maps ADD COLUMN IF NOT EXISTS booking_calendar_id BIGINT NULL;
--   crm_rental_notices.wa_template   D-A2-041 (an approved WhatsApp template a rental notice may name, used when the
--                                     24-hour window is closed; '' = none, exactly as before).
ALTER TABLE crm_rental_notices ADD COLUMN IF NOT EXISTS wa_template VARCHAR(120) NOT NULL DEFAULT '';
