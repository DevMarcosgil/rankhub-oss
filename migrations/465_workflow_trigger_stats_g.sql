-- resumable
-- Lane G (W4.6, 2026-11-13): how often a workflow's trigger was tried and matched, one row per workflow per day, so the builder can
-- show "attempted / matched / unmatched in the last 30 days" for each trigger (GHL-402, D-A3-014). Written by dispatch only while
-- CRM_WORKFLOW_STATS is on; nothing reads it otherwise. Additive.
CREATE TABLE IF NOT EXISTS crm_workflow_trigger_stats (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  workflow_id BIGINT NOT NULL,
  day DATE NOT NULL,
  attempted INT NOT NULL DEFAULT 0,
  matched INT NOT NULL DEFAULT 0,
  UNIQUE KEY uq_crm_wf_trigger_stats (workflow_id, day),
  INDEX idx_crm_wf_trigger_stats (workspace_id, project_id, workflow_id, day)
);
