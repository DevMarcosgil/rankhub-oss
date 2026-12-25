-- resumable
-- 405_wf_date_pauses_w46.sql (GHL parity W4.6, row D-A3-017). Additive only: one new table, nothing altered.
-- crm_workflow_pauses: a window of dates on which chosen workflows enroll nobody (used only when CRM_WORKFLOW_DATE_PAUSES=1).
--   workflow_ids    JSON list of the workflow ids the pause covers (checked against the project when saved)
--   repeat_yearly   1 = the same month and day window every year (the window starts and ends in one calendar year)
CREATE TABLE IF NOT EXISTS crm_workflow_pauses (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  starts_on DATE NOT NULL,
  ends_on DATE NOT NULL,
  repeat_yearly TINYINT NOT NULL DEFAULT 0,
  workflow_ids TEXT NOT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_wf_pauses (workspace_id, project_id)
);
