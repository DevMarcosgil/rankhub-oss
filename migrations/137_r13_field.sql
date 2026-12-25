-- resumable
-- 137_r13_field.sql (round 13, track 4: field ops, JobNimbus + Jobber parity, 2026-10-06). Additive only; MySQL 8 and
-- MariaDB 10.11 (no JSON casts, no generated columns). One ADD COLUMN / ADD INDEX per statement and CREATE TABLE IF NOT
-- EXISTS, so a replay after a crash is safe (the runner skips an existing column or index). Every table carries
-- workspace_id and project_id. Logic: src/field/plans.js, src/field/jobs-org.js (work types, cover, subcontractor,
-- record-ID templates), src/field/team.js (board visibility), src/field/import.js (mappings).
--
-- field_jobs.cover_photo_id (JN #17): the job's cover photo (a field_photos row of the same job). Shown on the board
--   card, the job header and, only when the photo is already in a live share link, the customer portal.
-- field_jobs.work_type (Roofr #7): one of the project's work types (field_work_types), '' = none. Board filter and a
--   Report Builder column.
-- field_jobs.subcontractor_member_id (JN #15): the subcontractor on the job, a field_crew_members row of kind 'sub'
--   (the work-order subcontractors). NULL = none.
-- field_job_id_templates (JN #18): per-project Job ID pattern for NEW jobs made in the app ({YY}, {YYYY}, {SEQ},
--   {SEQ:4}, {INITIALS}, {LAST}). Sheet-synced and imported Job IDs are kept as written; existing IDs never change.
-- field_workflow_groups (JN #5): a board (workflow) with rows here shows only to members of those user groups (owner
--   and admin always see it). No rows = everyone with jobs.view. The default workflow cannot be restricted.
-- field_import_mappings (JN #11, GHL #23): saved CSV column mappings per tab (header -> builtin column or custom field),
--   mapping kept as a JSON object in TEXT (parsed in src/field/import.js).
-- field_plans (Jobber recurring jobs, Roofr #10): a maintenance plan on one job (the customer's property) with an
--   RRULE (rrule.js, BSD-3, unmodified dependency) read as Eastern wall time from start_date + visit_time, generating
--   draft visits horizon_weeks ahead, optionally a draft work order per visit, and optionally draft CRM invoices on
--   their own RRULE (invoice_lines: JSON array in TEXT of {description, quantity, unit_price_cents}). Nothing is sent.
-- field_plan_visits: one row per plan occurrence, UNIQUE (plan_id, occurrence_date): the generator inserts with
--   INSERT IGNORE, so running it twice makes no duplicate and a skipped or moved occurrence is never regenerated.
--   moved_from = the generated start when the visit was moved (status unchanged).
-- field_plan_invoices: one row per invoice occurrence, UNIQUE (plan_id, occurrence_date), document_id = the draft
--   crm_documents invoice. approved_at / approved_by = a money.edit login approved the draft (it stays a draft).
ALTER TABLE field_jobs ADD COLUMN cover_photo_id BIGINT NULL;
ALTER TABLE field_jobs ADD COLUMN work_type VARCHAR(80) NOT NULL DEFAULT '';
ALTER TABLE field_jobs ADD COLUMN subcontractor_member_id BIGINT NULL;
ALTER TABLE field_jobs ADD INDEX idx_field_jobs_work_type (project_id, work_type);
ALTER TABLE field_jobs ADD INDEX idx_field_jobs_sub (subcontractor_member_id);
CREATE TABLE IF NOT EXISTS field_work_types (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  position INT NOT NULL DEFAULT 0,
  archived_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_work_types_name (workspace_id, project_id, name),
  KEY idx_field_work_types_scope (workspace_id, project_id, archived_at, position)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS field_job_id_templates (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  pattern VARCHAR(80) NOT NULL,
  updated_by INT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (project_id),
  KEY idx_field_job_id_templates_ws (workspace_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS field_workflow_groups (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  workflow_id BIGINT NOT NULL,
  group_id BIGINT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workflow_id, group_id),
  KEY idx_field_workflow_groups_scope (workspace_id, project_id),
  KEY idx_field_workflow_groups_group (group_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS field_import_mappings (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  tab VARCHAR(16) NOT NULL,
  name VARCHAR(80) NOT NULL,
  mapping TEXT NOT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_import_mappings_name (workspace_id, project_id, tab, name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS field_plans (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NOT NULL,
  contact_id BIGINT NULL,
  name VARCHAR(120) NOT NULL,
  rrule VARCHAR(500) NOT NULL,
  start_date DATE NOT NULL,
  visit_time CHAR(5) NOT NULL DEFAULT '09:00',
  duration_minutes INT NOT NULL DEFAULT 120,
  horizon_weeks INT NOT NULL DEFAULT 8,
  make_work_orders TINYINT NOT NULL DEFAULT 0,
  crew_id BIGINT NULL,
  instructions TEXT NULL,
  invoice_rrule VARCHAR(500) NULL,
  invoice_lines TEXT NULL,
  invoice_title VARCHAR(160) NOT NULL DEFAULT '',
  invoice_due_days INT NOT NULL DEFAULT 30,
  active TINYINT NOT NULL DEFAULT 1,
  revision INT NOT NULL DEFAULT 1,
  last_generated_at DATETIME(3) NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_field_plans_scope (workspace_id, project_id, active),
  KEY idx_field_plans_job (job_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS field_plan_visits (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  plan_id BIGINT NOT NULL,
  job_id BIGINT NOT NULL,
  occurrence_date DATE NOT NULL,
  start_at DATETIME NOT NULL,
  end_at DATETIME NOT NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'draft',
  work_order_id BIGINT NULL,
  moved_from DATETIME NULL,
  note VARCHAR(255) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_plan_visits_occ (plan_id, occurrence_date),
  KEY idx_field_plan_visits_time (workspace_id, project_id, start_at),
  KEY idx_field_plan_visits_job (job_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS field_plan_invoices (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  plan_id BIGINT NOT NULL,
  occurrence_date DATE NOT NULL,
  document_id BIGINT NULL,
  total_cents BIGINT NOT NULL DEFAULT 0,
  approved_at DATETIME(3) NULL,
  approved_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_plan_invoices_occ (plan_id, occurrence_date),
  KEY idx_field_plan_invoices_scope (workspace_id, project_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
