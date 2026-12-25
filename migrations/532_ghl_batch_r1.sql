-- 532 (GHL parity Wave 3, Batch R1 — workflow engine rows W4.3/W4.4/W4.5/W4.6, 2026-11-30): the storage the Batch R1 rows need.
-- Everything additive + idempotent; no existing column is changed and no row is rewritten. Every new feature reads
-- these only behind its own default-off CRM_* flag, so applying this migration alone changes no behaviour.
--   crm_workflow_trigger_index   D-A3-001 (one row per trigger of a published workflow, primary included, so dispatch
--                                can find a workflow by any of its trigger types; written at publish time only while
--                                CRM_WORKFLOW_MULTI_TRIGGERS is on, and dispatch reads it only under the same flag).
--   crm_workflow_runs.parent_run_id
--                                D-A3-003 (a parallel branch's child run names the run that started it; NULL for
--                                ordinary runs, exactly as before this migration).
--   crm_workflow_credentials     GHL-548 (a saved credential a Custom Webhook step can send: bearer, basic or an API
--                                key header; the secret is sealed at rest with the connections seal and is never
--                                returned to the builder, which sees only the name, kind and a mask).
CREATE TABLE IF NOT EXISTS crm_workflow_trigger_index (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  workflow_id BIGINT NOT NULL,
  trigger_type VARCHAR(48) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_wf_trig_idx (workflow_id, trigger_type),
  INDEX idx_crm_wf_trig_idx (workspace_id, project_id, trigger_type)
);
ALTER TABLE crm_workflow_runs ADD COLUMN IF NOT EXISTS parent_run_id BIGINT NULL;
CREATE TABLE IF NOT EXISTS crm_workflow_credentials (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  kind VARCHAR(16) NOT NULL,
  sealed TEXT NOT NULL,
  mask VARCHAR(24) NOT NULL DEFAULT '',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_wf_cred (workspace_id, project_id, name),
  INDEX idx_crm_wf_cred (workspace_id, project_id)
);
