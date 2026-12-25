-- GHL-256 (W10.5): idempotency keys for a logged call sent by MCP (crm_call_log, behind CRM_CALL_LOG_TOOL). Additive: one new table.
--   crm_call_log_keys   one row per workspace, project and key. call_log_id is the call the first request logged; a repeat
--                       with the same key returns that call and emits nothing again (no second call_details event, no second enrol).
CREATE TABLE IF NOT EXISTS crm_call_log_keys (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  idem_key VARCHAR(64) NOT NULL,
  call_log_id BIGINT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, project_id, idem_key)
);
