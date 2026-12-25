-- resumable
-- 136_r13_crm.sql (round 13, track 3: CRM / GoHighLevel marketing, 2026-10-06). MariaDB 10.11 and MySQL 8.
-- Replay-safe: one ADD COLUMN / ADD INDEX per statement (the runner skips one already applied) and CREATE TABLE IF NOT
-- EXISTS. Every new table is workspace + project scoped (project purge finds it by project_id); none names a field job.
--   BQ-19    crm_messages.body_html: the campaign email rendered from its blocks for that contact (links already point at
--            /k/<click_token>/<n>); link_urls: the JSON list of the real addresses, the ONLY places /k/ redirects to;
--            click_token: 32 hex, one per drafted campaign message. Sending stays off: these are drafts.
--   GHL #45  crm_email_templates.category (the table itself is from 131).
--   GHL #5   crm_manual_actions: the per-user Manual Actions queue a workflow "Manual action" step fills (call, SMS or
--            email to-do with a script and a due time). Done / Skip only; nothing is dialled or sent.
--   GHL #31  crm_contract_templates (merge-field bodies) and crm_contracts (the frozen text, the sha256 of the contract
--            PDF the signer saw, the signature and the audit facts: signer, sha256 of the IP, user agent, timestamps).
ALTER TABLE crm_email_templates ADD COLUMN category VARCHAR(40) NOT NULL DEFAULT '';
ALTER TABLE crm_messages ADD COLUMN body_html MEDIUMTEXT NULL;
ALTER TABLE crm_messages ADD COLUMN link_urls TEXT NULL;
ALTER TABLE crm_messages ADD COLUMN click_token CHAR(32) NULL;
ALTER TABLE crm_messages ADD UNIQUE INDEX uq_crm_messages_click_token (click_token);

CREATE TABLE IF NOT EXISTS crm_manual_actions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  contact_id BIGINT NOT NULL,
  workflow_id BIGINT NULL,
  run_id BIGINT NULL,
  step_id VARCHAR(40) NOT NULL DEFAULT '',
  kind VARCHAR(8) NOT NULL,
  assignee_id INT NULL,
  script VARCHAR(2000) NOT NULL DEFAULT '',
  due_at DATETIME(3) NOT NULL,
  status VARCHAR(8) NOT NULL DEFAULT 'open',
  done_by INT NULL,
  done_at DATETIME(3) NULL,
  outcome_note VARCHAR(500) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_manual_actions_queue (workspace_id, project_id, status, assignee_id, due_at),
  INDEX idx_crm_manual_actions_contact (workspace_id, contact_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS crm_contract_templates (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  category VARCHAR(40) NOT NULL DEFAULT '',
  body MEDIUMTEXT NOT NULL,
  archived_at DATETIME(3) NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_contract_templates (workspace_id, project_id, archived_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS crm_contracts (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  template_id BIGINT NULL,
  contact_id BIGINT NULL,
  title VARCHAR(200) NOT NULL,
  body MEDIUMTEXT NOT NULL,
  doc_sha256 CHAR(64) NOT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'draft',
  signer_name VARCHAR(120) NULL,
  signer_email VARCHAR(190) NULL,
  signer_ip_hash CHAR(64) NULL,
  signer_user_agent VARCHAR(255) NULL,
  signature_png MEDIUMBLOB NULL,
  signed_at DATETIME(3) NULL,
  voided_at DATETIME(3) NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_contracts (workspace_id, project_id, id),
  INDEX idx_crm_contracts_contact (workspace_id, contact_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
