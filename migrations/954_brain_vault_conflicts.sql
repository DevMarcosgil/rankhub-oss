-- G-17 Brain Vault Sync completion (2026-12-28): persisted conflict inbox.
-- A push conflict previously existed only in that push's response; if the
-- device dropped the response, the conflict and the pushed body were gone
-- server-side. One row per open conflict preserves the pushed body so the
-- owner can resolve it later (keep_server / keep_device) in either shell.
-- Additive and idempotent; MariaDB 10.11 compatible.
CREATE TABLE IF NOT EXISTS brain_vault_conflicts (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NULL,
  document_id BIGINT NULL,
  path VARCHAR(512) NOT NULL DEFAULT '',
  reason VARCHAR(40) NOT NULL DEFAULT '',
  base_content_hash VARCHAR(64) NULL,
  server_content_hash VARCHAR(64) NULL,
  pushed_content_hash VARCHAR(64) NULL,
  pushed_body_md MEDIUMTEXT NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'open', -- open | resolved
  resolution VARCHAR(20) NULL, -- keep_server | keep_device
  resolved_by VARCHAR(120) NULL,
  resolved_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_brain_vault_conflicts_inbox (workspace_id, project_id, status),
  INDEX idx_brain_vault_conflicts_doc (workspace_id, document_id, status)
);
