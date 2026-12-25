-- resumable
-- GHL parity wave 2, lane 9 (2026-10-19): workflow builder administration. Additive and replay-safe: CREATE TABLE IF NOT
-- EXISTS and one ADD COLUMN per statement (the runner skips a column that already exists). No CHARACTER SET / COLLATE.
--   crm_workflow_folders         a named folder; restricted=1 limits it to its members (owners always see everything)
--   crm_workflow_folder_members  who may view / edit the workflows of a restricted folder
--   crm_workflows.deleted_at     Move to trash: the workflow leaves every list and stops enrolling, Restore brings it back
--   crm_workflows.autosaved_at   when the builder last saved the draft by itself (publishing is still a deliberate click)
--   crm_workflows.subject        contact (default) or company: what a run of this workflow acts on
--   crm_workflow_settings        per project: autosave, company workflows, error e-mails, AI helper on/off
--   crm_workflow_snapshots       a named copy of chosen workflows, applied to another project or exported as JSON
CREATE TABLE IF NOT EXISTS crm_workflow_folders (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  restricted TINYINT NOT NULL DEFAULT 0,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_wf_folder (project_id, name),
  INDEX idx_crm_wf_folder (workspace_id, project_id)
);

CREATE TABLE IF NOT EXISTS crm_workflow_folder_members (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  folder_id BIGINT NOT NULL,
  user_id INT NOT NULL,
  can_edit TINYINT NOT NULL DEFAULT 0,
  UNIQUE KEY uq_crm_wf_folder_member (folder_id, user_id),
  INDEX idx_crm_wf_folder_member (workspace_id, project_id, user_id)
);

ALTER TABLE crm_workflows ADD COLUMN deleted_at DATETIME NULL;
ALTER TABLE crm_workflows ADD COLUMN deleted_by INT NULL;
ALTER TABLE crm_workflows ADD COLUMN autosaved_at DATETIME(3) NULL;
ALTER TABLE crm_workflows ADD COLUMN subject VARCHAR(10) NOT NULL DEFAULT 'contact';

CREATE TABLE IF NOT EXISTS crm_workflow_settings (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  autosave TINYINT NOT NULL DEFAULT 1,
  company_workflows TINYINT NOT NULL DEFAULT 0,
  error_emails VARCHAR(500) NOT NULL DEFAULT '',
  ai_helper TINYINT NOT NULL DEFAULT 0,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_wf_settings (project_id)
);

CREATE TABLE IF NOT EXISTS crm_workflow_snapshots (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  note VARCHAR(500) NOT NULL DEFAULT '',
  payload LONGTEXT NOT NULL,
  workflow_count INT NOT NULL DEFAULT 0,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_wf_snapshots (workspace_id, project_id, id)
);
