-- resumable
-- Lane G (W4.6, 2026-11-13, review fix): one row per workflow remembering when the last failure email went to the team, how many failures
-- were held back since, and how many emails went today, so a burst of failed enrollments sends one email per window (plus a daily cap)
-- instead of one per run. Used only while CRM_WORKFLOW_ERROR_ALERTS is on. Additive.
CREATE TABLE IF NOT EXISTS crm_workflow_alert_state (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  workflow_id BIGINT NOT NULL,
  last_sent_at DATETIME(3) NULL,
  held INT NOT NULL DEFAULT 0,
  sent_day DATE NULL,
  sent_today INT NOT NULL DEFAULT 0,
  PRIMARY KEY (workflow_id),
  INDEX idx_crm_wf_alert_state (workspace_id, project_id, workflow_id)
);
