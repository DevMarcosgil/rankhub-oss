CREATE TABLE IF NOT EXISTS va_proposal_cover_settings (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  cover_style VARCHAR(32) NOT NULL DEFAULT 'cover_3_dark_navy_amber',
  margin_rate_bps INT NULL,
  terms_and_warranty_text MEDIUMTEXT NULL,
  display_mode VARCHAR(32) NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_va_prop_settings_ws_proj (workspace_id, project_id)
) ENGINE=InnoDB;
