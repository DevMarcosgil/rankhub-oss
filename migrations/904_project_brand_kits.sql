-- Brand Kit (Dec 20, 2026, D1-D9 defaults): ONE brand kit per project.
-- Versioned rows: at most one 'draft' and one 'approved' row per
-- (workspace_id, project_id) at a time (enforced in src/brand-kit.js inside a
-- transaction); approving supersedes the previous approved row so history is
-- kept. brand_assets is the asset library child table -- files live in the
-- existing file storage, rows carry only a reference, never blob bytes.
-- Additive + idempotent.
CREATE TABLE IF NOT EXISTS project_brand_kits (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  version INT NOT NULL DEFAULT 1,
  status VARCHAR(12) NOT NULL DEFAULT 'draft',
  primary_hex VARCHAR(7) NULL,
  accent_hex VARCHAR(7) NULL,
  background_hex VARCHAR(7) NULL,
  surface_hex VARCHAR(7) NULL,
  text_hex VARCHAR(7) NULL,
  font_heading VARCHAR(80) NULL,
  font_body VARCHAR(80) NULL,
  font_utility VARCHAR(80) NULL,
  logo_light_bg MEDIUMTEXT NULL,
  logo_dark_bg MEDIUMTEXT NULL,
  logo_icon MEDIUMTEXT NULL,
  voice VARCHAR(600) NULL,
  photo_style VARCHAR(300) NULL,
  credential_line VARCHAR(300) NULL,
  provenance_json TEXT NULL,
  approved_by INT NULL,
  approved_at DATETIME(3) NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_brand_kit_version (workspace_id, project_id, version),
  INDEX idx_brand_kit_scope (workspace_id, project_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS brand_assets (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  kit_id BIGINT NULL,
  file_ref VARCHAR(500) NOT NULL,
  kind VARCHAR(16) NOT NULL DEFAULT 'other',
  name VARCHAR(160) NOT NULL DEFAULT '',
  tags VARCHAR(300) NOT NULL DEFAULT '',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  INDEX idx_brand_assets_scope (workspace_id, project_id, kind)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
