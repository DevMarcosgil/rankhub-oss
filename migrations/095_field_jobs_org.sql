-- resumable
-- Projects organization for the Jobs lane (2026-10-04): the CompanyCam "Projects" rows, where a project is a job
-- (field_jobs). Labels (colored tags on a job), groups (a saved set of jobs: manual members, or a smart group whose
-- rules are evaluated at read time), job templates (defaults a new job starts from), custom fields (per-project
-- fields with one value per job), starring, trash (deleted_at; a job in the trash is hidden from every list by
-- default and restorable; permanent delete is owner-only and only from the trash) and merging (the merged job's lines
-- move to the survivor, which is recorded in merged_into_id; the merged job goes to the trash). lat/lng already exist
-- on field_jobs (079); geocoded_at records the last geocode attempt so a miss is not retried on every page view.
-- Every statement is CREATE TABLE IF NOT EXISTS or one ADD COLUMN / ADD INDEX; the runner skips a column or index
-- that already exists, so replaying from the top is safe.
CREATE TABLE IF NOT EXISTS field_job_labels (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(60) NOT NULL,
  color CHAR(7) NOT NULL DEFAULT '#6b7280',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_job_labels_name (project_id, name),
  INDEX idx_field_job_labels_scope (workspace_id, project_id)
);
CREATE TABLE IF NOT EXISTS field_job_label_links (
  job_id BIGINT NOT NULL,
  label_id BIGINT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (job_id, label_id),
  INDEX idx_field_job_label_links_label (label_id)
);
CREATE TABLE IF NOT EXISTS field_job_groups (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  kind ENUM('manual','smart') NOT NULL DEFAULT 'manual',
  rules JSON NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_field_job_groups_scope (workspace_id, project_id)
);
CREATE TABLE IF NOT EXISTS field_job_group_links (
  group_id BIGINT NOT NULL,
  job_id BIGINT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (group_id, job_id),
  INDEX idx_field_job_group_links_job (job_id)
);
CREATE TABLE IF NOT EXISTS field_job_templates (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  defaults JSON NOT NULL,
  archived_at DATETIME NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_field_job_templates_scope (workspace_id, project_id, archived_at)
);
CREATE TABLE IF NOT EXISTS field_job_custom_fields (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  kind ENUM('text','number','date','select','checkbox') NOT NULL DEFAULT 'text',
  options JSON NULL,
  position INT NOT NULL DEFAULT 0,
  show_on_card TINYINT(1) NOT NULL DEFAULT 0,
  archived_at DATETIME NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_job_custom_fields_scope (workspace_id, project_id, archived_at, position)
);
CREATE TABLE IF NOT EXISTS field_job_custom_values (
  job_id BIGINT NOT NULL,
  field_id BIGINT NOT NULL,
  value TEXT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (job_id, field_id),
  INDEX idx_field_job_custom_values_field (field_id)
);
ALTER TABLE field_jobs ADD COLUMN starred TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE field_jobs ADD COLUMN deleted_at DATETIME NULL;
ALTER TABLE field_jobs ADD COLUMN merged_into_id BIGINT NULL;
ALTER TABLE field_jobs ADD COLUMN lat DECIMAL(9,6) NULL;
ALTER TABLE field_jobs ADD COLUMN lng DECIMAL(9,6) NULL;
ALTER TABLE field_jobs ADD COLUMN geocoded_at DATETIME NULL;
ALTER TABLE field_jobs ADD INDEX idx_field_jobs_trash (project_id, deleted_at);
