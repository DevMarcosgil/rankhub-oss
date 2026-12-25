-- GHL lane batch B4 (2026-10-02): workflows on RankHub's own jobs/worker lease model (no second engine).
-- Events are written in the same transaction as the change that caused them (outbox), a dispatcher job enrolls
-- contacts into published workflows, and a run job executes one step per transaction with a unique (run, seq) log row,
-- so a retried job never repeats an internal action. External actions (SMS, email, webhooks, Slack, Sheets, AI, calls)
-- are catalogued but blocked behind flags that default off. Every row carries workspace_id + project_id.
-- MariaDB 10.11 compatible: no generated columns, no CASE/IN in DDL, no functional indexes.
CREATE TABLE IF NOT EXISTS crm_workflows (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  folder VARCHAR(80) NOT NULL DEFAULT '',
  status VARCHAR(10) NOT NULL DEFAULT 'draft',
  draft_definition LONGTEXT NOT NULL,
  published_version_id BIGINT NULL,
  trigger_type VARCHAR(48) NOT NULL DEFAULT '',
  allow_reentry TINYINT NOT NULL DEFAULT 0,
  revision INT NOT NULL DEFAULT 1,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_workflows (workspace_id, project_id, status, trigger_type)
);

CREATE TABLE IF NOT EXISTS crm_workflow_versions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  workflow_id BIGINT NOT NULL,
  version INT NOT NULL,
  definition LONGTEXT NOT NULL,
  published_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_wf_version (workflow_id, version)
);

-- status: new | done. One row per business event that a published workflow listens for.
CREATE TABLE IF NOT EXISTS crm_workflow_events (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  event_type VARCHAR(48) NOT NULL,
  contact_id BIGINT NULL,
  payload TEXT NOT NULL,
  status VARCHAR(8) NOT NULL DEFAULT 'new',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_wf_events (workspace_id, status, id)
);

-- status: active | waiting | done | failed | cancelled.
CREATE TABLE IF NOT EXISTS crm_workflow_runs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  workflow_id BIGINT NOT NULL,
  version_id BIGINT NOT NULL,
  contact_id BIGINT NOT NULL,
  event_key VARCHAR(80) NOT NULL,
  trigger_type VARCHAR(48) NOT NULL,
  context TEXT NOT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'active',
  current_step VARCHAR(40) NOT NULL DEFAULT '',
  seq INT NOT NULL DEFAULT 0,
  next_run_at DATETIME NULL,
  last_error VARCHAR(500) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_wf_run_event (workflow_id, event_key),
  INDEX idx_crm_wf_runs (workspace_id, project_id, workflow_id, status),
  INDEX idx_crm_wf_runs_contact (workspace_id, contact_id)
);

-- outcome: ok | skipped | blocked | branch | wait | failed | end
CREATE TABLE IF NOT EXISTS crm_workflow_step_log (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  run_id BIGINT NOT NULL,
  seq INT NOT NULL,
  step_id VARCHAR(40) NOT NULL,
  step_type VARCHAR(48) NOT NULL,
  outcome VARCHAR(10) NOT NULL,
  detail VARCHAR(500) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_wf_step (run_id, seq),
  INDEX idx_crm_wf_steps (workspace_id, project_id, run_id)
);
