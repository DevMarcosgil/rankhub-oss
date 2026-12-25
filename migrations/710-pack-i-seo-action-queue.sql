CREATE TABLE IF NOT EXISTS va_seo_action_queue (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  action_type VARCHAR(48) NOT NULL,
  page_url VARCHAR(255) NOT NULL,
  query_text VARCHAR(200) NULL,
  diagnosis_text TEXT NOT NULL,
  draft_fix_text MEDIUMTEXT NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'draft',
  auto_publish TINYINT(1) NOT NULL DEFAULT 0,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_va_seo_aq_ws_status (workspace_id, status)
) ENGINE=InnoDB;
