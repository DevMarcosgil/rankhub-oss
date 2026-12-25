-- 525 (Roofr parity, 2026-11-29, Marcos's order): AI Receptionist (RX-w7-01/02/03) + the building-footprint
-- imagery data source (RX-w7-14). Three additive tables:
--   field_receptionist_settings: one row per workspace+project — the wizard's answers (business name, hours,
--     services, greeting, voice, transfer number), the phone-number state (picked/bought number or a port
--     request), the plan/trial state, and the random webhook token the carrier URLs carry (the token is the
--     credential; the carrier signature is checked on top of it, exactly like crm_phone_numbers).
--   field_receptionist_calls: one row per answered call — recording reference, transcript, AI summary, the
--     caller number, and the lead it created (contact / opportunity / job), so the call log page is a plain read.
--   field_property_footprints: the footprint cache, one row per property per project — the structures found
--     for a geocoded point (label, ring, square feet, source), so an address is only ever fetched once.
-- Provider credentials are NOT stored here: telephony uses the sealed 'twilio' project connection
-- (project_connections, src/crm/phone/provider.js). Additive + idempotent.
CREATE TABLE IF NOT EXISTS field_receptionist_settings (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  business_name VARCHAR(160) NOT NULL DEFAULT '',
  hours JSON NULL,
  services JSON NULL,
  greeting VARCHAR(600) NOT NULL DEFAULT '',
  voice VARCHAR(40) NOT NULL DEFAULT 'Polly.Joanna',
  transfer_number VARCHAR(24) NOT NULL DEFAULT '',
  phone_number VARCHAR(24) NOT NULL DEFAULT '',
  phone_sid VARCHAR(64) NULL,
  port_number VARCHAR(24) NOT NULL DEFAULT '',
  port_status VARCHAR(24) NOT NULL DEFAULT '',
  plan_status VARCHAR(16) NOT NULL DEFAULT 'not_started',
  trial_started_at DATETIME(3) NULL,
  trial_ends_at DATETIME(3) NULL,
  webhook_token CHAR(32) NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_receptionist_scope (workspace_id, project_id),
  INDEX idx_receptionist_token (webhook_token)
);
CREATE TABLE IF NOT EXISTS field_receptionist_calls (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  provider VARCHAR(16) NOT NULL DEFAULT 'twilio',
  provider_call_sid VARCHAR(64) NOT NULL,
  from_number VARCHAR(24) NOT NULL DEFAULT '',
  to_number VARCHAR(24) NOT NULL DEFAULT '',
  status VARCHAR(24) NOT NULL DEFAULT 'in-progress',
  duration_sec INT NULL,
  recording_sid VARCHAR(64) NULL,
  recording_url VARCHAR(500) NULL,
  transcript MEDIUMTEXT NULL,
  summary TEXT NULL,
  contact_id BIGINT NULL,
  opportunity_id BIGINT NULL,
  job_id BIGINT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_receptionist_call (workspace_id, provider_call_sid),
  INDEX idx_receptionist_calls_scope (workspace_id, project_id, created_at)
);
CREATE TABLE IF NOT EXISTS field_property_footprints (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  address_key CHAR(64) NOT NULL,
  address VARCHAR(255) NOT NULL DEFAULT '',
  lat DECIMAL(10, 7) NOT NULL,
  lng DECIMAL(10, 7) NOT NULL,
  quadkey VARCHAR(24) NOT NULL DEFAULT '',
  source VARCHAR(16) NOT NULL DEFAULT '',
  structures JSON NULL,
  fetched_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_footprints_scope_key (workspace_id, project_id, address_key),
  INDEX idx_footprints_scope (workspace_id, project_id, fetched_at)
);
