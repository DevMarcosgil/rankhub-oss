-- Migration 722: Wave 3 Owner Decisions & Dark-Flag Activation Control Plane
-- Safely above reserved 680-719 range. Bare InnoDB additive DDL only.
-- Strictly scoped by (workspace_id, project_id). All 4 Proposal Cover settings default NULL.

CREATE TABLE IF NOT EXISTS launch_owner_settings (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  target_margin_bps INT NULL,
  payment_terms_text VARCHAR(255) NULL,
  default_labor_rate_cents BIGINT NULL,
  show_line_item_prices TINYINT(1) NULL,
  placeholder_wording_resolved TINYINT(1) NOT NULL DEFAULT 0,
  updated_by_user_id INT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_los_ws_proj (workspace_id, project_id),
  KEY idx_los_ws (workspace_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS launch_dark_flags (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  flag_key VARCHAR(64) NOT NULL,
  is_enabled TINYINT(1) NOT NULL DEFAULT 0,
  staging_verified TINYINT(1) NOT NULL DEFAULT 0,
  staging_verified_at DATETIME NULL,
  staging_verified_by_user_id INT NULL,
  flipped_at DATETIME NULL,
  flipped_by_user_id INT NULL,
  notes VARCHAR(500) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_ldf_ws_proj_key (workspace_id, project_id, flag_key),
  KEY idx_ldf_ws_proj (workspace_id, project_id)
) ENGINE=InnoDB;
