-- Pack A (650): Bluebeam Takeoff & Markup Editor (builds around existing FIELD_PLAN_FILL magic fill)
-- Additive, idempotent MariaDB DDL.

CREATE TABLE IF NOT EXISTS pack_a_takeoff_documents (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  job_id BIGINT UNSIGNED NULL,
  title VARCHAR(255) NOT NULL,
  doc_kind VARCHAR(32) NOT NULL DEFAULT 'pdf',
  source_kind VARCHAR(32) NOT NULL DEFAULT 'upload',
  page_count INT UNSIGNED NOT NULL DEFAULT 1,
  layers_json LONGTEXT NULL,
  package_manifest_json LONGTEXT NULL,
  print_defaults_json LONGTEXT NULL,
  created_by VARCHAR(120) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_pab_docs_scope (workspace_id, project_id, job_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pack_a_takeoff_scales (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  document_id BIGINT UNSIGNED NOT NULL,
  page_start INT UNSIGNED NOT NULL DEFAULT 1,
  page_end INT UNSIGNED NOT NULL DEFAULT 1,
  viewport_name VARCHAR(120) NULL,
  viewport_bounds_json TEXT NULL,
  calibration_mode VARCHAR(24) NOT NULL DEFAULT 'typed',
  unit VARCHAR(16) NOT NULL DEFAULT 'ft',
  pixels_per_unit DECIMAL(14,6) NOT NULL,
  typed_scale_label VARCHAR(64) NULL,
  point_a_json TEXT NULL,
  point_b_json TEXT NULL,
  known_distance DECIMAL(14,4) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_pab_scales_doc (workspace_id, project_id, document_id, page_start, page_end)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pack_a_takeoff_markups (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  document_id BIGINT UNSIGNED NOT NULL,
  page_number INT UNSIGNED NOT NULL DEFAULT 1,
  viewport_id BIGINT UNSIGNED NULL,
  layer_name VARCHAR(120) NULL,
  markup_type VARCHAR(32) NOT NULL,
  subject VARCHAR(160) NOT NULL,
  label VARCHAR(160) NULL,
  caption VARCHAR(255) NULL,
  unit VARCHAR(16) NULL,
  slope_pitch_rise DECIMAL(8,4) NULL,
  slope_pitch_run DECIMAL(8,4) NULL,
  measured_value DECIMAL(16,4) NULL,
  sloped_value DECIMAL(16,4) NULL,
  count_value INT UNSIGNED NULL,
  geometry_json LONGTEXT NOT NULL,
  cutouts_json LONGTEXT NULL,
  centroid_json TEXT NULL,
  style_json TEXT NULL,
  status_model VARCHAR(64) NOT NULL DEFAULT 'review',
  status_value VARCHAR(64) NOT NULL DEFAULT 'open',
  thumbnail_ref VARCHAR(512) NULL,
  is_deleted TINYINT(1) NOT NULL DEFAULT 0,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_pab_markups_doc (workspace_id, project_id, document_id, page_number),
  INDEX idx_pab_markups_subject (workspace_id, project_id, document_id, subject)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pack_a_takeoff_history (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  document_id BIGINT UNSIGNED NOT NULL,
  markup_id BIGINT UNSIGNED NULL,
  action_kind VARCHAR(32) NOT NULL,
  before_json LONGTEXT NULL,
  after_json LONGTEXT NULL,
  actor_label VARCHAR(120) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_pab_hist_doc (workspace_id, project_id, document_id, id)
) ENGINE=InnoDB;
