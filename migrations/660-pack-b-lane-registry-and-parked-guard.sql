-- Pack B (660): Future Register Lane Registry & Parked ("Can't make") Guard
-- Additive, idempotent MariaDB DDL.

CREATE TABLE IF NOT EXISTS pack_b_future_register_items (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  register_row_id VARCHAR(64) NOT NULL,
  lane VARCHAR(48) NOT NULL,
  feature_title VARCHAR(255) NOT NULL,
  raw_status VARCHAR(80) NOT NULL,
  status_bucket VARCHAR(32) NOT NULL,
  is_parked TINYINT(1) NOT NULL DEFAULT 0,
  implementation_notes TEXT NULL,
  imported_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_pb_reg_row (workspace_id, project_id, register_row_id),
  INDEX idx_pb_reg_lane (workspace_id, project_id, lane, status_bucket)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pack_b_lane_modules (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  lane VARCHAR(48) NOT NULL,
  module_slug VARCHAR(80) NOT NULL,
  is_enabled TINYINT(1) NOT NULL DEFAULT 0,
  config_json LONGTEXT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_pb_lane_mod (workspace_id, project_id, lane, module_slug)
) ENGINE=InnoDB;
