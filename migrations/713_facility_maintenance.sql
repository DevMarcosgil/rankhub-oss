-- 713 (renumbered from PR #774 590 on the Dec 9 reconciliation): Facility Maintenance Pack (Beattyville KH pilot).
-- (a) field_maintenance_rules: one row per task card per facility project. The worker's spawner turns a due rule
--     into a job created from the rule's job template, assigned to the rule's volunteer. Frequencies are the
--     program's own: monthly / quarterly / semi-annual / yearly, expressed as the set of due months (1-12).
-- (b) field_jobs.reported_from_job_id: a job created from a volunteer's report on another job (the escalation
--     lane) points back at the program job it came from.
-- (c) field_facility_pages: the public Maintenance Log page per facility project (slug + access-key hash).
-- (d) field_facility_assets: the facility's equipment register (Facility Operations Manual data: equipment,
--     model, serial, install date). Supply stock lives in field_stock_* (519); this table is equipment only.
CREATE TABLE IF NOT EXISTS field_maintenance_rules (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_template_id BIGINT NOT NULL,
  sf_code VARCHAR(12) NOT NULL DEFAULT '',
  title VARCHAR(160) NOT NULL DEFAULT '',
  frequency VARCHAR(16) NOT NULL DEFAULT 'yearly',
  due_months JSON NULL,
  assignee_user_id INT NULL,
  assignee_name VARCHAR(120) NOT NULL DEFAULT '',
  contact_id BIGINT NULL,
  active TINYINT NOT NULL DEFAULT 1,
  last_generated_period VARCHAR(7) NULL,
  last_generated_at DATETIME(3) NULL,
  last_job_id BIGINT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_fmr_scope (workspace_id, project_id, active),
  INDEX idx_fmr_template (job_template_id)
) ENGINE=InnoDB;
ALTER TABLE field_jobs ADD COLUMN IF NOT EXISTS reported_from_job_id BIGINT NULL;
CREATE TABLE IF NOT EXISTS field_facility_pages (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  slug VARCHAR(60) NOT NULL,
  elder_key_hash CHAR(64) NOT NULL DEFAULT '',
  volunteer_key_hash CHAR(64) NOT NULL DEFAULT '',
  enabled TINYINT NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_facility_slug (slug),
  UNIQUE KEY uq_facility_project (workspace_id, project_id)
) ENGINE=InnoDB;
CREATE TABLE IF NOT EXISTS field_facility_assets (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(160) NOT NULL,
  category VARCHAR(60) NOT NULL DEFAULT '',
  location VARCHAR(120) NOT NULL DEFAULT '',
  make VARCHAR(80) NOT NULL DEFAULT '',
  model VARCHAR(80) NOT NULL DEFAULT '',
  serial VARCHAR(80) NOT NULL DEFAULT '',
  installed_on DATE NULL,
  notes VARCHAR(500) NOT NULL DEFAULT '',
  active TINYINT NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_ffassets_scope (workspace_id, project_id, active)
) ENGINE=InnoDB;
