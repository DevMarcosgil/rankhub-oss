-- Migration 725: Pre-Launch Security Hardening Core
-- Adds server-side session revocation, security audit events, and brute-force lockout tracking.
-- MariaDB 10.6+ contract: bare ENGINE=InnoDB; only, zero DROP, INT user/workspace keys, BIGINT satellite keys.

CREATE TABLE IF NOT EXISTS security_session_revocations (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  user_id INT NOT NULL,
  jti_hash CHAR(64) NULL,
  revoked_before_ms BIGINT NOT NULL DEFAULT 0,
  reason VARCHAR(64) NOT NULL DEFAULT 'logout',
  created_by INT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_sec_rev_user_before (user_id, revoked_before_ms),
  INDEX idx_sec_rev_jti (jti_hash),
  INDEX idx_sec_rev_ws (workspace_id, created_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS security_audit_events (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NULL,
  user_id INT NULL,
  actor_user_id INT NULL,
  event_type VARCHAR(64) NOT NULL,
  severity ENUM('info', 'low', 'medium', 'high', 'critical') NOT NULL DEFAULT 'info',
  ip_hash CHAR(64) NULL,
  route VARCHAR(255) NULL,
  detail_json LONGTEXT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_sec_audit_ws_time (workspace_id, created_at),
  INDEX idx_sec_audit_type_sev (event_type, severity, created_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS security_login_lockouts (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  identifier_hash CHAR(64) NOT NULL,
  scope VARCHAR(32) NOT NULL DEFAULT 'login',
  failed_count INT NOT NULL DEFAULT 0,
  first_failed_at_ms BIGINT NOT NULL,
  locked_until_ms BIGINT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_sec_lockout_id_scope (identifier_hash, scope),
  INDEX idx_sec_lockout_until (locked_until_ms)
) ENGINE=InnoDB;
