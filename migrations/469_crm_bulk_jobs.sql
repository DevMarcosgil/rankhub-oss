-- resumable
-- GHL parity W4.7 lane H (D-A3-093, D-A3-095, D-A3-096): a bulk "add contacts to a workflow" job that can start at a set time and be
-- paced (a batch every N minutes), with progress counts and pause / cancel. Additive; used only when CRM_BULK_JOBS=1.
CREATE TABLE IF NOT EXISTS crm_bulk_jobs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  kind VARCHAR(32) NOT NULL DEFAULT 'add_to_workflow',
  name VARCHAR(120) NOT NULL DEFAULT '',
  workflow_id BIGINT NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'scheduled',
  batch_size INT NOT NULL DEFAULT 1000,
  interval_minutes INT NOT NULL DEFAULT 0,
  start_at DATETIME(3) NOT NULL,
  next_at DATETIME(3) NOT NULL,
  total INT NOT NULL DEFAULT 0,
  enrolled INT NOT NULL DEFAULT 0,
  skipped INT NOT NULL DEFAULT 0,
  failed INT NOT NULL DEFAULT 0,
  last_error VARCHAR(255) NOT NULL DEFAULT '',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  finished_at DATETIME(3) NULL,
  INDEX idx_crm_bulk_jobs (workspace_id, project_id, id),
  INDEX idx_crm_bulk_jobs_due (status, next_at)
);
