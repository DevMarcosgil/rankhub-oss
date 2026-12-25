-- resumable
-- GoHighLevel parity W2.2 (email sending providers, unsubscribe and resubscribe, sequences, folders, template sharing, chat widget files).
-- Additive and replay-safe: new tables and new columns with defaults; no existing row is rewritten.
--   crm_email_providers         a workspace's own sending providers (custom SMTP, or Mailgun behind CRM_MAILGUN), tried in priority order (GHL-783/784/785)
--   crm_workspace_settings      + unsub_mode (one_step | two_step | preference), unsub_text, unsub_redirect (GHL-794)
--   crm_email_health            + reverify_days / last_reverify_at: the scheduled address re-check (D-A2-114)
--   crm_email_folders           nested folders for templates, campaigns and sequences (D-A2-117)
--   crm_email_templates / crm_campaigns / crm_sequences   + folder_id
--   crm_sequences / crm_sequence_enrollments   plain-text sequences that stop when the contact replies (D-A2-047)
--   crm_messages                + sequence_id (which sequence sent it, so it carries the unsubscribe line)
--   crm_template_shares         a link that lets another account copy a template (D-A2-118)
CREATE TABLE IF NOT EXISTS crm_email_providers (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  kind VARCHAR(10) NOT NULL,
  label VARCHAR(60) NOT NULL,
  host VARCHAR(253) NOT NULL DEFAULT '',
  port INT NOT NULL DEFAULT 587,
  username VARCHAR(254) NOT NULL DEFAULT '',
  domain VARCHAR(253) NOT NULL DEFAULT '',
  region VARCHAR(2) NOT NULL DEFAULT 'us',
  from_email VARCHAR(254) NOT NULL DEFAULT '',
  secret TEXT NULL,
  priority INT NOT NULL DEFAULT 1,
  enabled TINYINT NOT NULL DEFAULT 1,
  status VARCHAR(10) NOT NULL DEFAULT 'untested',
  last_error VARCHAR(255) NOT NULL DEFAULT '',
  last_tested_at DATETIME NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_email_providers (workspace_id, enabled, priority, id)
);

ALTER TABLE crm_workspace_settings ADD COLUMN unsub_mode VARCHAR(12) NOT NULL DEFAULT 'two_step';
ALTER TABLE crm_workspace_settings ADD COLUMN unsub_text VARCHAR(500) NOT NULL DEFAULT '';
ALTER TABLE crm_workspace_settings ADD COLUMN unsub_redirect VARCHAR(500) NOT NULL DEFAULT '';

ALTER TABLE crm_email_health ADD COLUMN reverify_days INT NOT NULL DEFAULT 0;
ALTER TABLE crm_email_health ADD COLUMN last_reverify_at DATETIME NULL;

CREATE TABLE IF NOT EXISTS crm_email_folders (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  kind VARCHAR(10) NOT NULL,
  parent_id BIGINT NULL,
  name VARCHAR(80) NOT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_email_folder (project_id, kind, parent_id, name),
  INDEX idx_crm_email_folders (workspace_id, project_id, kind)
);
ALTER TABLE crm_email_templates ADD COLUMN folder_id BIGINT NULL;
ALTER TABLE crm_campaigns ADD COLUMN folder_id BIGINT NULL;

CREATE TABLE IF NOT EXISTS crm_sequences (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  folder_id BIGINT NULL,
  name VARCHAR(120) NOT NULL,
  status VARCHAR(8) NOT NULL DEFAULT 'paused',
  stop_on_reply TINYINT NOT NULL DEFAULT 1,
  steps MEDIUMTEXT NOT NULL,
  revision INT NOT NULL DEFAULT 1,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_sequences (workspace_id, project_id, id)
);

CREATE TABLE IF NOT EXISTS crm_sequence_enrollments (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  sequence_id BIGINT NOT NULL,
  contact_id BIGINT NOT NULL,
  step_index INT NOT NULL DEFAULT 0,
  state VARCHAR(8) NOT NULL DEFAULT 'active',
  stop_reason VARCHAR(120) NOT NULL DEFAULT '',
  next_at DATETIME NULL,
  enrolled_by INT NULL,
  enrolled_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  ended_at DATETIME NULL,
  active_key VARCHAR(40) NULL,
  UNIQUE KEY uq_crm_sequence_one_active (workspace_id, contact_id, active_key),
  INDEX idx_crm_seq_due (state, next_at),
  INDEX idx_crm_seq_enr (workspace_id, project_id, sequence_id)
);

ALTER TABLE crm_messages ADD COLUMN sequence_id BIGINT NULL;

CREATE TABLE IF NOT EXISTS crm_template_shares (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  template_id BIGINT NOT NULL,
  token CHAR(32) NOT NULL,
  expires_at DATETIME NOT NULL,
  revoked_at DATETIME NULL,
  uses INT NOT NULL DEFAULT 0,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_template_share (token),
  INDEX idx_crm_template_shares (workspace_id, project_id, template_id)
);
