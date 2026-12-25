CREATE TABLE IF NOT EXISTS va_mcp_tokens (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  token_label VARCHAR(120) NOT NULL,
  token_hash VARCHAR(128) NOT NULL,
  scopes_json TEXT NOT NULL,
  revoked TINYINT(1) NOT NULL DEFAULT 0,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_va_mcp_tokens_ws (workspace_id, revoked)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS va_mcp_external_servers (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  server_name VARCHAR(120) NOT NULL,
  endpoint_url VARCHAR(255) NOT NULL,
  scopes_json TEXT NOT NULL,
  live_enabled TINYINT(1) NOT NULL DEFAULT 0,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_va_mcp_ext_ws (workspace_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS va_workshop_tools (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  tool_slug VARCHAR(96) NOT NULL,
  title VARCHAR(160) NOT NULL,
  plan_text MEDIUMTEXT NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'sandbox_draft',
  max_runtime_ms INT NOT NULL DEFAULT 3000,
  max_memory_mb INT NOT NULL DEFAULT 64,
  prod_write_approved TINYINT(1) NOT NULL DEFAULT 0,
  security_checklist_passed TINYINT(1) NOT NULL DEFAULT 0,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_va_workshop_ws_slug (workspace_id, tool_slug)
) ENGINE=InnoDB;
