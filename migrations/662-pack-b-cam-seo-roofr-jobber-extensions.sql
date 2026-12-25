-- Pack B (662): CompanyCam Checklists & Before/After Pairs, Semrush Gap Profiles, Roofr/Jobber/Single-Row Extensions
-- Additive, idempotent MariaDB DDL.

CREATE TABLE IF NOT EXISTS pack_b_companycam_checklists (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  job_id BIGINT UNSIGNED NULL,
  title VARCHAR(180) NOT NULL,
  items_json LONGTEXT NOT NULL,
  before_after_pairs_json LONGTEXT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'draft',
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_pb_cc_scope (workspace_id, project_id, job_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pack_b_semrush_audits (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  audit_kind VARCHAR(48) NOT NULL DEFAULT 'keyword_gap',
  domain_primary VARCHAR(255) NOT NULL,
  competitor_domains_json TEXT NULL,
  source_provider VARCHAR(48) NOT NULL DEFAULT 'dataforseo',
  provider_limit_note VARCHAR(255) NULL,
  findings_json LONGTEXT NOT NULL,
  captured_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_pb_sem_scope (workspace_id, project_id, audit_kind)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pack_b_roofr_jobber_extensions (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  lane VARCHAR(32) NOT NULL,
  extension_kind VARCHAR(48) NOT NULL,
  title VARCHAR(180) NOT NULL,
  unit_price_cents BIGINT NULL,
  payload_json LONGTEXT NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'draft',
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_pb_rj_scope (workspace_id, project_id, lane, extension_kind)
) ENGINE=InnoDB;
