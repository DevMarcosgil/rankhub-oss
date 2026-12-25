-- Migration 737: IP Protection, Source-Leak Canary Traps & Forensic Watermark Audit
-- Base SHA: 45a35687996f670eb4c8755bda123aa15a828bd2
-- MariaDB 10.6+ compatible (bare ENGINE=InnoDB;)
-- Ship Dark: used only when IP_PROTECTION_GUARD=1 or IP_PROTECTION_CANARY_TRAPS=1

CREATE TABLE IF NOT EXISTS ip_protection_events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  project_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  user_id BIGINT UNSIGNED NULL,
  event_type VARCHAR(64) NOT NULL,
  severity ENUM('low', 'medium', 'high', 'critical') NOT NULL DEFAULT 'high',
  request_method VARCHAR(16) NOT NULL DEFAULT 'GET',
  request_path VARCHAR(512) NOT NULL,
  client_ip_hash CHAR(64) NOT NULL,
  user_agent VARCHAR(255) NOT NULL DEFAULT '',
  action_taken VARCHAR(64) NOT NULL DEFAULT 'blocked',
  details_json LONGTEXT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_ip_prot_ws_proj_created (workspace_id, project_id, created_at),
  KEY idx_ip_prot_type_sev (event_type, severity, created_at),
  KEY idx_ip_prot_ip_created (client_ip_hash, created_at),
  KEY idx_ip_prot_user_created (user_id, created_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS ip_protection_watermarks (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  user_id BIGINT UNSIGNED NOT NULL,
  watermark_token CHAR(24) NOT NULL,
  key_version SMALLINT UNSIGNED NOT NULL DEFAULT 1,
  issued_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_ip_wm_token (watermark_token),
  KEY idx_ip_wm_ws_proj_user (workspace_id, project_id, user_id)
) ENGINE=InnoDB;
