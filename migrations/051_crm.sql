-- Native CRM (ported from the ghl-clone starter, SQLite 001-core + 005-crm). Every row carries
-- workspace_id AND project_id; handlers filter on both. No row is reachable by id alone.
CREATE TABLE IF NOT EXISTS crm_contacts (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(160) NOT NULL,
  email VARCHAR(254) NULL,
  phone VARCHAR(40) NOT NULL DEFAULT '',
  company VARCHAR(160) NOT NULL DEFAULT '',
  source VARCHAR(40) NOT NULL DEFAULT 'manual',
  archived_at DATETIME NULL,
  revision INT NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_contact_email (project_id, email),
  INDEX idx_crm_contacts_scope (workspace_id, project_id, created_at)
);

CREATE TABLE IF NOT EXISTS crm_contact_tags (
  workspace_id INT NOT NULL,
  contact_id BIGINT NOT NULL,
  tag VARCHAR(50) NOT NULL,
  PRIMARY KEY (contact_id, tag),
  INDEX idx_crm_tags (workspace_id, tag)
);

CREATE TABLE IF NOT EXISTS crm_notes (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  contact_id BIGINT NOT NULL,
  body TEXT NOT NULL,
  actor_id INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_notes (workspace_id, contact_id, id)
);

CREATE TABLE IF NOT EXISTS crm_pipelines (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_pipelines (workspace_id, project_id, id)
);

CREATE TABLE IF NOT EXISTS crm_stages (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  pipeline_id BIGINT NOT NULL,
  name VARCHAR(80) NOT NULL,
  position INT NOT NULL DEFAULT 0,
  kind VARCHAR(8) NOT NULL DEFAULT 'open',
  INDEX idx_crm_stages (workspace_id, pipeline_id, position)
);

CREATE TABLE IF NOT EXISTS crm_opportunities (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  contact_id BIGINT NOT NULL,
  stage_id BIGINT NOT NULL,
  title VARCHAR(160) NOT NULL,
  amount_cents BIGINT NOT NULL DEFAULT 0,
  assignee_id INT NULL,
  archived_at DATETIME NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_opps (workspace_id, project_id, created_at),
  INDEX idx_crm_opps_stage (stage_id)
);

CREATE TABLE IF NOT EXISTS crm_tasks (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  contact_id BIGINT NOT NULL,
  title VARCHAR(160) NOT NULL,
  due_at DATETIME NULL,
  completed_at DATETIME NULL,
  reminded_at DATETIME NULL,
  assignee_id INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_tasks (workspace_id, project_id, completed_at, due_at)
);

CREATE TABLE IF NOT EXISTS crm_forms (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  token CHAR(64) NOT NULL UNIQUE,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  title VARCHAR(160) NOT NULL,
  stage_id BIGINT NOT NULL,
  active TINYINT NOT NULL DEFAULT 1,
  fields JSON NULL,
  locale VARCHAR(8) NOT NULL DEFAULT 'en',
  thank_you VARCHAR(500) NOT NULL DEFAULT 'Thank you. Your request has been received.',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_forms (workspace_id, project_id)
);

CREATE TABLE IF NOT EXISTS crm_submissions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  form_id BIGINT NOT NULL,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  request_key CHAR(36) NOT NULL,
  payload_hash CHAR(64) NOT NULL,
  contact_id BIGINT NOT NULL,
  opportunity_id BIGINT NOT NULL,
  answers JSON NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_submission_key (form_id, request_key),
  INDEX idx_crm_submissions (workspace_id, project_id, created_at)
);

CREATE TABLE IF NOT EXISTS crm_import_batches (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  created_by INT NOT NULL,
  rows_json LONGTEXT NOT NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'preview',
  result_json TEXT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_imports (workspace_id, project_id)
);

CREATE TABLE IF NOT EXISTS crm_activity (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  actor_id INT NULL,
  action VARCHAR(40) NOT NULL,
  entity_id BIGINT NULL,
  detail VARCHAR(500) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_activity (workspace_id, project_id, id)
);
