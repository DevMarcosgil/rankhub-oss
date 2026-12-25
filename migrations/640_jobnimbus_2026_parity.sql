-- 640_jobnimbus_2026_parity.sql
-- Additive, idempotent schema for JobNimbus 2026 Rollout parity (from PR #745):
-- 1. JN-072: Proposal/estimate total-price override audit log (largest-remainder)
-- 2. JN-140: Photo upload quality / compression setting per workspace & project
-- 3. Fall 2026 Financing Loan Tracker on the Job record (with up to 50% progress draw)

CREATE TABLE IF NOT EXISTS field_price_overrides (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  entity_kind ENUM('estimate', 'proposal') NOT NULL DEFAULT 'proposal',
  entity_id BIGINT UNSIGNED NOT NULL,
  previous_total_cents BIGINT NOT NULL,
  target_total_cents BIGINT NOT NULL,
  delta_cents BIGINT NOT NULL,
  applied_by BIGINT UNSIGNED NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_fpo_scope_entity (workspace_id, project_id, entity_kind, entity_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS field_upload_quality_prefs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  preset ENUM('original', 'high', 'balanced', 'compact') NOT NULL DEFAULT 'high',
  max_dimension_px SMALLINT UNSIGNED NOT NULL DEFAULT 2560,
  jpeg_quality TINYINT UNSIGNED NOT NULL DEFAULT 85,
  strip_gps TINYINT(1) NOT NULL DEFAULT 0,
  updated_by BIGINT UNSIGNED NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_fuqp_scope (workspace_id, project_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS field_job_loans (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  field_job_id BIGINT UNSIGNED NOT NULL,
  proposal_id BIGINT UNSIGNED NULL,
  lender_name VARCHAR(120) NOT NULL DEFAULT '',
  application_ref VARCHAR(80) NOT NULL DEFAULT '',
  status ENUM('draft', 'applied', 'approved', 'funded_progress', 'funded_final', 'declined', 'canceled') NOT NULL DEFAULT 'draft',
  requested_cents BIGINT UNSIGNED NOT NULL DEFAULT 0,
  approved_cents BIGINT UNSIGNED NOT NULL DEFAULT 0,
  progress_draw_cents BIGINT UNSIGNED NOT NULL DEFAULT 0,
  final_draw_cents BIGINT UNSIGNED NOT NULL DEFAULT 0,
  term_months SMALLINT UNSIGNED NULL,
  apr_bp SMALLINT UNSIGNED NULL,
  notes VARCHAR(500) NOT NULL DEFAULT '',
  updated_by BIGINT UNSIGNED NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_fjl_scope_job (workspace_id, project_id, field_job_id, status)
) ENGINE=InnoDB;
