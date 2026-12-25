-- resumable
-- GHL parity wave 2, lane 9: inbound events from outside, the marketing outbox and the AI helper's chat.
-- Additive, replay-safe, no CHARACTER SET / COLLATE.
--   crm_tracking_events    every inbound event a workflow trigger can start from (page view, video, lead form, app event)
--   crm_marketing_outbox   conversions / audience changes / sheet rows queued for a provider adapter (nothing leaves while off)
--   crm_workflow_ai_chats  the workflow AI builder and assistant conversation per workflow
CREATE TABLE IF NOT EXISTS crm_tracking_events (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  trigger_key VARCHAR(48) NOT NULL,
  contact_id BIGINT NULL,
  name VARCHAR(120) NOT NULL DEFAULT '',
  url VARCHAR(500) NOT NULL DEFAULT '',
  props TEXT NOT NULL,
  hook_id BIGINT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_tracking_events (workspace_id, project_id, trigger_key, id)
);

CREATE TABLE IF NOT EXISTS crm_marketing_outbox (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  run_id BIGINT NULL,
  contact_id BIGINT NULL,
  provider VARCHAR(24) NOT NULL,
  action VARCHAR(48) NOT NULL,
  payload TEXT NOT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'queued',
  error VARCHAR(500) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  sent_at DATETIME(3) NULL,
  INDEX idx_crm_marketing_outbox (workspace_id, project_id, status, id),
  INDEX idx_crm_marketing_outbox_run (run_id)
);

CREATE TABLE IF NOT EXISTS crm_workflow_ai_chats (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  workflow_id BIGINT NOT NULL,
  user_id INT NULL,
  role VARCHAR(10) NOT NULL,
  body TEXT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_wf_ai_chats (workspace_id, project_id, workflow_id, id)
);
