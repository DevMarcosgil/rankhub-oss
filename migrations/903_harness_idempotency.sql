-- CEO-operability B4 (2026-12-20): idempotency keys for create-class API/MCP
-- writes. A caller-generated request_id is claimed in the central dispatch
-- (src/api/tools.js) before the handler runs and completed with the stored
-- result afterwards (src/harness/idempotency.js): a retry with the same
-- (workspace, tool, request_id) returns the original result flagged
-- idempotent_replay and writes nothing; the same request_id with different
-- args is a 409 request_id_conflict. Rows live at least 24h (expires_at);
-- expired rows are pruned opportunistically on lookup. Additive only.
CREATE TABLE IF NOT EXISTS harness_idempotency_keys (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  tool_key VARCHAR(160) NOT NULL,
  request_id VARCHAR(128) NOT NULL,
  args_hash CHAR(64) NOT NULL,
  status_code INT NOT NULL DEFAULT 0,
  result_json MEDIUMTEXT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at TIMESTAMP NOT NULL,
  UNIQUE KEY uq_harness_idem (workspace_id, tool_key, request_id),
  KEY idx_harness_idem_expires (expires_at)
);
