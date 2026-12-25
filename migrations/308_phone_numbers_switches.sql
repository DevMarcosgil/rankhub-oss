-- resumable
-- GHL parity lane 16 (2026-10-19), Phone System core. Additive; CREATE TABLE IF NOT EXISTS only. No ENGINE/CHARSET/COLLATE.
-- Nothing here talks to a carrier: the provider layer (src/crm/phone/) is off until CRM_TWILIO_ENABLED=1, the project has
-- a Twilio connection, and the workspace's own switch below is ON. Every switch defaults to 0.
--   crm_phone_switches   one row per workspace: sms_live / voice_live / whatsapp_live (all default OFF), sms_daily_cap
--   crm_phone_numbers    a number the project owns (bought, ported, or a verified existing one) and how its calls are handled.
--                        token = the secret in the provider's webhook URL (no phone number or name ever appears in a URL).
--                        route: forward | ring_user | ivr | voicemail | voice_ai   (voice_ai goes to lane 14's registered handler)
--   crm_number_pools     a group of tracking numbers for one traffic source (dynamic number insertion)
--   crm_phone_events     webhook idempotency: one row per provider event key, so a retried webhook is applied once
CREATE TABLE IF NOT EXISTS crm_phone_switches (
  workspace_id INT NOT NULL PRIMARY KEY,
  sms_live TINYINT NOT NULL DEFAULT 0,
  voice_live TINYINT NOT NULL DEFAULT 0,
  whatsapp_live TINYINT NOT NULL DEFAULT 0,
  sms_daily_cap INT NOT NULL DEFAULT 200,
  updated_by INT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
);

CREATE TABLE IF NOT EXISTS crm_phone_numbers (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  e164 VARCHAR(20) NOT NULL,
  label VARCHAR(80) NOT NULL DEFAULT '',
  provider VARCHAR(16) NOT NULL DEFAULT 'twilio',
  provider_sid VARCHAR(64) NULL,
  token CHAR(32) NOT NULL,
  kind VARCHAR(12) NOT NULL DEFAULT 'local',
  source VARCHAR(12) NOT NULL DEFAULT 'manual',
  capabilities VARCHAR(40) NOT NULL DEFAULT 'sms,mms,voice',
  status VARCHAR(12) NOT NULL DEFAULT 'active',
  tracking_source VARCHAR(40) NOT NULL DEFAULT '',
  pool_id BIGINT NULL,
  route VARCHAR(12) NOT NULL DEFAULT 'forward',
  forward_to VARCHAR(20) NOT NULL DEFAULT '',
  forward_ring_seconds INT NOT NULL DEFAULT 20,
  whisper VARCHAR(200) NOT NULL DEFAULT '',
  record_calls TINYINT NOT NULL DEFAULT 0,
  recording_notice VARCHAR(300) NOT NULL DEFAULT '',
  voicemail_enabled TINYINT NOT NULL DEFAULT 1,
  voicemail_greeting VARCHAR(500) NOT NULL DEFAULT '',
  ivr_id BIGINT NULL,
  missed_call_textback TINYINT NOT NULL DEFAULT 0,
  textback_body VARCHAR(320) NOT NULL DEFAULT '',
  caller_id_verified TINYINT NOT NULL DEFAULT 0,
  cnam VARCHAR(15) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_phone_token (token),
  UNIQUE KEY uq_crm_phone_e164 (workspace_id, project_id, e164),
  INDEX idx_crm_phone_pool (workspace_id, project_id, pool_id)
);

CREATE TABLE IF NOT EXISTS crm_number_pools (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  tracking_source VARCHAR(40) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_number_pool (workspace_id, project_id, name)
);

CREATE TABLE IF NOT EXISTS crm_phone_events (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  event_key VARCHAR(120) NOT NULL,
  kind VARCHAR(24) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_phone_event (workspace_id, event_key)
);
