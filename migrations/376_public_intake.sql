-- resumable
-- Public website intake (POST /api/public/intake). New tables only.
-- public_intake_nonces holds site, nonce and a body hash until the skew window passes. No payload is stored.
-- public_intake_leads is the idempotency row and the consent evidence. A dry run stores the key and hash only.
-- Consent evidence is kept until consent_retain_until (five years from the inquiry). The row has no raw IP.
-- brand_route stays null: this receiver does not send a lead to a different brand.
CREATE TABLE IF NOT EXISTS public_intake_nonces (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  site VARCHAR(191) NOT NULL,
  nonce VARCHAR(64) NOT NULL,
  body_hash CHAR(64) NOT NULL,
  expires_at DATETIME(3) NOT NULL,
  UNIQUE KEY uq_public_intake_nonce (site, nonce),
  INDEX idx_public_intake_nonce_exp (expires_at)
);

CREATE TABLE IF NOT EXISTS public_intake_leads (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NULL,
  project_id INT NULL,
  idempotency_key VARCHAR(80) NOT NULL,
  body_hash CHAR(64) NOT NULL,
  public_lead_id VARCHAR(40) NOT NULL,
  site VARCHAR(191) NOT NULL,
  site_key VARCHAR(64) NOT NULL DEFAULT '',
  brand VARCHAR(64) NOT NULL DEFAULT '',
  vertical VARCHAR(16) NOT NULL DEFAULT '',
  contact_id BIGINT NULL,
  opportunity_id BIGINT NULL,
  dry_run TINYINT NOT NULL DEFAULT 0,
  sms_consent TINYINT NULL,
  consent_basis VARCHAR(40) NULL,
  consent_version VARCHAR(120) NULL,
  consent_text VARCHAR(2000) NULL,
  consent_timestamp DATETIME(3) NULL,
  consent_url VARCHAR(500) NULL,
  consent_source VARCHAR(240) NULL,
  entity_named VARCHAR(191) NULL,
  channel_scope VARCHAR(80) NULL,
  channel_note VARCHAR(80) NULL,
  ip_hash CHAR(64) NULL,
  user_agent_hash CHAR(64) NULL,
  form_id VARCHAR(40) NULL,
  form_plugin VARCHAR(40) NULL,
  ga4_form_id VARCHAR(80) NULL,
  inquiry_at DATETIME(3) NULL,
  ebr_inquiry_expires_on DATE NULL,
  consent_retain_until DATE NULL,
  internal_dnc_status VARCHAR(20) NULL,
  recipient_tz VARCHAR(64) NULL,
  recipient_tz_source VARCHAR(24) NULL,
  exception_covers VARCHAR(191) NULL,
  attribution TEXT NULL,
  trap VARCHAR(40) NULL,
  brand_route VARCHAR(64) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_public_intake_idem (idempotency_key),
  INDEX idx_public_intake_leads (workspace_id, project_id, id)
);
