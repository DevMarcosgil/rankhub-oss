-- Pack A (651): Jobber Lane — Online Booking, Client Hub (token-gated), Quote Follow-Up Sequences (draft-only)
-- Additive, idempotent MariaDB DDL.

CREATE TABLE IF NOT EXISTS pack_a_booking_configs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  public_slug VARCHAR(120) NOT NULL,
  is_enabled TINYINT(1) NOT NULL DEFAULT 0,
  headline VARCHAR(200) NULL,
  intro_copy TEXT NULL,
  service_options_json LONGTEXT NULL,
  availability_rules_json LONGTEXT NULL,
  contact_line VARCHAR(120) NOT NULL DEFAULT 'Insured · (555) 010-0100',
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_paj_booking_scope (workspace_id, project_id),
  UNIQUE KEY uq_paj_booking_slug (public_slug)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pack_a_booking_requests (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  customer_name VARCHAR(160) NOT NULL,
  customer_phone VARCHAR(40) NULL,
  customer_email VARCHAR(190) NULL,
  service_address VARCHAR(255) NULL,
  requested_service VARCHAR(160) NOT NULL,
  preferred_window VARCHAR(120) NULL,
  notes TEXT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'new',
  linked_job_id BIGINT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_paj_req_scope (workspace_id, project_id, status)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pack_a_client_hub_tokens (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  customer_id BIGINT UNSIGNED NOT NULL,
  token_hash CHAR(64) NOT NULL,
  scope_json TEXT NULL,
  expires_at DATETIME NULL,
  revoked_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_paj_hub_hash (token_hash),
  INDEX idx_paj_hub_scope (workspace_id, project_id, customer_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pack_a_quote_followup_sequences (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  name VARCHAR(160) NOT NULL,
  is_active TINYINT(1) NOT NULL DEFAULT 0,
  send_gate_flag VARCHAR(64) NOT NULL DEFAULT 'PACK_A_QUOTE_FOLLOWUP_SEND',
  steps_json LONGTEXT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_paj_qseq_scope (workspace_id, project_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pack_a_quote_followup_drafts (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  sequence_id BIGINT UNSIGNED NOT NULL,
  quote_id BIGINT UNSIGNED NOT NULL,
  step_index INT UNSIGNED NOT NULL DEFAULT 0,
  channel VARCHAR(24) NOT NULL DEFAULT 'email',
  subject VARCHAR(200) NULL,
  body_text LONGTEXT NOT NULL,
  scheduled_for DATETIME NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'draft',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_paj_qdraft_scope (workspace_id, project_id, status)
) ENGINE=InnoDB;
