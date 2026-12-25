CREATE TABLE IF NOT EXISTS va_work_log (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  actor_type VARCHAR(32) NOT NULL DEFAULT 'system',
  actor_label VARCHAR(120) NOT NULL,
  category VARCHAR(48) NOT NULL,
  summary_text VARCHAR(255) NOT NULL,
  payload_json MEDIUMTEXT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_va_work_log_ws_day (workspace_id, created_at),
  KEY idx_va_work_log_ws_actor (workspace_id, actor_label)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS va_trade_pack_adoptions (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  pack_slug VARCHAR(64) NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'draft',
  config_json MEDIUMTEXT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_va_trade_pack_ws_proj_slug (workspace_id, project_id, pack_slug)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS va_business_in_a_box_drafts (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  template_key VARCHAR(64) NOT NULL,
  category VARCHAR(48) NOT NULL,
  title VARCHAR(160) NOT NULL,
  body_text MEDIUMTEXT NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'draft',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_va_bib_ws_proj_key (workspace_id, project_id, template_key)
) ENGINE=InnoDB;
