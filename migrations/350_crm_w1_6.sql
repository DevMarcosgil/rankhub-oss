-- resumable
-- GoHighLevel parity W1.6 (team and account control, forms, record activity and workflows, account settings). Additive and replay-safe:
-- new columns and new tables only, no existing row is rewritten.
--   login_as_sessions        one row per "log in as another user" (owner or admin acting as a lower role); the session cookie names its id,
--                            so ending it here ends it everywhere, and the row is the time limit and the audit of who acted as whom
--   support_access_grants    an owner or admin lets one configured support login into the workspace for a set time; off until a row exists
--   crm_activity_assoc_rules default activity associations: a new task, note or appointment is attached to the contact's company or records
--   crm_activity_links       the tasks attached that way (notes and appointments use their existing company / record columns)
--   crm_object_types.template_key     the ready-made template a record type was created from
--   crm_workflow_events/runs.record_id a workflow can start on a custom record (record created / changed)
--   is_sample                 flagged sample records in a normal workspace, removable in one click
--   workspace_profile.*       authorized representative, registration, regions, niche
--   user_email_signatures     a person's own email signature and when it is appended
--   app_feedback              in-app feedback and bug reports with a screenshot (kept in our own database only)
--   crm_brand_voice.sample_*  a pasted writing sample and its address, kept with the brand voice
--   audit_exports             the audit log files that were exported (who, when, filters, the file)
CREATE TABLE IF NOT EXISTS login_as_sessions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  actor_id INT NOT NULL,
  target_id INT NOT NULL,
  started_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  expires_at DATETIME(3) NOT NULL,
  ended_at DATETIME(3) NULL,
  ended_reason VARCHAR(30) NULL,
  INDEX idx_login_as_ws (workspace_id, id),
  INDEX idx_login_as_actor (actor_id, ended_at)
);

CREATE TABLE IF NOT EXISTS support_access_grants (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  grantee_user_id INT NOT NULL,
  level VARCHAR(10) NOT NULL DEFAULT 'viewer',
  granted_by INT NOT NULL,
  reason VARCHAR(200) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  expires_at DATETIME(3) NOT NULL,
  revoked_at DATETIME(3) NULL,
  revoked_by INT NULL,
  INDEX idx_support_grants_ws (workspace_id, id),
  INDEX idx_support_grants_user (grantee_user_id, workspace_id, revoked_at, expires_at)
);

CREATE TABLE IF NOT EXISTS crm_activity_assoc_rules (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  kind VARCHAR(12) NOT NULL,
  target_kind VARCHAR(10) NOT NULL,
  type_id BIGINT NOT NULL DEFAULT 0,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_activity_rule (project_id, kind, target_kind, type_id),
  INDEX idx_crm_activity_rules (workspace_id, project_id)
);

CREATE TABLE IF NOT EXISTS crm_activity_links (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  kind VARCHAR(12) NOT NULL,
  activity_id BIGINT NOT NULL,
  target_kind VARCHAR(10) NOT NULL,
  target_id BIGINT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_activity_link (kind, activity_id, target_kind, target_id),
  INDEX idx_crm_activity_links (workspace_id, project_id, target_kind, target_id)
);

ALTER TABLE crm_object_types ADD COLUMN template_key VARCHAR(40) NULL;
ALTER TABLE crm_workflow_events ADD COLUMN record_id BIGINT NULL;
ALTER TABLE crm_workflow_runs ADD COLUMN record_id BIGINT NULL;

ALTER TABLE crm_contacts ADD COLUMN is_sample TINYINT NOT NULL DEFAULT 0;
ALTER TABLE crm_companies ADD COLUMN is_sample TINYINT NOT NULL DEFAULT 0;
ALTER TABLE crm_opportunities ADD COLUMN is_sample TINYINT NOT NULL DEFAULT 0;
ALTER TABLE crm_tasks ADD COLUMN is_sample TINYINT NOT NULL DEFAULT 0;

ALTER TABLE workspace_profile ADD COLUMN rep_name VARCHAR(160) NULL;
ALTER TABLE workspace_profile ADD COLUMN rep_title VARCHAR(120) NULL;
ALTER TABLE workspace_profile ADD COLUMN rep_email VARCHAR(191) NULL;
ALTER TABLE workspace_profile ADD COLUMN rep_phone VARCHAR(40) NULL;
ALTER TABLE workspace_profile ADD COLUMN registration_type VARCHAR(60) NULL;
ALTER TABLE workspace_profile ADD COLUMN registration_number VARCHAR(80) NULL;
ALTER TABLE workspace_profile ADD COLUMN regions VARCHAR(500) NULL;
ALTER TABLE workspace_profile ADD COLUMN niche VARCHAR(120) NULL;
ALTER TABLE workspace_profile ADD COLUMN branded_domain VARCHAR(190) NULL;

CREATE TABLE IF NOT EXISTS user_email_signatures (
  user_id INT NOT NULL PRIMARY KEY,
  workspace_id INT NOT NULL,
  body TEXT NOT NULL,
  mode VARCHAR(10) NOT NULL DEFAULT 'all',
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_user_signatures_ws (workspace_id)
);

CREATE TABLE IF NOT EXISTS app_feedback (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  user_id INT NOT NULL,
  kind VARCHAR(10) NOT NULL DEFAULT 'bug',
  message TEXT NOT NULL,
  page_url VARCHAR(500) NOT NULL DEFAULT '',
  user_agent VARCHAR(300) NOT NULL DEFAULT '',
  screenshot MEDIUMBLOB NULL,
  screenshot_type VARCHAR(20) NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'new',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_app_feedback_ws (workspace_id, id)
);

ALTER TABLE crm_brand_voice ADD COLUMN sample_text TEXT NULL;
ALTER TABLE crm_brand_voice ADD COLUMN sample_url VARCHAR(500) NULL;

CREATE TABLE IF NOT EXISTS audit_exports (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  created_by INT NULL,
  filters VARCHAR(500) NOT NULL DEFAULT '',
  row_count INT NOT NULL DEFAULT 0,
  filename VARCHAR(120) NOT NULL,
  csv MEDIUMTEXT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_audit_exports_ws (workspace_id, id)
);
