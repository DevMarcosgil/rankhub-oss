-- Pack A (652): GoHighLevel, JobNimbus, and Cotality (S8-S12 / Parts 2-6) Parity Surfaces
-- All outbound sends ship dark (draft/config only). Zero invented prices (integer cents NULL).

CREATE TABLE IF NOT EXISTS pack_a_crm_surfaces (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  lane VARCHAR(32) NOT NULL,
  surface_type VARCHAR(48) NOT NULL,
  title VARCHAR(180) NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'draft',
  send_enabled TINYINT(1) NOT NULL DEFAULT 0,
  config_json LONGTEXT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_pacrm_scope (workspace_id, project_id, lane, surface_type)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pack_a_jn_financial_summaries (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  job_id BIGINT UNSIGNED NOT NULL,
  estimate_total_cents BIGINT NULL,
  approved_total_cents BIGINT NULL,
  invoiced_total_cents BIGINT NULL,
  collected_total_cents BIGINT NULL,
  cost_total_cents BIGINT NULL,
  notes TEXT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_pajn_fin_job (workspace_id, project_id, job_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pack_a_cotality_scopes (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  job_id BIGINT UNSIGNED NULL,
  section_code VARCHAR(16) NOT NULL,
  part_number TINYINT UNSIGNED NOT NULL,
  title VARCHAR(180) NOT NULL,
  line_items_json LONGTEXT NOT NULL,
  subtotal_cents BIGINT NULL,
  tax_cents BIGINT NULL,
  total_cents BIGINT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'draft',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_pacot_scope (workspace_id, project_id, section_code, part_number)
) ENGINE=InnoDB;
