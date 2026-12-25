-- resumable
-- CRM lane F (GHL-548): a delivery log for the Custom Webhook step. One row per request the step made: where it went (host only),
-- the method, whether it worked, the HTTP status or the connection error. Never headers, query, body or the reply. Additive: one table.
CREATE TABLE IF NOT EXISTS crm_custom_webhook_log (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  workflow_id INT NULL,
  run_id BIGINT NOT NULL,
  step_id VARCHAR(40) NOT NULL DEFAULT '',
  method VARCHAR(8) NOT NULL DEFAULT '',
  host VARCHAR(255) NOT NULL DEFAULT '',
  ok TINYINT(1) NOT NULL DEFAULT 0,
  status_code SMALLINT NULL,
  error VARCHAR(200) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_custom_webhook_log_wf (workspace_id, project_id, workflow_id, id),
  INDEX idx_crm_custom_webhook_log_run (workspace_id, project_id, run_id)
);
