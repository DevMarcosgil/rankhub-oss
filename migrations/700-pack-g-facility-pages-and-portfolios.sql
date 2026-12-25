CREATE TABLE IF NOT EXISTS va_facility_public_pages (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  facility_slug VARCHAR(96) NOT NULL,
  building_name VARCHAR(160) NOT NULL,
  elder_key_hash VARCHAR(128) NOT NULL,
  volunteer_key_hash VARCHAR(128) NOT NULL,
  theme_key VARCHAR(32) NOT NULL DEFAULT 'draft_c_blue_white',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_va_fac_slug (facility_slug),
  KEY idx_va_fac_ws (workspace_id, project_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS va_facility_issue_reports (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  reporter_name VARCHAR(120) NOT NULL,
  notes_text TEXT NOT NULL,
  photos_json MEDIUMTEXT NULL,
  created_job_status VARCHAR(32) NOT NULL DEFAULT 'Needs Bid',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_va_fac_issue_ws (workspace_id, project_id)
) ENGINE=InnoDB;
