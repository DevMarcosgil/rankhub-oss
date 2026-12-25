-- resumable
-- GHL parity wave 2, lane 9: what the engine needs beyond a contact. Additive, replay-safe, no CHARACTER SET / COLLATE.
--   crm_workflow_runs.company_id / crm_workflow_events.company_id   a company-based workflow acts on a company record
--   crm_workflow_schedules   the Scheduler trigger: the next time each published scheduled workflow fires
--   crm_workflow_drip        Drip Mode: the current release window of a workflow step and how many it let through
--   crm_custom_triggers      Custom Trigger: events the owner names and fires from the API, an inbound hook or a step
ALTER TABLE crm_workflow_runs ADD COLUMN company_id BIGINT NULL;
ALTER TABLE crm_workflow_runs ADD INDEX idx_crm_wf_runs_company (workspace_id, company_id);
ALTER TABLE crm_workflow_events ADD COLUMN company_id BIGINT NULL;

CREATE TABLE IF NOT EXISTS crm_workflow_schedules (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  workflow_id BIGINT NOT NULL,
  next_fire_at DATETIME NOT NULL,
  last_fired_at DATETIME NULL,
  UNIQUE KEY uq_crm_wf_schedule (workflow_id),
  INDEX idx_crm_wf_schedule_due (next_fire_at)
);

CREATE TABLE IF NOT EXISTS crm_workflow_drip (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  workflow_id BIGINT NOT NULL,
  step_id VARCHAR(40) NOT NULL,
  window_start DATETIME(3) NOT NULL,
  released INT NOT NULL DEFAULT 0,
  UNIQUE KEY uq_crm_wf_drip (workflow_id, step_id)
);

CREATE TABLE IF NOT EXISTS crm_custom_triggers (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  trigger_key VARCHAR(40) NOT NULL,
  label VARCHAR(80) NOT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_custom_trigger (project_id, trigger_key)
);
