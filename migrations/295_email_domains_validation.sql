-- resumable
-- GHL parity lane 12 (2026-10-19), LC Email equivalents: sending domains (DNS records to add and a check that reads DNS),
-- the warmup ramp for a new domain, and address validation results. Additive. Nothing here sends or buys anything.
--   crm_sending_domains    one row per domain mail is sent from. status pending | verified | failed. dkim_value is what the
--                          email provider showed for the selector (kept so the check can compare it). warmup_started_on
--                          starts the daily ramp (src/crm/email-rules.js WARMUP_PLANS); the ramp lowers the daily limit, never raises it.
--   crm_email_validations  the last check of one address: valid | risky | invalid | unknown, why, and a typo suggestion.
CREATE TABLE IF NOT EXISTS crm_sending_domains (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  domain VARCHAR(190) NOT NULL,
  tracking_host VARCHAR(190) NOT NULL DEFAULT '',
  dkim_selector VARCHAR(60) NOT NULL DEFAULT '',
  dkim_value VARCHAR(1000) NOT NULL DEFAULT '',
  dkim_kind VARCHAR(5) NOT NULL DEFAULT 'txt',
  spf_include VARCHAR(190) NOT NULL DEFAULT '',
  status VARCHAR(8) NOT NULL DEFAULT 'pending',
  check_json VARCHAR(3000) NOT NULL DEFAULT '',
  tracking_tls VARCHAR(8) NOT NULL DEFAULT '',
  checked_at DATETIME NULL,
  verified_at DATETIME NULL,
  warmup_plan VARCHAR(10) NOT NULL DEFAULT 'standard',
  warmup_started_on DATE NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_sending_domain (workspace_id, domain)
);
CREATE TABLE IF NOT EXISTS crm_email_validations (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  address VARCHAR(254) NOT NULL,
  result VARCHAR(8) NOT NULL,
  reason VARCHAR(160) NOT NULL DEFAULT '',
  suggestion VARCHAR(254) NOT NULL DEFAULT '',
  checked_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_email_validation (workspace_id, address),
  INDEX idx_crm_email_validation (workspace_id, result)
);
