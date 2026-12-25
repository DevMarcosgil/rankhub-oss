-- resumable
-- JobNimbus batch 1 (2026-10-04, MARCO66): custom statuses and workflows, board preferences, merged jobs, job
-- documents, workflow job enrollment and the geocoder. One ADD COLUMN / ADD INDEX per statement so the runner can
-- replay this file (an existing column or index is skipped); the data statements are guarded by their own WHERE.
--
-- field_workflows   a named status list per project (one per job type when wanted). job_type '' = any type.
--                   is_default marks the list a new job lands in when no type-specific one matches; hidden keeps it
--                   off the board selector; archived_at retires it (its jobs stay readable).
-- field_statuses    the columns of a workflow: key (slug), label (what field_jobs.status holds, 20 chars max so the
--                   existing column fits), color (hex, used inline), kind open | won | lost | done, sort order,
--                   allowed_roles JSON (hook only: a list of field role names allowed to move a job INTO this status;
--                   NULL = anyone; field_roles.id values from migration 096), journey_step (one of store.JOURNEY_STEPS, the
--                   customer-journey step the UX lane keys its CRM-stage sync on; required on a custom status),
--                   builtin (1 = one of the nine sheet statuses: never renamed or removed by the UI), hidden (the
--                   board hides the column; the status stays a valid move target), archived_at.
--                   The nine sheet statuses are seeded into a "Default" workflow per project on first read
--                   (src/field/boards.js ensureWorkflows), so existing jobs keep working unchanged.
-- field_jobs        status_changed_at (backfilled from updated_at: "days in status"), workflow_id (NULL = the
--                   project's default), merged_into_id (the survivor when this job was merged away) and
--                   geocoded_at. Peer migration 095 adds those two as well; the runner skips an existing column, so whichever runs first wins.
-- field_board_prefs per user per project: which fields a card shows and the user's saved named filters.
-- crm_documents     field_job_id: an estimate or invoice that belongs to a job (Documents tab on /field/job).
-- crm_workflow_*    contact_id becomes nullable and job_id arrives on events and runs, so a workflow can enroll a
--                   job with no contact. No job trigger key is added here (ROOFR-098 owns job.status).
CREATE TABLE IF NOT EXISTS field_workflows (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(60) NOT NULL,
  job_type VARCHAR(20) NOT NULL DEFAULT '',
  is_default TINYINT(1) NOT NULL DEFAULT 0,
  hidden TINYINT(1) NOT NULL DEFAULT 0,
  archived_at DATETIME NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_workflows_name (project_id, name),
  INDEX idx_field_workflows_scope (workspace_id, project_id, archived_at)
);
CREATE TABLE IF NOT EXISTS field_statuses (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  workflow_id BIGINT NOT NULL,
  `key` VARCHAR(40) NOT NULL,
  label VARCHAR(20) NOT NULL,
  color VARCHAR(20) NOT NULL DEFAULT '',
  kind ENUM('open','won','lost','done') NOT NULL DEFAULT 'open',
  sort INT NOT NULL DEFAULT 0,
  journey_step VARCHAR(24) NULL,
  builtin TINYINT(1) NOT NULL DEFAULT 0,
  hidden TINYINT(1) NOT NULL DEFAULT 0,
  allowed_roles JSON NULL,
  archived_at DATETIME NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_statuses_key (workflow_id, `key`),
  INDEX idx_field_statuses_wf (workspace_id, project_id, workflow_id, sort)
);
ALTER TABLE field_jobs ADD COLUMN status_changed_at DATETIME(3) NULL;
ALTER TABLE field_jobs ADD COLUMN workflow_id BIGINT NULL;
ALTER TABLE field_jobs ADD COLUMN merged_into_id BIGINT NULL;
ALTER TABLE field_jobs ADD COLUMN geocoded_at DATETIME NULL;
ALTER TABLE field_jobs ADD INDEX idx_field_jobs_workflow (project_id, workflow_id);
UPDATE field_jobs SET status_changed_at = updated_at WHERE status_changed_at IS NULL;
CREATE TABLE IF NOT EXISTS field_board_prefs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  user_id INT NOT NULL,
  card_fields JSON NULL,
  filters JSON NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_board_prefs (project_id, user_id)
);
ALTER TABLE crm_documents ADD COLUMN field_job_id BIGINT NULL;
ALTER TABLE crm_documents ADD INDEX idx_crm_docs_job (field_job_id);
ALTER TABLE crm_workflow_events ADD COLUMN job_id BIGINT NULL;
ALTER TABLE crm_workflow_events ADD INDEX idx_crm_wf_events_job (job_id);
ALTER TABLE crm_workflow_runs MODIFY COLUMN contact_id BIGINT NULL;
ALTER TABLE crm_workflow_runs ADD COLUMN job_id BIGINT NULL;
ALTER TABLE crm_workflow_runs ADD INDEX idx_crm_wf_runs_job (workspace_id, job_id);
