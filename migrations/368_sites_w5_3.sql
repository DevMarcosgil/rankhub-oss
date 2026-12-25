-- resumable
-- GoHighLevel parity W5.3 (site and funnel builder tools). Additive and replay-safe: new tables only. (A nested page address like services/roofing fits the existing 60-character slug.)
-- One statement per change. No CHARACTER SET / COLLATE. MySQL 8 and MariaDB 10.11.
--   site_page_versions             earlier versions of a page draft, the timed auto-save slot, and restore points (D-A4-001)
--   site_saved_elements            one element saved for reuse; kept apart from whole saved sections (D-A4-009)
--   site_fonts                     font files uploaded for one site (D-A4-012)
CREATE TABLE IF NOT EXISTS site_page_versions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  site_id BIGINT NOT NULL,
  page_id BIGINT NOT NULL,
  kind VARCHAR(8) NOT NULL DEFAULT 'save',
  revision INT NOT NULL DEFAULT 0,
  content MEDIUMTEXT NOT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY ix_site_ver_page (workspace_id, project_id, page_id, id)
);

CREATE TABLE IF NOT EXISTS site_saved_elements (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  element_type VARCHAR(24) NOT NULL,
  workspace_wide TINYINT NOT NULL DEFAULT 0,
  content MEDIUMTEXT NOT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  archived_at DATETIME(3) NULL,
  KEY ix_site_el_scope (workspace_id, project_id, archived_at)
);

CREATE TABLE IF NOT EXISTS site_fonts (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  site_id BIGINT NOT NULL,
  name VARCHAR(40) NOT NULL,
  ext VARCHAR(5) NOT NULL,
  bytes INT NOT NULL,
  data MEDIUMBLOB NOT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_site_font_name (site_id, name),
  KEY ix_site_font_scope (workspace_id, project_id, site_id)
);
