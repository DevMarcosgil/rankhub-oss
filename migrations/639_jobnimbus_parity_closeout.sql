-- 639_jobnimbus_parity_closeout.sql
-- Additive, idempotent schema for JobNimbus parity closeout (from PR #743):
-- 1. JN-072: Override total price audit log (rebalance lines)
-- 2. JN-140: Image-quality / upload-compression setting per workspace/project
-- 3. JN-287: Insurance info captured on measurement orders

CREATE TABLE IF NOT EXISTS field_estimate_price_overrides (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  document_kind ENUM('proposal', 'estimate') NOT NULL DEFAULT 'proposal',
  document_id BIGINT UNSIGNED NOT NULL,
  previous_total_cents BIGINT NOT NULL,
  target_total_cents BIGINT NOT NULL,
  rebalanced_lines_count SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  applied_by BIGINT UNSIGNED NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_fepo_scope_doc (workspace_id, project_id, document_kind, document_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS field_image_quality_prefs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  preset ENUM('original', 'high', 'balanced', 'compact') NOT NULL DEFAULT 'high',
  max_dimension_px SMALLINT UNSIGNED NOT NULL DEFAULT 2560,
  jpeg_quality TINYINT UNSIGNED NOT NULL DEFAULT 85,
  strip_gps_on_share TINYINT(1) NOT NULL DEFAULT 1,
  updated_by BIGINT UNSIGNED NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_fiqp_scope (workspace_id, project_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS field_measure_order_insurance (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  measure_id BIGINT UNSIGNED NOT NULL,
  field_job_id BIGINT UNSIGNED NULL,
  carrier_name VARCHAR(160) NOT NULL DEFAULT '',
  claim_number VARCHAR(80) NOT NULL DEFAULT '',
  date_of_loss DATE NULL,
  adjuster_name VARCHAR(160) NOT NULL DEFAULT '',
  adjuster_email VARCHAR(160) NOT NULL DEFAULT '',
  adjuster_phone VARCHAR(40) NOT NULL DEFAULT '',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_fmoi_scope_measure (workspace_id, project_id, measure_id),
  KEY idx_fmoi_job (workspace_id, project_id, field_job_id)
) ENGINE=InnoDB;
