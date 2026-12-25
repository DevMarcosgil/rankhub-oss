-- resumable
-- GHL parity wave 2, lane 9: premium-step metering, owner-defined bundles and marketplace custom actions.
-- Additive, replay-safe, no CHARACTER SET / COLLATE. No price is seeded: every rate and bundle is typed in by the owner.
--   crm_workflow_usage        premium workflow steps run, per project, month and action (the meter)
--   crm_workflow_rebill       per project: an optional per-execution rate and mark-up, and the bundle it is on
--   crm_workflow_bundles      monthly bundles of premium executions the owner defines (name, included count, overage rate)
--   crm_marketplace_actions   an app's own workflow action: a signed POST to one of the project's webhook endpoints
CREATE TABLE IF NOT EXISTS crm_workflow_usage (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  period CHAR(7) NOT NULL,
  action_key VARCHAR(48) NOT NULL,
  n INT NOT NULL DEFAULT 0,
  UNIQUE KEY uq_crm_wf_usage (project_id, period, action_key)
);

CREATE TABLE IF NOT EXISTS crm_workflow_bundles (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  included_executions INT NOT NULL,
  monthly_cents BIGINT NOT NULL DEFAULT 0,
  overage_cents INT NOT NULL DEFAULT 0,
  archived_at DATETIME NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_wf_bundle (project_id, name),
  INDEX idx_crm_wf_bundle (workspace_id, project_id)
);

CREATE TABLE IF NOT EXISTS crm_workflow_rebill (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  per_execution_cents INT NULL,
  markup_pct INT NOT NULL DEFAULT 0,
  bundle_id BIGINT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_wf_rebill (project_id)
);

CREATE TABLE IF NOT EXISTS crm_marketplace_actions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  app_key VARCHAR(40) NOT NULL,
  action_key VARCHAR(40) NOT NULL,
  label VARCHAR(80) NOT NULL,
  endpoint_id BIGINT NOT NULL,
  fields TEXT NOT NULL,
  active TINYINT NOT NULL DEFAULT 1,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_marketplace_action (project_id, app_key, action_key),
  INDEX idx_crm_marketplace_action (workspace_id, project_id, active)
);
