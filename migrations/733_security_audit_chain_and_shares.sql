-- Migration 727: Tamper-evident audit chain, hashed share-token ledger, and telephony opt-out suppression.
-- MariaDB 10.6+ contract: bare ENGINE=InnoDB;, zero DROP, INT on user/workspace keys, BIGINT on satellite keys.

CREATE TABLE IF NOT EXISTS security_audit_chain (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  actor_user_id INT NULL,
  action VARCHAR(80) NOT NULL,
  target_type VARCHAR(64) NOT NULL DEFAULT '',
  target_id VARCHAR(128) NOT NULL DEFAULT '',
  summary VARCHAR(400) NOT NULL DEFAULT '',
  prev_hash CHAR(64) NOT NULL,
  entry_hash CHAR(64) NOT NULL,
  occurred_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_sec_audit_entry_hash (entry_hash),
  KEY idx_sec_audit_ws_id (workspace_id, id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS security_share_tokens (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  resource_type VARCHAR(48) NOT NULL,
  resource_id BIGINT NOT NULL,
  token_hash CHAR(64) NOT NULL,
  token_hint VARCHAR(24) NOT NULL DEFAULT '',
  uses INT NOT NULL DEFAULT 0,
  max_uses INT NOT NULL DEFAULT 100,
  expires_at DATETIME NULL,
  revoked_at DATETIME NULL,
  created_by INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_sec_share_token_hash (token_hash),
  KEY idx_sec_share_ws_res (workspace_id, resource_type, resource_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS security_telephony_optouts (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  phone_e164 VARCHAR(20) NOT NULL,
  channel VARCHAR(16) NOT NULL DEFAULT 'sms',
  source VARCHAR(32) NOT NULL DEFAULT 'stop_keyword',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_sec_tel_optout (workspace_id, phone_e164, channel)
) ENGINE=InnoDB;
