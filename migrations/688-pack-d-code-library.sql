CREATE TABLE IF NOT EXISTS va_code_library_sets (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  set_key VARCHAR(96) NOT NULL,
  standard_family VARCHAR(32) NOT NULL,
  jurisdiction VARCHAR(120) NOT NULL,
  title VARCHAR(200) NOT NULL,
  customer_owned_copy TINYINT(1) NOT NULL DEFAULT 1,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_va_code_set_ws_key (workspace_id, set_key)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS va_code_library_documents (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  set_key VARCHAR(96) NOT NULL,
  section_ref VARCHAR(64) NOT NULL,
  title VARCHAR(200) NOT NULL,
  summary_notes TEXT NULL,
  private_to_workspace TINYINT(1) NOT NULL DEFAULT 1,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_va_code_doc_ws_set (workspace_id, set_key)
) ENGINE=InnoDB;
