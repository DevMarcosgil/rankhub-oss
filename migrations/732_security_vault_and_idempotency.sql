-- Migration 726: Vault Key Versions, Billing Idempotency Keys, and API Spend Ledger
-- MariaDB 10.6+ contract: bare ENGINE=InnoDB; only, zero DROP, INT workspace/user keys, BIGINT satellite keys.

CREATE TABLE IF NOT EXISTS security_key_versions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  kid VARCHAR(32) NOT NULL UNIQUE,
  status ENUM('active', 'decrypt_only', 'retired') NOT NULL DEFAULT 'active',
  fingerprint_sha256 CHAR(64) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  rotated_at TIMESTAMP NULL
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS security_idempotency_keys (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  scope VARCHAR(64) NOT NULL,
  idem_key VARCHAR(128) NOT NULL,
  status ENUM('in_progress', 'completed', 'failed') NOT NULL DEFAULT 'in_progress',
  response_hash CHAR(64) NULL,
  expires_at_ms BIGINT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_sec_idem_ws_scope_key (workspace_id, scope, idem_key),
  INDEX idx_sec_idem_exp (expires_at_ms)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS security_api_spend_ledger (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  api_key_id BIGINT NULL,
  period_ym CHAR(7) NOT NULL,
  spent_cents BIGINT NOT NULL DEFAULT 0,
  cap_cents BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_sec_spend_ws_key_ym (workspace_id, api_key_id, period_ym),
  INDEX idx_sec_spend_ws (workspace_id, period_ym)
) ENGINE=InnoDB;
