-- resumable
-- GHL parity lane 16, carrier registration status. Additive. No ENGINE/CHARSET/COLLATE. One ADD COLUMN per statement.
--   crm_phone_registrations  one row per (project, kind, ref): the STATUS of a registration that happens at the carrier
--     (a2p_brand, a2p_campaign, cnam, shaken_stir, voice_integrity, caller_id, regulatory_bundle, uk_kyc, port_in).
--     RankHub records the status the provider reports, or the one an owner types in for a manual step; it never
--     invents one. ref = the phone number id for per-number kinds, empty otherwise. details is a small JSON object.
--   crm_messages.media_urls   JSON list of media URLs on an MMS or WhatsApp message (provider-hosted; no bytes stored here)
--   crm_messages.segments     SMS segment count the provider reported (0 = unknown)
CREATE TABLE IF NOT EXISTS crm_phone_registrations (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  kind VARCHAR(24) NOT NULL,
  ref VARCHAR(20) NOT NULL DEFAULT '',
  status VARCHAR(16) NOT NULL DEFAULT 'not_started',
  provider_sid VARCHAR(64) NULL,
  details TEXT NULL,
  throughput_note VARCHAR(200) NOT NULL DEFAULT '',
  last_error VARCHAR(255) NOT NULL DEFAULT '',
  last_checked_at DATETIME(3) NULL,
  updated_by INT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_phone_reg (workspace_id, project_id, kind, ref)
);
ALTER TABLE crm_messages ADD COLUMN media_urls TEXT NULL;
ALTER TABLE crm_messages ADD COLUMN segments INT NOT NULL DEFAULT 0;
