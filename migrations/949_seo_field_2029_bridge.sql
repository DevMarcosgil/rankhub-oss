-- 949 (2026-12-27): 2029 Field-to-Search & Agentic Bridge (SEO_FIELD_2029).
-- Renumbered from 944 -> 946 -> 949 after origin/main landed G-08 (944), G-11+G-12 (945), G-02 (946), G-05 (947), and G-07 (948).
-- Additive & idempotent only. Every row is scoped by workspace_id + project_id.
-- Stores k-anonymous (n >= 5) unit-price snapshots mined from locked field_estimates,
-- k-anonymous (n >= 3) city geo-proof snapshots backed by field_photos SHA-256 hashes
-- and final vendor field_measures, and owner-controlled agentic discovery settings.

CREATE TABLE IF NOT EXISTS seo_field_evidence_snapshots (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  city VARCHAR(100) NOT NULL DEFAULT '',
  state VARCHAR(100) NOT NULL DEFAULT '',
  service_label VARCHAR(120) NOT NULL,
  unit_code VARCHAR(16) NOT NULL DEFAULT 'SQ',
  sample_count INT NOT NULL,
  period_start DATE NOT NULL,
  period_end DATE NOT NULL,
  min_unit_cents BIGINT NOT NULL,
  q1_unit_cents BIGINT NOT NULL,
  median_unit_cents BIGINT NOT NULL,
  q3_unit_cents BIGINT NOT NULL,
  max_unit_cents BIGINT NOT NULL,
  total_quantity_milli BIGINT NOT NULL DEFAULT 0,
  provenance_sha256 CHAR(64) NOT NULL,
  jsonld_graph JSON NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'draft',
  wp_draft_post_id VARCHAR(32) NULL,
  wp_draft_state VARCHAR(24) NOT NULL DEFAULT 'not_sent',
  wp_draft_detail VARCHAR(500) NULL,
  created_by INT NULL,
  approved_by INT NULL,
  approved_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  INDEX idx_seo_fe_scope (workspace_id, project_id, status, id),
  INDEX idx_seo_fe_lookup (workspace_id, project_id, city, service_label, unit_code)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS seo_agentic_settings (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  agent_discovery_enabled TINYINT NOT NULL DEFAULT 0,
  expose_ai_booking TINYINT NOT NULL DEFAULT 0,
  public_estimator_url VARCHAR(500) NOT NULL DEFAULT '',
  booking_url VARCHAR(500) NOT NULL DEFAULT '',
  robots_txt_snapshot MEDIUMTEXT NULL,
  updated_by INT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, project_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS seo_field_city_proofs (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  city VARCHAR(100) NOT NULL DEFAULT '',
  state VARCHAR(100) NOT NULL DEFAULT '',
  service_label VARCHAR(120) NOT NULL,
  job_count INT NOT NULL,
  locked_estimate_count INT NOT NULL DEFAULT 0,
  photo_count INT NOT NULL DEFAULT 0,
  before_after_count INT NOT NULL DEFAULT 0,
  verified_measure_count INT NOT NULL DEFAULT 0,
  gate_verified TINYINT NOT NULL DEFAULT 0,
  period_start DATE NOT NULL,
  period_end DATE NOT NULL,
  provenance_sha256 CHAR(64) NOT NULL,
  proof_json JSON NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'draft',
  created_by INT NULL,
  approved_by INT NULL,
  approved_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  INDEX idx_seo_cp_scope (workspace_id, project_id, status, id),
  INDEX idx_seo_cp_city (workspace_id, project_id, city, service_label)
) ENGINE=InnoDB;
