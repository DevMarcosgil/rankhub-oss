CREATE TABLE IF NOT EXISTS va_ai_cost_ledger (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  actor_id VARCHAR(120) NOT NULL DEFAULT 'system',
  model_name VARCHAR(96) NOT NULL,
  request_cost_cents INT NOT NULL DEFAULT 0,
  tokens_in INT NOT NULL DEFAULT 0,
  tokens_out INT NOT NULL DEFAULT 0,
  cap_status VARCHAR(32) NOT NULL DEFAULT 'allowed',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_va_ai_ledger_ws_day (workspace_id, created_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS va_ai_cap_events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  cap_type VARCHAR(32) NOT NULL,
  attempted_cents INT NOT NULL DEFAULT 0,
  cap_cents INT NOT NULL DEFAULT 0,
  blocked TINYINT(1) NOT NULL DEFAULT 1,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_va_ai_caps_ws (workspace_id, cap_type)
) ENGINE=InnoDB;
